import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { getBaseUrl, isUnifiedLogin, requireEnv } from "@/lib/env";
import { canConnectInstagramAccount } from "@/lib/instagram-accounts";
import {
  classifyConnectError,
  connectFailureMessage,
  type ConnectStep,
} from "@/lib/instagram/connect-errors";
import { connectedUrl, lacksRequiredScope } from "@/lib/instagram/connect-flow";
import { clearConnectionIncident } from "@/lib/instagram/connection-state";
import {
  facebookPageConnectData,
  facebookPageEventText,
  facebookPageFor,
  type PageOutcome,
} from "@/lib/instagram/facebook-page";
import { facebookPageFailure, hadFacebookPage } from "@/lib/instagram/facebook-page-check";
import { createI18n } from "@/lib/i18n";
import {
  getAssignedInstagramAccounts,
  getGrantedFacebookPages,
  getLongLivedToken,
  getUnifiedTokenInfo,
  getUserInfo,
  subscribeInstagramAccountToWebhooks,
  type GrantedFacebookPages,
} from "@/lib/meta/client";
import {
  encryptToken,
  exchangeCodeForToken,
  verifyOAuthState,
} from "@/lib/meta/oauth";
import { FACEBOOK_PAGE_EVENT } from "@/lib/ops/event-details";
import { canManageWorkspace } from "@/lib/workspace-access";

const english = createI18n("en");

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";
}

// Meta's own error parameters, as they go into Diagnostics.
const META_ERROR_PARAM_MAX = 200;

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const code = params.get("code");
  const error = params.get("error");
  const state = verifyOAuthState(params.get("state"));
  const baseUrl = getBaseUrl();

  if (error) {
    const errorReason = params.get("error_reason");
    // The person closed Meta's window or declined the permissions.
    if (error === "access_denied" || errorReason === "user_denied") {
      return NextResponse.redirect(`${baseUrl}/settings?instagram=denied`);
    }
    // Anything else Meta reports goes to Diagnostics, never into the URL.
    if (state) {
      const clip = (value: string | null) =>
        value === null ? null : value.slice(0, META_ERROR_PARAM_MAX);
      await prisma.operationalEvent
        .create({
          data: {
            source: "SYSTEM",
            level: "ERROR",
            workspaceId: state.workspaceId,
            message: `Instagram connection failed (unknown at the Meta dialog): ${clip(error)}`,
            payload: {
              error: clip(error),
              error_reason: clip(errorReason),
              error_description: clip(params.get("error_description")),
            },
          },
        })
        .catch(() => {});
    }
    return NextResponse.redirect(`${baseUrl}/settings?instagram=failed&code=unknown`);
  }

  if (!code || !state) {
    return NextResponse.redirect(`${baseUrl}/settings?instagram=invalid`);
  }

  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.redirect(`${baseUrl}/login`);
  }

  const membership = await prisma.workspaceMember.findFirst({
    where: {
      workspaceId: state.workspaceId,
      userId: session.user.id,
    },
  });

  if (!membership || !canManageWorkspace(membership.role)) {
    return NextResponse.redirect(`${baseUrl}/settings?instagram=forbidden`);
  }

  // B3: which step a failure happened in, for its kind and for Diagnostics.
  let step: ConnectStep = "exchange";
  try {
    const redirectUri = `${baseUrl}/api/instagram/callback`;
    const unifiedLogin = isUnifiedLogin();
    const { accessToken: codeToken } = await exchangeCodeForToken(
      code,
      redirectUri
    );
    step = "token";

    let accessToken: string;
    let tokenExpiresAt: Date | null;
    // S9-C5 (R4K2): false when debug_token could not tell the expiry; null
    // would read as "never expires" in Settings.
    let expiryKnown = true;
    let accountIds: (string | undefined)[];
    // B4: the Facebook Pages this login granted, read once for all its
    // accounts (Unified login only), or why they could not be read.
    let pages: { read: GrantedFacebookPages } | { error: unknown } | null = null;
    // The permissions debug_token lists, for the Page event (C3 test).
    let scopes: string[] | null = null;
    if (unifiedLogin) {
      // The code already yields the final token. Its lifetime comes from the
      // login configuration, so read it rather than assume one; failing to
      // read it only costs the expiry date shown in Settings, and a
      // reconnect keeps the last known one (S9-C5).
      accessToken = codeToken;
      const tokenInfo = await getUnifiedTokenInfo(
        accessToken,
        requireEnv("META_APP_ID"),
        requireEnv("FACEBOOK_APP_SECRET")
      ).catch((infoError: unknown) => {
        console.warn("[Instagram Callback] Token expiry unknown:", infoError);
        return null;
      });
      expiryKnown = tokenInfo !== null;
      tokenExpiresAt = tokenInfo?.expiresAt ?? null;
      scopes = tokenInfo?.scopes ?? null;
      // One Unified login can grant several Instagram accounts; connect each.
      step = "assets";
      accountIds = (await getAssignedInstagramAccounts(accessToken)).map(
        (account) => account.id
      );
      // B4 (pages_show_list): one read, never a reason to fail the connect.
      try {
        pages = { read: await getGrantedFacebookPages({ accessToken, unifiedLogin: true }) };
      } catch (pageError) {
        console.warn(
          "[Instagram Callback] The Facebook Pages could not be read:",
          describeError(pageError)
        );
        pages = { error: pageError };
      }
    } else {
      // Instagram Login, unchanged: swap for a 60-day token, one account (me).
      const longLived = await getLongLivedToken(codeToken);
      accessToken = longLived.accessToken;
      tokenExpiresAt = new Date(Date.now() + longLived.expiresIn * 1000);
      accountIds = [undefined];
    }

    const auth = { accessToken, unifiedLogin };
    const metaLogin = unifiedLogin ? "UNIFIED" : "INSTAGRAM";
    const encryptedToken = encryptToken(accessToken);
    // B3: the rows connected now (for the confirmation in Settings) and the
    // granted accounts that were not (connected elsewhere, or not this
    // workspace's to update).
    const connectedIds: string[] = [];
    let skipped = 0;
    step = "account";

    for (const accountId of accountIds) {
      const userInfo = await getUserInfo(auth, accountId);
      // Webhooks and the messaging API key off the professional account ID
      // (user_id), not the app-scoped `id`. Store user_id so comment webhooks
      // can be matched back to this account. Fall back to id if user_id is
      // ever absent.
      const instagramId = userInfo.user_id ?? userInfo.id;
      const connection = await canConnectInstagramAccount({
        workspaceId: state.workspaceId,
        instagramId,
      });
      if (!connection.allowed) {
        skipped++;
        continue;
      }

      const pageOutcome: PageOutcome | null = !pages
        ? null
        : "read" in pages
          ? facebookPageFor(pages.read, instagramId)
          : facebookPageFailure(pages.error);

      let webhookSubscribed = false;
      try {
        const subscription = await subscribeInstagramAccountToWebhooks(
          instagramId,
          auth
        );
        webhookSubscribed = Boolean(subscription.success);
      } catch (subscriptionError) {
        console.warn(
          "[Instagram Callback] Webhook subscription failed:",
          subscriptionError
        );
      }

      const data = {
        username: userInfo.username,
        name: userInfo.name,
        accessToken: encryptedToken,
        // S9-C5: an expiry debug_token could not read is not written, so a
        // reconnect keeps the last known one; a new row starts without one.
        ...(expiryKnown ? { tokenExpiresAt } : {}),
        webhookSubscribed,
        // Reconnecting an Instagram Login account through Unified login (or
        // back) moves it to the new token's host.
        metaLogin,
        // B4: the account's Facebook Page; Instagram Login writes none.
        ...(pageOutcome ? facebookPageConnectData(pageOutcome, new Date()) : {}),
      } as const;
      const existing = await prisma.instagramAccount.findUnique({ where: { instagramId } });
      if (existing) {
        const updated = await prisma.instagramAccount.updateMany({
          where: { id: existing.id, workspaceId: state.workspaceId, provider: 'META' }, data,
        });
        if (!updated.count) {
          skipped++;
          continue;
        }
        // A1: the reconnect ends a lost-connection incident at once (and
        // forgets a single failed check); its start stays for the catch-up
        // of the missed comments (lib/instagram/connection-state.ts). Never
        // fails the connect: the worker's next check would end it as well.
        await clearConnectionIncident(existing.id, { via: "reconnect" }).catch(
          (clearError) => {
            console.error(
              "[Instagram Callback] Could not end the connection incident:",
              clearError instanceof Error ? clearError.message : clearError
            );
          }
        );
        if (!expiryKnown) {
          // S9-C5: Settings keeps showing the last known expiry.
          await prisma.operationalEvent
            .create({
              data: {
                source: "SYSTEM",
                level: "WARNING",
                workspaceId: state.workspaceId,
                message: `Access expiry could not be read for @${userInfo.username}; Settings keeps the last known date`,
                payload: { kind: "access-expiry-unknown", account: userInfo.username },
              },
            })
            .catch(() => {});
        }
        connectedIds.push(existing.id);
      } else {
        const created = await prisma.instagramAccount.create({ data: { ...data, workspaceId: state.workspaceId, instagramId, provider: 'META' } });
        connectedIds.push(created.id);
      }

      if (pageOutcome) {
        // B4: what the connect found, in Diagnostics. A WARNING when a
        // reconnect left out a Page the account had (25.11.2026), also when
        // its last read failed (S9-C6). The permission names stay in the
        // payload, on the server.
        const values = {
          via: "connect" as const,
          account: userInfo.username,
          status: pageOutcome.status,
          page: pageOutcome.page?.name ?? null,
        };
        await prisma.operationalEvent
          .create({
            data: {
              source: "SYSTEM",
              level:
                hadFacebookPage(existing) &&
                (pageOutcome.status === "none" || pageOutcome.status === "denied")
                  ? "WARNING"
                  : "INFO",
              workspaceId: state.workspaceId,
              message:
                facebookPageEventText(english, values) ??
                `@${userInfo.username} connected`,
              payload: { kind: FACEBOOK_PAGE_EVENT, ...values, scopes },
            },
          })
          .catch(() => {});
      }
    }

    if (connectedIds.length === 0) {
      return NextResponse.redirect(
        `${baseUrl}/settings?instagram=already_connected`
      );
    }

    // B3: Settings confirms what was connected, with its Facebook Page, and
    // warns when Meta did not grant a permission every account needs.
    return NextResponse.redirect(
      connectedUrl(baseUrl, {
        accountIds: connectedIds,
        skipped,
        permissionsMissing: unifiedLogin && lacksRequiredScope(scopes),
      })
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    const kind = classifyConnectError(err, step);
    console.error("[Instagram Callback] Error:", err);
    // The message is the only diagnostic a self-hoster gets for a failed
    // connect, so persist it alongside the other operational events rather
    // than leaving it in server logs they may not be able to reach. The URL
    // and the page carry only the kind; Diagnostics shows the detail.
    await prisma.operationalEvent
      .create({
        data: {
          source: "SYSTEM",
          level: "ERROR",
          workspaceId: state.workspaceId,
          message: connectFailureMessage(kind, step, message),
          payload: { reason: message, kind, step },
        },
      })
      .catch(() => {});

    return NextResponse.redirect(`${baseUrl}/settings?instagram=failed&code=${kind}`);
  }
}

# App review sign-in and demo workspace

Meta's app reviewers cannot receive a magic link, and an app with its own
login (not Facebook Login) has to give them the credentials of a test
account. This installation therefore has a password sign-in for exactly
one reviewer address. It is off unless configured, it has an end date, and
it is limited against guessing. The code lives in `lib/review-login/`.

## What the reviewer gets

The first reviewer sign-in creates one workspace of its own, "Demo
workspace" (`Workspace.reviewDemo = true`, migration
`20261127180000_review_demo_workspace`). The reviewer user owns it, it is
that user's only workspace, and it starts with the built-in English default
texts (`lib/campaigns/message-defaults.ts`: no follow request and no offers,
the question filter on, and the reply word "yes" with the links as text on,
because Instagram on the web shows no buttons; see
[integrations.md](integrations.md)). Later sign-ins reuse it, and two first sign-ins at
the same moment still create one (a transaction under an advisory lock).
Creating it changes no row of another workspace, except that a PENDING
invitation to the reviewer address is revoked. This is the only code that
creates a demo workspace (`lib/review-login/demo-workspace.ts`); it never runs
from `ensureWorkspaceForUser` or Auth.js's `createUser` event, and it never
marks an existing workspace as a demo.

The sign-in sets the interface language to English. `/login?lang=en` (or any
supported language) switches the sign-in page before anyone signs in: the
proxy sets the language cookie and redirects to `/login` without `lang`.

Inbox, Comments, Campaigns, Offers, Contacts, DM Logs, Overview and Settings
work as anywhere else, scoped to the demo workspace. Diagnostics (instance-wide
data) and API & MCP (service keys) are left out of the menu, their pages show
"Not available in the demo workspace." and their APIs answer 403, as do team
management (`POST`, `PATCH` and `DELETE /api/workspace/members`) and every
Zernio route. The restriction is keyed on the workspace flag, which the
workspace context already loads (`lib/review-login/demo-access.ts`).

Connecting an Instagram account from the demo workspace can never change an
account of another workspace: the OAuth callback skips any account that is
connected elsewhere.

## Configuration

Web app only, never the worker; all three or none:

| Variable | Format | Meaning |
| --- | --- | --- |
| `REVIEW_LOGIN_EMAIL` | one e-mail address | The only address that signs in with a password. It needs no mailbox. If it is also in `ALLOWED_EMAILS`, the sign-in stays off (one console warning). |
| `REVIEW_LOGIN_PASSWORD_HASH` | `scrypt:<N>:<r>:<p>:<salt>:<key>` | scrypt with N = 32768, r = 8, p = 1, base64url, no `$`. Only N of 16384, 32768 or 65536 with r = 8 and p = 1 is accepted. |
| `REVIEW_LOGIN_UNTIL` | `YYYY-MM-DD` | The last valid day, inclusive until 23:59:59 UTC. |

`deploy/make-env.mjs` writes them from `REVIEW_LOGIN_EMAIL`,
`REVIEW_LOGIN_PASSWORD` (at least 20 characters) and `REVIEW_LOGIN_UNTIL` in
the operator's own file into `vercel.env` only. The plaintext password never
reaches an output file or the screen. The hash stays the same on a rerun while
the password does, so Vercel's value does not change. One or two of the three
values set: exit code 2 and no files. A date in the past is written and
reported as off.

`OPERATOR_EMAILS` (comma separated, both the web app and the worker) names the
operators. The e-mails about the demo workspace's Instagram accounts (a lost
connection, missing button taps, their all-clears) go to them instead of the
workspace's owner, the reviewer address. Unset, they go to nobody, and a
WARNING says so once per process. `make-env.mjs` writes the login address.

## Sessions

A successful sign-in writes a database `Session` row, as a magic link would,
with a token `rv1.<tag>.<random>`. The tag is an HMAC (with `NEXTAUTH_SECRET`)
of the address, the password hash and the end date. The row expires after at
most 24 hours and never after the end date. The cookie is Auth.js's own
session cookie (`__Secure-authjs.session-token` over https), set by the server
action `app/login/review-actions.ts`, which always opens `/dashboard` and never
a `callbackUrl`.

Auth.js extends any database session to 30 days on its first use, so the
adapter is wrapped (`lib/review-login/session-guard.ts`). A reviewer token
passes only while the sign-in is on, its tag matches the current
configuration, the user is the configured address, and every workspace the
user belongs to is a demo workspace the user owns. Otherwise the row is
deleted and the request counts as signed out; once the sign-in is off, every
reviewer row goes. Errors on this path refuse the session. A reviewer row is
never extended. Every other session passes as the adapter returned it, with no
extra query; only a magic-link session of the reviewer address is refused, and
an error while deciding that lets the session through. A database error never
signs anyone else out.

A reviewer session that ended leaves its cookie in the browser (`auth()` runs
without a response here). The dashboard layout sends a browser with a
reviewer cookie and no session to `/session-ended`, which clears that cookie
(only a reviewer cookie whose row is gone or whose configuration no longer
holds) and redirects to `/login?ended=1`. A valid session goes back to the
dashboard, so a link there never signs anyone out. While the database cannot
be asked, it clears nothing and says to try again in a few minutes. The proxy
keeps `/login?ended=1` on the login page even with a cookie. Any other cookie
without a session goes to `/login` as before.

The reviewer signs out with "Sign out" in the sidebar's footer, the same
button every reader has (`components/sign-out-button.tsx`, the server action
`app/(dashboard)/sign-out-action.ts`). Auth.js deletes the `rv1.` row through
the adapter, since the guard keeps the base adapter's `deleteSession`, and
clears the cookie, the cookie even if the delete fails; the browser then lands
on `/login?ended=1`. Before the request the button empties the tab's
sessionStorage (the Inbox's copies) and removes the two localStorage keys of
an unfinished campaign import, so an import the operator began never goes on
in the demo workspace, or the other way round.

## Against guessing

- At most 5 attempts per client address in 15 minutes, counted before the
  password check (an INCR-first Redis counter), so parallel requests cannot
  all pass; the 6th gets "Too many attempts" without a check. A correct
  sign-in clears the count. The address comes only from `x-real-ip`, which
  Vercel sets itself (behind another proxy, set it there); IPv6 counts by its
  /64 network. Redis keys hold an HMAC of the address, never the address.
- Without `x-real-ip` there is no per-address count (never one shared bucket
  for everyone): such attempts count only toward the instance-wide counter,
  and a WARNING says so at most once an hour.
- At most 2 password checks run at once per instance (scrypt costs about
  40 ms of CPU); more are told to try again in a few minutes.
- 50 failed attempts in an hour, all addresses together, write one WARNING.
  Nothing is ever locked, so nobody can lock the reviewers out.
- A wrong address and a wrong password get the same answer and both run the
  full check.
- Redis down or slower than 3 seconds: no sign-in (fails closed).

The password of at least 20 random characters is the actual protection; the
limits stop noise.

## Diagnostics

Each sign-in ("someone signed in", the time only: no address, no IP), the
warning about many failed attempts, a refusal because the reviewer address
belongs to another workspace, and a request without a client address are
recorded without a workspace, so they show in the operator's Diagnostics and
never in the demo workspace.

### For the operators

The installation's operators (`OPERATOR_EMAILS`, by the signed-in user's
address, outside the demo workspace) also see the app review in their
Diagnostics; nobody else does, and without the variable it costs no query
(`lib/review-login/operator-view.ts`):

- "App review sign-in is on until …", and from 14 days before the end a
  warning to set a later date in time.
- A section "Demo workspace (app review)" per demo workspace: its accounts (a
  lost connection, missing button taps, a pause for a Meta limit), its 20
  newest events (Meta usage warnings, pauses and job failures of the demo
  account carry its workspace), its 10 newest DM failures and skips and its
  10 newest failed webhook deliveries. The demo workspace has no Diagnostics
  of its own, so without this nobody would see them.

## Reminder e-mails before the end

The daily cron (`GET /api/cron/refresh-tokens`, 05:00 UTC) has a step of its
own (`lib/review-login/expiry.ts`; a failure there never stops the token
refresh, nor the other way round). While the sign-in is on, the first run
with at most 14 days left sends the 14-day e-mail, the first run with at most
3 days left the 3-day e-mail, each once per end date: a claim (`SET NX`) on
`review-login:expiry-mail:<until>:<14|3>` for 40 days. When both are due at
once, only the 3-day one goes out; a later date gets its own two. Recipients:
`OPERATOR_EMAILS`, otherwise `ALLOWED_EMAILS`, one e-mail each with an
`Idempotency-Key`. When nobody got it and a send got no answer, the claim
goes back and the next day tries again. The copy
(`lib/ops/review-login-expiry-email.ts`, German for `DEFAULT_LOCALE=de`,
English otherwise) names the date, what happens then (the reviewers cannot
sign in, and Meta rejects a review that still runs) and how to set a later
date. Diagnostics records each send without an address.

## Meta API budget

The demo workspace shares the app's Meta limits with every other account.
An account of the demo workspace therefore sends at most 10 automatic DMs to
comments (private replies) an hour (`DEMO_PRIVATE_REPLIES_PER_HOUR`,
`lib/review-login/demo-access.ts`; every other account keeps Meta's 750).
Further comments wait 30 minutes, up to three times, then they are logged as
`SKIPPED_RATE_LIMIT`; a manual send from the Comments page counts too. The
other reads a reviewer causes are bounded as well: the Inbox (at most 40
reads an hour per account), the Overview (insights for at most 12 posts,
cached 6 hours), the Comments page (comment reads cached 60 seconds), and the
comment sweep of the demo account every 30 minutes (a connection check, the
media list and one comment read per post with an active campaign). The
operator watches Diagnostics, the demo section included, while recording and
during the review.

## The reviewer address stays out of other workspaces

Open invitations to it are revoked, never accepted (also on every dashboard
render, `lib/workspace.ts`); `ensureWorkspaceForUser` never creates a workspace
for it; the members API refuses it, and anyone who belongs to a demo
workspace; accepting an invitation is refused for it; the magic link is refused
for it, and the login page points to the password form instead.

## Switching off and rolling back

Let the date pass, or remove the three variables and redeploy: every reviewer
session ends on its next request. The demo workspace and its account stay (for
Meta's annual data use check); a new date switches the sign-in on again.

Without the guard, Auth.js would extend a live reviewer session like any other
for 30 days. A rollback therefore takes three steps, in this order, and each
one is required:

1. Switch the sign-in off as above.
2. End the reviewer sessions. A reviewer row that has seen no request since
   the switch-off is still in `Session`. Either delete the rows, with the
   operator's go (`DELETE FROM "Session" WHERE "sessionToken" LIKE 'rv1.%'`),
   or confirm read-only that none is left: the count of
   `SELECT count(*) FROM "Session" WHERE "sessionToken" LIKE 'rv1.%'` is 0.
   Setting a past date by hand counts like removing the variables: a row made
   under the old date lives up to 24 hours (`REVIEW_SESSION_MAX_MS`,
   `lib/review-login/config.ts`). Only a date that passes on its own leaves
   every row already expired.
3. Only then revert the code, on a branch cut from the live commit (section
   "Zurückrollen" of `deploy/README.de.md`), and keep the migration folder and
   the schema field.

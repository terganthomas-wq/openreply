# Instagram connect

How an owner or admin connects an Instagram professional account through
Unified login, what they see before and after Meta's dialog, how the app
keeps track of the account's Facebook Page, and what disconnecting does.
Setting up the Meta app itself is in [setup](setup.md#apps-that-only-offer-unified-login).

## One way in

Every entry point opens Settings with the checklist first:
`CONNECT_START_URL = "/settings?connect=1"` (`lib/instagram/connect-flow.ts`).
That is the Settings button, the top bar's "Connect Instagram", the
Overview's links, every "Reconnect" of the lost-connection and
messages-not-arriving banners and notices (`RECONNECT_URL`,
`lib/instagram/connection-incident.ts`) and the Comments page. Only the
checklist's "Continue to Meta" links to `META_LOGIN_URL =
"/api/instagram/connect"`, the route that redirects to Meta's dialog. All of
these are plain `<a>` links, never `next/link`, which could prefetch the
route handler. The alert e-mail's step reads: tap "Reconnect", then
"Continue to Meta".

The Settings button says "Connect Instagram" with or without accounts: the
same steps reconnect an account (its campaigns, contacts and statistics
stay) and connect another one, which a line in the open checklist says.

## The checklist

`components/instagram-connect-panel.tsx`, opened in place (no modal, no
`window.confirm`, nothing to tick), initially open for `?connect=1` and while
the workspace has no account:

1. Your Instagram account is a professional account (business or creator).
   Meta's messaging and comment APIs work for professional accounts only.
2. In the Instagram app, "Allow access to messages" is switched on: Settings
   and activity → Messages and story replies → Message controls → Connected
   tools. Without it Meta delivers no DMs to any app. The path is the one of
   the German app; the English labels are not verified.
3. In the Meta window, choose your business portfolio. If the account is in
   several portfolios, connect each one separately: one login covers one
   portfolio.
4. Then select your Instagram account and the Facebook Page linked to it.
   Without the Page, Instagram does not pass on button taps and DMs; an
   account without a Page selects only the account.
5. Allow all permissions that Meta asks for.

Members get no button, only "Ask your workspace owner or an admin to connect
Instagram." (the connect route refuses them anyway). The section scrolls
itself into view for `?connect=1`, because Settings shows a skeleton until
its data is there. At 375 px the list stacks and the buttons are full width.

The OAuth state lasts 30 minutes (`STATE_MAX_AGE_MS`, `lib/meta/oauth.ts`),
so someone who reads the permissions in Meta's dialog does not come back to
"expired". A replay would still need a signed-in owner or admin of that
workspace and Meta's fresh code. Nothing in the app blocks a Facebook user
without a role on the Meta app; Meta itself does that until App Review.

## After the dialog

The callback (`app/api/instagram/callback/route.ts`) lands on Settings, never
on the dashboard:

```
/settings?instagram=connected&accounts=<row ids, at most 10>[&skipped=<n>][&permissions=missing]
```

Row ids are opaque cuids; names never go into the URL. `skipped` counts the
granted accounts that are connected to another workspace
(`canConnectInstagramAccount`) or whose row this workspace may not update.
`permissions=missing` appears when debug_token's list (`getUnifiedTokenInfo`)
is known and lacks `instagram_basic`, `instagram_manage_comments` or
`instagram_manage_messages` (`REQUIRED_SCOPES`). Not `business_management`:
a working system-user token lists none. Not the Page permissions: an account
without a Page needs none. When nothing could be connected the callback
answers `?instagram=already_connected`, as before.

The notice (`components/instagram-connect-notice.tsx`) then shows "Instagram
is connected" with each account of this login: its handle, its Page line
(a missing Page as a warning here) and "New Campaign" while it has no
campaign; what the app now does; the skipped accounts (singular and plural);
the missing-permission warning; and, while a messages-not-arriving incident
is open for one of them, that its warning ends by itself once a tap or a DM
arrives again. The reconnect path itself is unchanged: the same token
update, the lost-connection incident ended, the catch-up queued.

Each account row in Settings (`components/instagram-connection-section.tsx`)
says in plain words how it stands, unless a lost-connection or
messages-not-arriving notice takes that place: "Connected since <date>" ·
"Access does not expire" (or "Access valid until <date>") · "Receiving
updates from Instagram" (or "Not receiving updates from Instagram yet:
reconnect"), and below it the Page line. Zernio accounts keep "Connected via
Zernio". The stats route returns what the rows need: `connectedAt`,
`metaLogin`, the Page columns and `_count` of campaigns and contacts.

The expiry comes from debug_token at the connect. When that call fails, a
reconnect leaves `tokenExpiresAt` as it was, so Settings keeps the last known
date, and Diagnostics gets one WARNING (kind `access-expiry-unknown`): "Access
expiry could not be read for @<account>; Settings keeps the last known date".
A first connect in that case stores none, and its row says "Access does not
expire" although the expiry is only unknown; a neutral wording is left for
later. A token that really never expires (`expires_at` 0) stores null as
before.

## When connecting fails

Nothing raw reaches the URL or the page: no Meta text, no environment
variable name, no developer hint. Each failure is a plain sentence in the
interface language, with "Try again" (back to the checklist) where trying
again can help, and for owners and admins "The details are in Diagnostics."
(not in the app review's demo workspace, which has no Diagnostics). An
unknown status, an unknown code and an old `reason=` link show the
`unknown` text; a `reason` is never rendered.

| `?instagram=` | When | Text |
| --- | --- | --- |
| `denied` | Meta sent `error=access_denied` or `error_reason=user_denied` | You closed the Meta window or did not allow the permissions. Start again and allow all permissions. |
| `invalid` | no code, or the state is missing, forged or older than 30 minutes | The sign-in with Meta took longer than 30 minutes or did not come back complete. Start again. |
| `forbidden` | a member, or no member of the state's workspace | Only workspace owners and admins can connect an Instagram account. |
| `already_connected` | every granted account belongs to another workspace | That Instagram account is connected to another workspace. Disconnect it there first, or connect a different account. |
| `misconfigured` | the connect route lacks a variable | Connecting Instagram is not set up on this server yet. |
| `failed&code=<kind>` | see below | see below |

`lib/instagram/connect-errors.ts` classifies a failure inside the callback
by the step it happened in (`exchange`, `token`, `assets`, `account`; the
Page read never fails a connect):

| `code=` | When | Text |
| --- | --- | --- |
| `no_account` | `NoInstagramAccountError`: the login granted no Instagram account (usually `business_management` is missing) | Meta did not share an Instagram account. Start again and select your Instagram account in the Meta window, and its Facebook Page if it has one. It must be a professional account. |
| `permission` | Meta code 10, 200–299, or 100 with subcode 33 | Meta did not grant every permission that is needed. Start again and allow all permissions in the Meta window. |
| `expired` | token codes 190, 102, 463, 467, or any plain error of the code exchange | The sign-in with Meta expired or was interrupted. Start again. |
| `rate_limited` | one of Meta's request limits (`isMetaLimitCode`) | Meta is not accepting more requests right now. Try again in about an hour. |
| `unavailable` | a network error, a timeout, Meta code 1 or 2, an HTTP 5xx | Meta could not be reached. Try again in a few minutes. |
| `unknown` | everything else, also any other `error` Meta sends | Connecting did not work. Try again. If it fails again, contact support. |

Diagnostics gets the detail. A failure inside the callback writes an ERROR
event "Instagram connection failed (<kind> at <step>): <reason, at most 300
characters>" with `reason`, `kind` and `step` in its payload; Meta's error
messages carry no token (`metaErrorFrom` drops the query string). Any other
`error` from Meta's dialog is recorded with `error`, `error_reason` and
`error_description` (each at most 200 characters) when the state is valid.
A missing configuration writes "Instagram connection is not set up: missing
<names>", names only, never a value.

## The Facebook Page

Meta passes on the messaging webhooks of an Instagram account that is linked
to a Facebook Page (button taps, DMs, read receipts) only while the app also
has that Page. Without it comments still arrive and nothing after the first DM
does, with no error anywhere. The app therefore reads which Pages a login
granted and shows each account's Page in Settings.

### The read

`getGrantedFacebookPages` (`lib/meta/client.ts`), Unified login tokens only
(graph.instagram.com has no Pages):

- `GET https://graph.facebook.com/<version>/me/accounts?fields=id,name,instagram_business_account&limit=100`.
  This is the app's use of `pages_show_list`.
- The token goes in the `Authorization: Bearer` header, never into a URL, so
  it is in no `paging.next` either. `fields` never asks for `access_token`:
  without `fields`, `/me/accounts` returns each Page's own token. No response
  body is logged.
- Pagination follows `paging.next` on the same host, up to 5 reads (500
  Pages); the result says `complete: false` when more are left.
- When the first read is refused with 10, 100 or 200–299, one more read asks
  only `fields=id,name` (`linkReadable: false`). That keeps the call and the
  Page names should Meta ever hide the linked account without
  `pages_read_engagement`. Any other error, or a refused second read, is
  thrown to the caller.
- An empty list is no error. It is what a token without Pages gets, and also
  one whose Page was not selected in Meta's dialog (observed before a
  reconnect with the Page), so it never proves that the account has no Page.

### What it says about one account

`facebookPageFor` (`lib/instagram/facebook-page.ts`) turns one read into the
status stored in `InstagramAccount.facebookPageStatus`:

| Status | When |
| --- | --- |
| `found` | A granted Page is the one Instagram links to the account, also in an incomplete read. |
| `granted` | Meta hid the link (`linkReadable: false`): the first granted Page by name, shown as "shared", not "linked". |
| `none` | No granted Page belongs to the account, in a complete read. |
| `denied` | Meta refused the read for a permission (10, 200–299). |
| `failed` | Anything else: a request limit, a token error, 100, 5xx, the network, a timeout, or no match in an incomplete read (never a false "missing" for an agency with more Pages than one read holds). |

The four columns (migration `20261127190000_instagram_facebook_page`, all
nullable): `facebookPageId`, `facebookPageName`, `facebookPageStatus`
(null: never read, as for accounts from before this version, Instagram
Login and Zernio) and `facebookPageReadAt` (when the Pages were last read,
any outcome).

### At a connect

The callback (`app/api/instagram/callback/route.ts`) reads the Pages once per
Unified login, after the assigned accounts and before the per-account loop,
inside its own `try/catch`: a failed read never fails the connect. Per
account it writes:

| Outcome | Written |
| --- | --- |
| `found`, `granted` | the Page's id and name, the status, the time |
| `none`, `denied` | id and name cleared (a fresh choice in Meta's dialog), the status, the time |
| `failed` | the status, and no time (id and name kept): the worker reads again at its next sweep |

Instagram Login connects make no Page call and write no Page column. Cost: one
more Meta call per connect (two with the fallback, one more per further 100
Pages).

Each connected account gets an event (source `SYSTEM`, kind `facebook-page`,
`via: "connect"`): INFO, or WARNING when the account had a Page (`found` or
`granted`, or `failed` with the Page's id still stored, since a failed read
keeps it; `hadFacebookPage`) and the reconnect left it out (`none` or
`denied`). The payload also holds `scopes`, the permission names debug_token
listed for the token (`getUnifiedTokenInfo`, the same single call that reads
the expiry); they stay on the server, and Diagnostics shows only the account,
the status and the Page.

### The daily read

`recheckFacebookPages` (`lib/instagram/facebook-page-check.ts`) runs as the
last step of every comment sweep in the worker (`worker/dm-worker.ts`), on its
own `try/catch`, so it never delays the sweep and a pause the sweep just hit
is respected:

- One query for the accounts that are due: provider META, Unified login, a
  token, no open connection incident (`connectionLostAt`) and no pending
  strike (`connectionCheckFailedAt`), Pages never read or read more than 24
  hours ago, the longest connected first, 10 at most
  (`FACEBOOK_PAGE_READS_PER_SWEEP`).
- One after the other, 1 second apart (`FACEBOOK_PAGE_READ_GAP_MS`). An
  account paused for a Meta limit (R1) is skipped without a write, so it
  stays due. A token that cannot be decrypted counts as `failed` without a
  Meta call and waits the 24 hours.
- The write is conditional on the read time the query saw
  (`updateMany` where `facebookPageReadAt` is unchanged), so a reconnect in
  between wins. `found` and `granted` store the Page; `none`, `denied` and
  `failed` store the status and the time and keep the last Page, so Settings
  can say that this Page is no longer shared.
- An error for one account is logged and the next one is read.

The throttle (`FACEBOOK_PAGE_RECHECK_MS`), the cap and the gap are constants
on purpose: a mistyped value cannot multiply Meta calls. The throttle lives in
the database, so a restart adds no read.

Events (source `WORKER`, `via: "check"`) only on a change: INFO when a Page
shows up where there was none (null, `none`, `denied` or `failed` before;
the first read after the update shows once), WARNING when a found or granted
Page becomes `none` or `denied`, also when a failed read came in between
(the Page's id stays through it). Accepted side effect: found, none, failed,
none warns twice. `failed` writes no event, only a console line. The console
never shows a token or a response body:
`[Facebook Page check] @<account>: found (<Page>)`.

### Settings

`facebookPageLine` names the account's Page under the account, Unified login
accounts only (Instagram Login, Zernio and never-read accounts get no line):

| Status | Line | Tone |
| --- | --- | --- |
| `found` | "Facebook Page: <Page>", a link to the Page on Facebook (new tab) | normal |
| `granted` | "Shared Facebook Page: <Page>" | normal |
| `none`, name kept by the daily read | "The Facebook Page “<Page>” is no longer shared." plus the hint below | warning |
| `none`, no name | "No Facebook Page shared" plus the hint below | muted in the account row |
| `denied` | "Your Facebook Pages cannot be read. Connect again and allow all permissions." | warning |
| `failed`, name known | "Facebook Page: <Page> (could not be checked last time)" | muted |
| `failed`, no name | "The Facebook Page could not be checked just now. It is checked again automatically." | muted |

The hint is conditional on purpose, because an account without a Page needs
none and the app cannot see Pages that were not granted: "If this Instagram
account is linked to a Facebook Page, connect again and select that Page too.
Otherwise button taps and DMs do not arrive." There is no banner and no
e-mail for a missing Page; when messages really stop,
[the messaging silence check](connection-alert.md#messages-not-arriving-a2)
warns.

## Disconnecting

`POST /api/instagram/disconnect` with `{ "instagramAccountId": "<row id>" }`,
owners and admins only (401 without a session, 403 for a member):

- Without a non-empty string id of at most 64 characters, or with invalid
  JSON, it answers 400 `instagramAccountId is required` and deletes nothing.
  It used to delete every account of the workspace when the body named none.
- An id of another workspace answers 404 `Instagram account not found`.
- A valid id deletes exactly `{ workspaceId, id }`. The row cascades to the
  account's campaigns, contacts (with tags and offer history), DM logs, link
  clicks and follower history. Nothing is unsubscribed at Meta.
- Each disconnect writes a WARNING event: "Instagram account @<name>
  disconnected: <n> campaigns and <m> contacts deleted" (payload `userId`).

Settings asks first, still with `window.confirm`, and says truthfully what
goes, with the counts (`disconnectConfirmText`), that "Connect Instagram"
repairs a connection while keeping everything, and that opt-outs stay
respected after a reconnect: a stop word's opt-out record
(`ConversationOptOut`, docs/human-handoff.md) belongs to the workspace and
the account's Instagram business id, not to the account row, so it survives
the delete. A refused
disconnect shows "The account could not be disconnected. Reload the page and
try again." instead of reloading. Members see no "Disconnect".

In the app review's demo workspace (`Workspace.reviewDemo`) the account with
the earliest `connectedAt` is the operator's demo account
(`lib/review-login/demo-account.ts`): the operator connects it before any
reviewer can sign in, and a reconnect keeps `connectedAt`. The route answers
403 `demo_account_locked` for it and deletes nothing; its Settings row shows
"Demo account: stays connected during the review" instead of "Disconnect".
Any other disconnect in a demo workspace works as above and also sends one
e-mail to `OPERATOR_EMAILS` with the web app's mail transport (nothing
without the variable): which account, when, what went with it, that the demo
account stays; the handle only in the body.

## Mixed versions

Vercel runs the migration before the new web app goes live; the worker
updates afterwards with `update-worker.sh`. An older worker runs against the
newer schema without trouble: the four columns are nullable and it never
reads them. A newer worker against a schema without them would fail every
comment, tap, DM, follow-up and offer job, because Prisma's
`include: { instagramAccount: true }` selects every column the client knows;
`update-worker.sh` therefore refuses to restart the worker while a migration
of its commit is still pending. Wait until Vercel shows `success`, then
update the worker.

## App Review

- Every requested permission needs a successful call in the 30 days before
  the submission. The daily read is meant to be that call for
  `pages_show_list`: one call a day per account. Whether Meta counts
  `/me/accounts` for it shows in the app dashboard up to 2 days later; if it
  does not, one call in Meta's Graph API Explorer counts as well.
- The screencast shows the permission in Settings: the account with its line
  "Facebook Page: <Page>".
- For testing whether messaging webhooks still arrive without
  `pages_read_engagement`: change the login configuration, reconnect with the
  account and its Page, and read the connect event: `found` means the link
  stays readable, `granted` means Meta hides it while the Page is granted,
  `none` means the Page was not selected. Its `scopes` name the permissions
  the new token holds, without a debug_token call by hand.
- Meta calls added: one per connect (two with the fallback) and one a day
  per Unified login account, never during a Meta pause. No messaging or
  conversations call.

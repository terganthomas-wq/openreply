# Instagram connect

How an owner or admin connects an Instagram professional account through
Unified login, and how the app keeps track of the account's Facebook Page.
Setting up the Meta app itself is in [setup](setup.md#apps-that-only-offer-unified-login).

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
`granted`) and the reconnect left it out (`none` or `denied`). The payload
also holds `scopes`, the permission names debug_token listed for the token
(`getUnifiedTokenInfo`, the same single call that reads the expiry); they stay
on the server, and Diagnostics shows only the account, the status and the
Page.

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
Page becomes `none` or `denied`. `failed` writes no event, only a console
line. The console never shows a token or a response body:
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

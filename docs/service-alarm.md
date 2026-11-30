# Service alarm

The e-mails about Instagram ([connection alert](connection-alert.md)) go out
from inside the worker, so they stop with it. The service alarm runs in the
web app instead (`lib/ops/service-alarm.ts`): it e-mails the operators when
the DM server (the worker) stops answering, its queue stands still or the
database does not answer, sends a reminder every 12 hours while that lasts,
and one all-clear when it is over.

Recipients: `OPERATOR_EMAILS`, otherwise the addresses of `ALLOWED_EMAILS`
(`operatorRecipients`, `lib/ops/operators.ts`, the same as the reminders
before the app review sign-in ends). Transport: the web app's own,
`RESEND_API_KEY` or `EMAIL_SERVER`, with `EMAIL_FROM`. Without recipients or
a transport nothing is read or claimed.

## What counts as down

| Signal | Source | Counts as down |
| --- | --- | --- |
| Worker silent | `health:worker:dm:last`, the time of the worker's last heartbeat (written with every heartbeat, kept 30 days) | older than 10 minutes. Without the key (a worker from before it): the heartbeat key `health:worker:dm` missing at two checks at least 10 minutes apart |
| Queue stuck | the queue's counts, by the rule of `/api/health` (`HEALTH_STUCK_QUEUE_WAITING` jobs waiting and none active, `lib/ops/service-health.ts`) | at two checks at least 10 minutes apart |
| Database, as the worker sees it | `health:worker:dm:db` = `{ ok, at, failures, intervalMs }`, written by the worker's `SELECT 1` at the start of each poll (kept a day) | two polls in a row failed, while the key is at most two poll intervals plus 5 minutes old; an older key does not count ("worker silent" covers that case) |
| Database, once a day | the daily cron's own `SELECT 1`, once more 10 seconds later when it fails, kept as `ops:alarm:db` = `{ ok, at }` (2 days) | both failed; it then counts until a newer result of either source says the database answers, so the next webhook check cannot clear it minutes after the alert |
| Redis | the check's own Redis calls (3-second timeout each) | fail twice, 3 seconds apart |

Sightings live in `ops:alarm:seen:<worker|queue>` (`SET NX`, a day) and go
when the signal is fine again.

## When it checks

- After every webhook with a valid signature, scheduled with Next's `after()`
  once the answer is sent, at most one check per 5 minutes across instances
  (`SET ops:alarm:check NX PX 300000`). The answer to Meta never depends on
  it.
- In the daily cron (`/api/cron/refresh-tokens`, 05:00 UTC), as a step of its
  own before the cron's database work.
- So a stopped worker is noticed with the first webhook at least 10 minutes
  after it stopped, at the latest by the morning cron. A quiet night can delay
  the mail.
- No database wake-up of its own: the webhook path reads Redis only and
  touches the database only to record a mail that went out. The database
  signals come from the worker's poll and the cron, which wake it anyway.
  `/api/health` is no trigger: an outside pinger on it would wake the database
  on every call.

## Mails

- One incident at a time, `ops:alarm:state` = `{ since, signals, mails,
  lastMailAt, clearedAt }` (30 days), decided again and written under a short
  lock (`ops:alarm:lock`, `SET NX PX 30000`), so two instances never send the
  same mail.
- The alert when a signal first counts as down; a reminder every 12 hours
  while one does; one all-clear at the first check where none does, only
  after an alert. A new incident within an hour after an all-clear waits until
  that hour is over. One mail lists every signal that counts.
- Each mail to each person carries the Idempotency-Key
  `service-alarm:<since>:<mail number>:<hashed recipient>`. A send without an
  answer gives the mail back for the next check, with the same key; a refusal
  keeps it (one WARNING event).
- Every mail that went out writes one INFO event without a workspace, "Service
  alarm: <alert|reminder|all-clear> e-mail sent to <n> people (<signals> since
  <time>)": kinds and times only.
- The mail (`lib/ops/service-alarm-email.ts`, German for `DEFAULT_LOCALE=de`,
  English otherwise) says what is down and since when, what it means (DMs
  wait in the queue; once it runs again, comments within their 7 days and taps
  within 24 hours are still answered, and the sweep finds comments of the last
  72 hours), what to do, and links `{NEXTAUTH_URL}/diagnostics`. Never a host,
  an IP address, an error text, a name or an Instagram id.

## Redis down

The check then runs at most once every 15 minutes per web app instance
(process memory). There is no state, no database call and no event, one
console line only. The mail's key carries the 12-hour period in UTC,
`service-alarm:redis:<date>-<00|12>:<hashed recipient>`, and its subject and
text name no time, so they are the same on every instance: Resend sends a key
it saw in the last 24 hours only once, so several instances still send one
mail per period. It says that no all-clear follows and that Diagnostics loads
again once the queue answers. With SMTP the key does nothing, so with SMTP
this mail goes only from the daily cron, at most once a day.

In practice: when Redis cannot be reached at all, the webhook route itself
waits for it (the queue's connection retries without a limit), so no webhook
answers and no check runs after one; the mail then comes from the daily cron.
A Redis that answers with errors (full at its memory limit, read-only) fails
at once, and the first webhook check after it sends the mail.

## What to check

1. Diagnostics (linked in the mail).
2. On the worker's server: `pm2 status`, `pm2 logs openreply-worker --lines
   50`; `pm2 restart openreply-worker` when it is not running.
3. The server itself: is the VM running at its cloud provider?
4. The database: is its plan's quota used up?

A planned stop of the worker for more than 10 minutes sends a mail as well,
and then the all-clear. A worker update restarts it for seconds only.

## Rollout and rollback

Until the worker update, the old worker writes neither
`health:worker:dm:last` nor `health:worker:dm:db`; meanwhile the worker counts
as silent only by its heartbeat missing at two checks 10 minutes apart. No
new job type: no `WORKER_FEATURES` entry. A revert stops the mails; the keys
`ops:alarm:*`, `health:worker:dm:last` and `health:worker:dm:db` expire by
their lifetimes, at most 30 days.

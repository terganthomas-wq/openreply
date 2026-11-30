# Retention

The app deletes on its own what it no longer needs (`lib/ops/retention.ts`):

| What | Where | Deleted after |
| --- | --- | --- |
| Stored Meta notifications, with comments, DMs and names | `WebhookEvent` | 30 days, in every status (`PENDING`, `PROCESSED`, `FAILED`) |
| Completed queue jobs, with comment and DM texts and names | Redis, `bull:dm-processing:completed` | 7 days after they finished |
| Failed queue jobs | Redis, `bull:dm-processing:failed` | 24 hours after they failed |
| The queue's event log, with job ids (several carry Instagram ids) | Redis, `bull:dm-processing:events` | trimmed to about the last 1000 entries |

Meta's Platform Terms ask to delete data that is no longer needed. The
clean-up of an unsent DM ([contacts](contacts.md#unsent-messages)) searches
the stored notifications of exactly these 30 days, so no older copy of an
unsent message is left behind; `RAW_EVENT_RETENTION_MS` is never longer than
`UNSENT_LOOKBACK_MS` (a unit test holds it).

## When it runs

- As the last step of the worker's poll (`worker/dm-worker.ts`), at most
  once an hour per process. The poll wakes the database anyway, so a
  database that sleeps between polls (Neon's free plan) is not woken for
  it, nothing new lives in Redis, and a revert stops it. The hour is counted
  from the start of a run, because the poll's interval can start a poll
  while the last one still runs. A restart runs it once more, which is
  harmless.
- One run deletes at most 20 batches of 500 notifications (oldest first,
  through the `createdAt` index) within 20 seconds, and at most 1000
  completed and 1000 failed jobs. What is left goes with the next run. The
  cutoff is computed once per run. A row therefore lives at most 30 days plus
  an hour and one poll interval (about 90 minutes with a 30-minute poll).
- Waiting, delayed and active jobs are never touched (an offer that starts
  22 hours later stays), and neither are the queue's default job options,
  so no add changes its meaning.
- A run that deleted something prints one line to the worker's log:
  `[DM Worker] Retention: <n> stored notifications older than 30 days, <m>
  finished jobs deleted (complete)`, or `(more next run)` when a limit
  stopped it. Counts only.
- A failing step never stops the other. A failure prints its step with the
  error's class and code, and writes one WARNING event per process and day,
  "Retention failed: <step> (<class> <code>)", never a payload, a text or an
  id. No INFO event per run: hourly events would push everything else out of
  Diagnostics' newest events.

## Who relied on older rows and jobs

Nothing references `WebhookEvent`, so a delete touches no other row. Its
readers and what changes for them:

- The clean-up of an unsent DM and the stop-word backfill read 30 days:
  aligned.
- The messaging silence check (7 days) and the lost-tap search (the silence
  plus 24 hours): unaffected for silences under 29 days. For longer ones a
  tap is continued only within 24 hours of the tap, so at most the search's
  listing changes, never a send.
- The sweep's and the catch-up's ad copies of a post (`adMediaFor`, only for
  campaigns bound to one post): the lookup takes its interval from
  `RAW_EVENT_RETENTION_MS` (it read 90 days before), so an ad copy is found
  only through a comment on it that arrived by webhook in the last 30 days.
- Diagnostics lists webhook failures of the last 30 days only.

BullMQ ignores an add whose id it still holds. Nothing relies on that for
longer than Meta redelivers a failed delivery (up to 36 hours, by Meta's
webhook docs): a comment's DM has its durable claim, a tap's, a DM's and a
confirmation's answer its `PostbackDelivery` claim, a DM keyword's answer
its unique `dm:<mid>` log row. Two ids have no durable guard: one read
fallback per person and campaign (`read_fallback_…`) and one follow-up
(`followup_<campaign>_<person>`). After 7 days (before: once the last 1000
completed jobs had moved on, on a busy reel within hours) a new read receipt
or tap can queue them again; a read fallback then still goes out only while
no link was sent and the messaging window is open, a follow-up only inside
an open window.

## Signature failures

A webhook whose signature check fails writes the WARNING "Webhook signature
verification failed" with `hadSignatureHeader` and `bodyLength` only. It no
longer keeps the first 200 characters of the body: a real Meta delivery that
fails the check (a wrong app secret) holds a follower's comment or DM, and
operational events have no retention yet. Events written before this change
keep their preview.

## What stays

The DM logs, contacts, opt-out records, operational events, the claims that
keep a send from repeating (`PostbackDelivery`), the worker's alert list in
Redis (`alerts:worker:dm`, 25 entries), short-lived Redis marks (own sends 6
hours, unsure sends 10 minutes, unsent marks 7 days) and the worker's log on
its server (pm2-logrotate keeps 7 files of 10 MB). After a contact is
deleted, finished jobs that name the person stay in Redis up to 7 days and
failed ones up to a day, because the deletion does not touch the queue.

## Rollout and rollback

Until the worker update ("Worker now at …") nothing is deleted. Its first
poll starts about 10 seconds later, and that first run deletes the
completed jobs older than 7 days, the failed ones older than a day and the
notifications older than 30 days, within the limits above. A revert stops
further deletion; what is deleted stays deleted.

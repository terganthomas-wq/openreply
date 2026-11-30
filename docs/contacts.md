# Contacts

A contact is one Instagram user as one connected account sees them: their
Instagram-scoped id (IGSID), their handle when a comment carried it, and the
tags they got. The same person on two connected accounts is two contacts,
because Instagram gives them a different id on each. A contact is recorded
when a campaign's keyword matches their comment, on every button tap (also
one on a button of a campaign paused or deleted since, which nothing
answers) and on every DM they send, also one without text (a photo, a voice
note, a sticker, the heart), which no campaign answers but which opens the
messaging window. A DM without text is recorded by its own worker job: a
worker from before that job skips it, and such a DM is then never recorded,
also not by the newer worker that follows.

Contacts belong to the account, not to a campaign: pausing or deleting a
campaign keeps them and their tags. Disconnecting an Instagram account in
Settings deletes its contacts, with their tags and offer history; after a
reconnect everyone starts fresh and can get every offer again.

## Tags

A tag records a step and the time it was first set; a repeat keeps that time.
Campaigns add their delivery tag (**After the link** in the campaign editor)
when their link reaches someone, and every offer adds its tags as people go
through it: offered, interested, sent, clicked, and signed up once its
landing page reports the sign-up (`docs/offers.md`). Tag names are yours and
are matched exactly. The campaign editor suggests the tags that exist, so one
name is not spelled two ways.

## The Contacts page

**Contacts** in the sidebar lists everyone, last seen first. Search by handle
(any part, any case, with or without the @) or by a whole Instagram ID; the
search starts at two characters. Filter by tag and, with several connected
accounts, by account. The funnel tiles on the Offers page open the list
filtered by that stage's tag.

A contact's page shows their account and id, when they were first and last
seen and when they last tapped a button or sent a DM (Instagram's 24-hour
messaging window counts from there), their tags with dates, and for every
offer how far they got, with the sign-up their landing page reported and its
confirmation in the chat where there are some. Below, one history, newest
first: their comments, button taps and DMs with the DM log's status, every
offer stage, every tag and their clicks on campaign links. It shows the latest 100 DM log entries and
the latest 50 clicks. Entries of a deleted campaign say so, and a DM the person
unsent says "Message unsent" instead of its text (below).

## Paused and opted out

A contact can be paused or opted out (docs/human-handoff.md). Paused: no
automated message before `automationPausedUntil` (9999-12-31 means until the
owner resumes it), with the reason in `automationPauseReason`:
`HUMAN_REQUESTED` (the person wrote a hand-off word such as "Mensch",
`humanRequestedAt` keeps when), `OWNER_REPLIED` (the owner answered by hand)
or `OWNER_PAUSED` (the owner's "Pause automation"). Opted out:
`automationStoppedAt` is set, by a stop word or the owner's "Mark as opted
out", until a start word or "Lift opt-out". An opt-out is also kept in
`ConversationOptOut`, keyed by the workspace, the account's Instagram
business id and a keyed hash of the person, so it survives disconnecting
the account, a reconnect and deleting the contact; the next contact of that
person shows "Opted out" again as soon as anything is sent their way.

The Contacts page shows the state on each row ("Asked for a person · paused
until …", "Paused until …", "Opted out since …") and filters by it with the
chips "Paused" and "Opted out" (`?automation=paused|stopped`, the link in
the hand-off e-mail). A contact's page shows it with why and until or since
when, and owners and admins resume, pause (24 hours, 72 hours, 7 days or
until resumed), lift the opt-out or mark the person as opted out there
(`PATCH /api/contacts?id=`). The stop tag ("Abgemeldet" or "Opted out" while
nothing is saved) comes and goes with the opt-out; the hand-off tag stays.

## Unsent messages

When someone unsends a DM, Meta reports it with a webhook and asks the app to
delete what it stored of that message; the app review tests this. The webhook
route does it in the same request and asks Instagram nothing
(`lib/conversation/unsent.ts`):

- The DM log entries of that DM (the answers to a DM keyword) lose its text and
  get `textRemovedAt`. The DM logs, Recent Activity on the dashboard,
  Diagnostics and the contact's history say "Message unsent". An answer that
  still waits, for example for the end of an account pause after a Meta
  request limit, does not go out: its entry is FAILED with "Not sent: the
  person unsent the message".
- Queued answers stop. The DM's job and its copies for an account pause are
  removed from the queue in any state but active. A job the worker runs at
  that moment loses its text in Redis, the worker sends nothing once it sees
  the unsend before the send, and at its end it removes the text from its own
  data and from the DM log entries it wrote. A reply word (B7) is answered by
  a postback job of its own, `replyword_<account>_<mid>`, removed the same
  way; it and every copy of it check the marker below before anything leads
  to Instagram, and again after asking Instagram about the person (the
  follow check, a live name lookup) and right before the link is reserved
  and sent, so a running job sends neither the follow request nor the link
  for a word unsent by then, and a link that waited for an account pause on
  its behalf is logged "Not sent: the person unsent the message". It holds
  the DM's id, never its text.
- The stored Meta notifications (`WebhookEvent`) of the last 30 days that hold
  the message lose its content: text, attachments, what it replied to. Its id
  and Meta's flags stay, so the messaging silence check still counts it, and
  button taps and read receipts in the same notification stay as they are. A
  notification older than 30 days is deleted as a whole by the retention
  ([retention](retention.md)), so no older copy keeps the content.
- For 7 days Redis keeps a marker, `own:unsent:<hash>` (a hash of the
  message id, no text). An original that arrives after its deletion, for
  example a delivery Meta repeats after an error, or one in the same
  delivery as its deletion, is stored without its content, gets no answer and
  does not update the contact. The route looks at the marker once more right
  after it stored a notification with message content (one more MGET, only
  then), and a message marked by now loses its content in that row at once,
  written only while the row is as stored, and gets no job. The deletion sets
  its marker before it searches the stored notifications, so an original and
  its deletion handled at the same moment on two instances never leave the
  original's copy behind. Should Redis fail at that look, the row is kept as
  stored; should the write fail, nothing answers the message and the row
  keeps its content until the [retention](retention.md) deletes it.
- Diagnostics shows one INFO event, "Unsent message: its stored text was
  removed": the sentence only, no text, no Instagram id. Its counts (DM log
  entries, replies stopped, stored notifications and whether the search
  read them all, jobs) stay in the event's stored payload; Diagnostics does
  not show them, and an operator who needs them reads them read-only from
  the database. A deletion Meta delivers again changes nothing and writes
  no second event.
- A database or Redis that is briefly unreachable fails the webhook (500), so
  Meta delivers it again; every step can run twice. So does a Redis error
  reply that passes: OOM (Redis Free is full under `noeviction`), READONLY,
  LOADING, BUSY, TRYAGAIN, MASTERDOWN, CLUSTERDOWN or MISCONF. When only the
  Redis steps fail (the marker, the jobs), the DM log and stored-notification
  steps, which need no Redis, still run first, and then that Redis error is
  thrown; the marker, the jobs and the INFO event follow with the
  redelivery that gets through. Any other error writes the ERROR event
  "Unsent message clean-up failed: <error class and code>", and the webhook
  is answered 200, since a repeat would fail the same way.
- Kept: the contact and its last interaction (neither holds message text). A
  DM without text has no job with content (its job records the sender only),
  and a button tap holds no text either. The account's own unsent messages
  lose their content in the stored notifications as well.
- The Inbox reads Instagram live, so the message is gone after its next read.
  A copy of the list stored in the browser shows it at most until that read
  ([Instagram reads](instagram-reads.md)): after an unsend, press **Refresh**.
- While a release rolls out, the worker learns about the unsend only after
  its update: an answer it sends in exactly those seconds can still go out,
  and the DM log entry it writes then keeps the text; nothing removes it
  later.
- Only unsends that reached the app after this clean-up was rolled out (on
  29 November 2026) are cleaned. Deletions that arrived before (stored from
  26 November 2026 on) or while it was rolled out were not cleaned
  afterwards; a read-only count that day found none in the 30 days before.
  Their stored notifications go with the 30-day retention anyway.

## Deleting a contact (data deletion requests)

Owners and admins can delete a contact on its page, for example when the
person asks for their data to be deleted. In one transaction:

- the contact goes, and with it their tags and offer history, sign-ups
  included. The personal codes their offer links carried to a landing page
  (`ig=`) go with the offer rows: a later report of such a code answers 404;
- their clicks on campaign links are deleted;
- their DM log entries stay, anonymised: no Instagram id, no name and no
  comment or DM text. The campaigns' counts keep them, and a comment that
  was answered stays marked as answered, so the reconciler never answers it
  again. Button-tap entries, whose id contains the Instagram id, get a new id;
- the worker's events in Diagnostics lose the person's Instagram id and
  handle; where a failed job's id or a message contains the Instagram id, it
  reads "deleted". What an event says about the campaign or offer stays. An
  event whose details would still name the person loses its details. The
  workspace's events are matched by the Instagram id, which Instagram gives
  per account;
- the raw webhook payloads that name the person on this account (their
  comments and DMs word for word, their button taps) are emptied. The entries
  themselves stay, with their status and error, for Diagnostics.

This cannot be undone. If the person comments, taps or writes again, they are
recorded as a new contact and can be offered everything again. An opt-out
stays: its record (`ConversationOptOut`, a keyed hash, no Instagram id) is
not part of the contact, so someone who asked for no more messages gets
none after their contact was deleted either. A comment whose
DM was still being retried when the contact was deleted can still be answered,
which records them anew.

Not touched by the deletion: jobs already queued for the person.

Contacts are personal data: the service API and the MCP server do not expose
them.

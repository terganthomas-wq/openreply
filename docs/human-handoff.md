# Path to a person, stop word, pauses

A DM that is only a hand-off word ("Mensch", "human") hands the conversation
to a person: automated messages to that person pause, the contact gets a tag,
the owners and admins get an e-mail, and a confirmation goes out if the
workspace saved one. A DM that is only a stop word ("Stopp", "stop") ends
every automated message to that person until they send a start word or the
owner lifts it (Meta's Developer Policies 5.2.b). Ordinary sentences never
trigger either. The owner sees the state in Contacts, the Inbox and on the
Comments page, and changes it there.

The modules: `lib/conversation/normalize.ts` (the normalizer),
`lib/conversation/controls.ts` (the words, texts and limits),
`lib/conversation/automation-block.ts` (what a state means for a send),
`lib/conversation/automation-state.ts` (the writes, the opt-out record, the
clean-up), `lib/conversation/control-messages.ts` (a control word in the
worker), `lib/ops/handoff-email.ts` and `lib/ops/handoff-mail.ts` (the
e-mail).

## Which messages count

Only the whole message counts. It is normalized first: NFKC (full-width
letters fold), lower case, emoji, punctuation and symbols removed, white
space collapsed. A message over 60 UTF-16 units, an empty one, an attachment,
a reaction and a comment never count (comments are public). Then the
normalized message must equal one normalized word of a list:

| DM | Result |
| --- | --- |
| `Mensch`, `MENSCH!`, `mensch 🙏`, `„Mensch“`, `human`, `talk to a human` | hand-off |
| `Mensch, ist das gut!`, `Ein Mensch hat mir geschrieben`, `menschlich` | nothing |
| `Stopp`, `STOP!!!`, `stopp bitte`, `Abmelden`, `Bitte keine Werbung` | stop |
| `Stop, das ist ja krass`, `Aquastop`, `stoppt` | nothing |
| `start` while stopped | start |
| `start` while not stopped | an ordinary DM |

Should a message match two lists, stop wins over hand-off, hand-off over
start; saving refuses a word in two lists anyway. A start word acts only
while the person is stopped; otherwise the DM goes on like any other.

Built-in words, German and English together whatever the language, so an
English demo and German followers both work:

- hand-off: mensch, mensch bitte, bitte mensch, mit einem menschen sprechen,
  echter mensch, human, human please, talk to a human, real person
- stop: stopp, stop, stopp bitte, bitte stopp, abmelden, abbestellen,
  unsubscribe, stop please, please stop, stop messaging me, no more
  messages, opt out, bitte keine werbung, keine nachrichten mehr, bitte nicht
  mehr schreiben
- start: start, starten

## What a word does

In the worker's message job, before any campaign looks at the DM. The state
is written on the job's first run only: a copy of the job (for an account
pause) sends the confirmation and nothing else, so a copy of an old "start"
never undoes a later "stop". Nor does a start word on a BullMQ retry of the
job (see "A database error" below).

- **Hand-off:** `Contact.humanRequestedAt` = the DM's time; a pause with the
  reason `HUMAN_REQUESTED` for the workspace's hours (built in: 72) or until
  resumed; the hand-off tag; the e-mail; an INFO event `handoff`.
- **Stop:** `Contact.automationStoppedAt` (an earlier time stays), an opt-out
  record (below) and the stop tag, in one transaction. Then the clean-up:
  the person's open offers (`sentAt` and `stoppedAt` null) stop with
  `CONTACT_STOPPED` and lose their reminder job, and the follow-up jobs
  (`followup_<campaign>_<person>`) and read-fallback jobs
  (`read_fallback_<account>_<person>_<campaign>`) of the account's campaigns
  are removed. An INFO event `opt-out`.
- **Start:** only while stopped, and only on the job's first attempt: the
  stop time, the opt-out record and the stop tag go. An INFO event `opt-in`.

No campaign answers a control word, and it writes no DM log row (rows belong
to campaigns).

**The confirmation** goes out only if the workspace saved a text for that
word, and only while the state is still what the word made it. It is a plain
DM, a direct answer inside the window the person's DM just opened; a job
that runs after that window closed (counted from the DM or a later tap or
DM of the person) asks Meta nothing. At most one per person and word in 10
minutes (Redis `control_ack:<account row>:<person>:<word>`, expiring with
the 10 minutes), counted in the monthly DMs, claimed per message, so a retry
or a redelivered webhook sends none. While the account is paused for a Meta
request limit, it waits for the pause as a copy of the message job, as long
as the window from the DM allows it. A refusal is logged ("Confirmation of a
… word not sent") and never tried again.

**In standby** (another app is the conversation's primary receiver, Meta's
Handover Protocol): the webhook route queues text DMs from `standby` as jobs
of their own (`process-standby-message`, with the message job's id), so a
person who writes "Stopp" is opted out wherever they write it. Such a job
runs B6's unsent check and the control words only: state, tag, clean-up and
the e-mail. It never sends a confirmation or a campaign answer and records
no window (the app may not write there). A worker from before ignores the
job name, where it would have answered a `process-message` job like any DM.

**A database error** while the worker handles a control word, its lookup of
the DM's account included, fails the message or standby job before anything
is sent, and BullMQ's retries (after 5 and 15 minutes) handle the DM again,
so a short outage does not lose the word (the worker log shows the failed
attempt). The state writes are idempotent and the confirmation is claimed
per message, so a retry sends no second one. That holds for one word
repeated, not for an older word that overtakes a newer one: a stop keeps its
earliest time, so nothing tells whether the person wrote a stop word after
the start word that failed. A start word on a retry (`attemptsMade > 0`) is
therefore not applied: the worker logs "Start word not applied: it came in
again after an error", writes an INFO event `start-not-applied` (without the
text), sends no confirmation, and no campaign answers the DM.
The person stays stopped and writes the start word once more; losing a start
is the safe direction. A stop or hand-off word on a retry is applied as
before. A job that BullMQ runs again after a worker crash (a stalled job)
keeps `attemptsMade` at 0 and lifts the stop as before.

## A pause delays, a stop ends

Every automated send checks the person's state right before its first Meta
call (`personBlock`): the contact's own state, and, when the contact shows no
stop, the opt-out record. Clean-up only spares jobs; the check decides.

| Send | stopped | paused `OWNER_REPLIED` | paused `HUMAN_REQUESTED` or `OWNER_PAUSED` |
| --- | --- | --- | --- |
| A direct answer to the person's own action: keyword comment (webhook, sweep, catch-up, sent by hand), the opening DM's button or its reply word (B7), the follow check and its re-check, a DM keyword, an A2 lost tap, the offer's "yes" with its confirmations and card, the sign-up confirmation | not sent | sent | held while the window allows, otherwise not sent |
| Started by the app: the offer's start (also the 22-hour late start), its pitch messages and reminder, a campaign's follow-up, the read fallback | not sent | held | held |

**Held:** the window is Instagram's 24 hours from the person's last tap or DM
(for a tap: its own time), less 5 minutes. When the pause ends before the
window closes, a copy of the job runs at the pause's end plus up to a minute,
`<the job's id>_held_<n>` (at most 3), and decides again then. A read
fallback's copy runs a minute later still, so that a tap's or DM's copy for
the same pause delivers first and the fallback stands back. Otherwise the job
ends as it would with a closed window: an offer start writes **no**
`ContactOffer` row ("Offer skipped: messaging window closed"), so the offer
stays available for the person's next trigger; a running offer message stops
with `WINDOW_CLOSED`; a follow-up writes the INFO event "Follow-up not sent:
automation paused for this person"; a read fallback ends silently.

**Not sent:**

- A comment is not answered for any campaign: no DM, no public reply, no DM
  log row, no attempt used, and one INFO event `comment-kept-back`. The
  30-minute sweep skips the authors who are stopped or paused by a hand-off
  or the owner (one query per account and sweep, plus the account's opt-out
  records), so the comment causes no job every 30 minutes; once the pause
  ends, the next sweep answers it while it is within its 72 hours. The same
  holds after an opt-out, by design: a kept-back comment leaves no row, so
  once the person writes the start word they leave the sweep's skipped
  authors, and the next sweep answers a keyword comment from the time of the
  opt-out (DM and public reply) while it is within its 72 hours. The person
  opted in again, and the DM answers their own comment. For a campaign on
  every post the sweep reads only the newest posts
  (`COMMENT_POLL_MEDIA_LIMIT`, 10 when unset), so a comment kept back under
  an older post is never answered after the pause; a record of kept-back
  comments with their post, requeued when the pause ends, is left for later.
  A comment sent by hand from the Comments page gets its campaign's row
  FAILED with "Not sent: automated messages to this person are paused" (or
  "… the person opted out …"), without an attempt, so the page says why.
- A tap's link that waited for an account pause (`reveal:` row PENDING) is
  logged FAILED with the same reason. A kept-back tap is still recorded with
  its time: it opened the window.
- An offer message stops with `CONTACT_STOPPED`, or with `CONTACT_PAUSED`
  when a direct answer cannot wait; an offer already delivered is only
  reported. The sign-up confirmation is reported skipped, the offer stays.
- A follow-up writes "Follow-up not sent: the person opted out of automated
  messages".

A stop also ends what was already held: each copy checks again. The A1
catch-up and the A2 lost-tap search are unchanged; their jobs meet the same
checks.

The Inbox never blocks a reply by hand: a person answers in every state. For
someone who opted out the open thread says so.

## The opt-out record

Contacts cascade with their account row, so "Disconnect" and a reconnect
(a new account row with new contacts) would forget a stop. A stop therefore
also writes a `ConversationOptOut` row: the workspace, the account's
Instagram business id (`InstagramAccount.instagramId`, stable across
reconnects) and `hashRecipientId(igsid)`, a keyed hash, never the Instagram
id. Every send looks it up (one unique lookup) when the contact shows no
stop; a hit counts as stopped and seeds the contact again (its stop time and
the stop tag), so Contacts shows "Opted out" again after a reconnect once
anything would be sent to the person (a keyword comment, a tap on a button,
a DM keyword; a tap also marks the contact it records for someone who had
none). The Inbox reads the records directly. The record is deleted with its
workspace, by a start word and by "Lift opt-out". Deleting a contact keeps
it, so someone who asked for no more messages stays opted out if they
comment again.

The hash is keyed with `NEXTAUTH_SECRET`. That secret must never change: with
a new one every record would stop matching.

## The e-mail to the owner

On a hand-off, at most one e-mail per contact in 24 hours (a claim on
`Contact.handoffMailSentAt`, given back only when nobody got it and a send got
no answer). It goes to the workspace's owners and admins
(`incidentMailRecipients`); the app review's demo workspace sends it to
`OPERATOR_EMAILS` only. Transport, sender and language are those of the
other e-mails (`RESEND_API_KEY` or `EMAIL_SERVER`, `EMAIL_FROM`,
`DEFAULT_LOCALE`). Subject: "Someone asked to talk to a person (@account)",
German „Jemand möchte mit dir persönlich schreiben (@account)“, with the
business account, never the person. The body names the person's handle,
when they asked (Berlin time in German, UTC in English), what the product
did (paused until when, the tag, whether a confirmation goes out) and links
to `/inbox` and `/contacts?automation=paused`. Not in it: the message, any
id, any tracking. Without mail settings the hand-off works all the same.

## What the owner sees and does

- **Contacts:** each row shows the state ("Asked for a person · paused until
  …", "You replied by hand · paused until …", "Paused until …", "Opted out
  since …"); the chips "Paused" and "Opted out" filter
  (`/contacts?automation=paused|stopped`).
- **A contact's page:** the state with why and until or since when, when the
  person last asked for a person, and the buttons for owners and admins:
  "Resume automation", "Pause automation" for 24 hours, 72 hours, 7 days or
  until resumed, "Lift opt-out" (only if the person wants messages again)
  and "Mark as opted out" (when the person asked in their own words). None
  asks first; each can be undone.
- **Inbox:** a badge in the list ("Wants a person", "Paused", "Opted out"), a
  line above the open thread with the state, "Resume automation" and "Mark
  as opted out".
- **Comments page:** a stopped or paused author's row says so, links to the
  contact, and "Send DM" is off. The send route answers 409 `contact_stopped`
  or `contact_paused` (with `pausedUntil`); a pause after the owner's own
  reply does not block it.
- **Diagnostics:** INFO events for every change (`handoff`, `opt-out`,
  `opt-in`, `automation-resumed`, `automation-paused-by-owner`,
  `stop-lifted`, `opt-out-by-owner`) and for kept-back comments, with the
  Instagram id as `userId` (so a contact deletion scrubs it) and the
  `contactId`, never an address or a message text.

API: `GET /api/contacts` gives every contact `automation: {state, until,
reason, since}` or null and filters with `automation=paused|stopped`; a
contact's detail adds `humanRequestedAt`. `PATCH /api/contacts?id=` (owners
and admins; 403 for members, 404 for another workspace's contact) takes
`{action: "resume"}`, `{action: "pause", hours: 1..720 | null}`,
`{action: "lift-stop"}` or `{action: "stop"}` and answers `{automation}`.
`GET /api/instagram/conversations` gives each conversation `contactId` and
`automation`, from the database only.

A new pause never shortens one that runs: it ends at the later of both, and
its reason is the stricter one (a hand-off stays a hand-off). "Resume
automation" ends any pause, and only the pause: the hand-off tag stays, as
the record that and when the person asked for a person, and the "Paused"
filter follows the pause, not the tag.

## A reply by hand

When the owner answers a person by hand (in the Instagram app, in the
Business Suite or in the Inbox), automated messages to that person can pause
(decision 7), so the app does not talk over a conversation a person took
over (`lib/conversation/owner-reply.ts`). Settings has three modes: pause
for N hours (1 to 168), only log ("observe"), or off. While nothing is saved
the mode is observe with 6 hours, and pausing needs an explicit choice: a
24-hour pause would end the 22-hour offer of nearly everyone the owner talks
to. Recommended: observe for two days, check the events, then switch to
pause.

Every message the account sends comes back as an echo (`message.is_echo`,
the business as sender, the person as recipient), the app's own included. A
reply by hand is an echo the app did not send:

1. `lib/instagram/send-messages.ts` registers each send through the
   account's own Meta app (`lib/instagram/own-sends.ts`): after Meta's answer
   `own:mid:<digest of message_id>` for 6 hours; after a send whose outcome
   is unknown (no confirmed refusal) the time the send started in
   `own:unsure:<account>:<person>` for 10 minutes (the start, not when the
   error arrived: Meta may create the message and answer with an error much
   later, and the echo carries the time Meta created it). The private-reply
   senders take an optional `recipientId` (the commenter) for this marker;
   the worker passes it at all five call sites. Best effort, at most 2
   seconds, never failing a send; about 200 bytes per sent message for 6
   hours.
2. The webhook route (`lib/queue/process-webhook.ts`), Redis only and before
   anything else, reads echoes in `messaging` and `standby`
   (`parseEchoEvents`). One whose `message.app_id` is this app's
   (`META_APP_ID` or `INSTAGRAM_APP_ID`, if Meta sends the field at all) or
   whose mid is registered is dropped. Any other becomes a `process-echo`
   job (`echo_<account>_<base64url mid>`, 90 seconds late, removed when done
   and an hour after failing) with the account, the person, the mid, the
   time and whether another app was named; no text. An echo-only payload
   still costs no query and no WebhookEvent row. Errors are logged and never
   fail the webhook.
3. The worker (`handleEcho`): registered by now (the 90 seconds cover a
   register write that came after its echo), or an unknown-outcome send to
   the same person that started between 3 minutes before and 5 seconds
   after the echo: nothing. Not a Meta account, unknown, or mode off:
   nothing. The contact is read, never created (plan amendment F): an echo
   to someone without one ends there, with no row and no event. An echo from
   5 seconds before to 10 seconds after the person's own last tap or DM is
   taken for an automatic answer of Instagram (instant reply, FAQ) or another
   tool: INFO `owner-reply-automatic`, nothing paused. The 5 seconds before:
   the echo carries Meta's time, while the person's DM or tap carries the
   time the webhook route queued it, which a fast automatic answer can
   precede. Otherwise, mode pause: a pause `OWNER_REPLIED` until the
   echo's time plus the hours (a running pause is only extended, a hand-off
   stays a hand-off), INFO `owner-reply-pause`; mode observe: INFO
   `owner-reply-observed` ("would pause"). A Redis error fails the job, so
   BullMQ tries again instead of pausing on a guess. A pause starts no
   clean-up: what it holds back waits or ends by the table above.
4. The Inbox's own send (`POST /api/instagram/conversations`) applies the
   same rule right after Meta accepted it, without waiting for the echo, and
   answers the person's state as `automation`; its echo is registered like
   any send of the app.

Not detected, by design: a reply by hand within 3 minutes after the start of
a send of the app's whose outcome was unknown, a reply by hand that the
person answers within about 5 seconds, and anything on Zernio accounts (no
Meta webhooks). Counted as a reply by hand although the app sent it: a send
whose error arrives only after its echo's job ran (about 90 seconds after
the echo); there is no marker for a send still in flight. Until the worker
update, an older worker ignores `process-echo` jobs and registers nothing,
so echoes of its last sends may show up as "would pause" right after the
update; in observe mode that changes nothing.

## Settings

Settings has a card "Path to a person and opt-out" (owners and admins save,
members read), stored as `Workspace.conversationControls` (JSON, version 1).
While nothing is saved the built-in words apply, no confirmation goes out
(Developer Policies 5.6.2.d: only texts the owner saved are sent), the tags
follow the installation's `DEFAULT_LOCALE` ("Mensch gewünscht" and
"Abgemeldet" in German, "Human requested" and "Opted out" otherwise; the
worker knows no workspace language), and a hand-off pauses for 72 hours.

The card opens with the proposed confirmations and tags in the reader's
language; saving adopts them, "Use the default texts" puts them back.
German proposals: „Alles klar, ich melde mich so bald wie möglich persönlich
bei dir 🙂“, „Alles klar, ich schicke dir ab jetzt keine Links und Angebote
mehr. Wenn du sie doch wieder möchtest, schreib mir einfach START.“, „Super,
dann bekommst du wieder Links und Angebote von mir 🙂“. English: "Got it!
Someone from our team will reply here soon.", "Done. You won't get these
messages from us anymore. Reply START if you want them again.", "Welcome
back! You'll get our messages again." None of them names an automation.

Limits (`PUT /api/workspace/conversation-controls`): 1 to 20 words per list,
each at most 40 characters and not empty once normalized, no word in two
lists; confirmations at most 1,000 characters, tags at most 100; the
hand-off pause 1 to 720 hours or until resumed, the pause after a reply by
hand 1 to 168 hours. The card opens with the mode in effect: "Only log, do
not pause yet" while nothing is saved, so saving only the texts keeps it. A word that is a whole
keyword of a campaign with the DM trigger on, or a reply word of a campaign
with the reply word on (B7), is refused with the campaign's name (that
campaign would never get the DM); a campaign's reply word that is one of
these words is refused the other way round. An empty confirmation sends
nothing; an empty tag adds none.

## Rollout and rollback

Migration `20261127210000_b5_conversation_controls` adds five nullable
`Contact` columns with two indexes, `Workspace.conversationControls` and the
table `ConversationOptOut`. An older worker reads none of them and ignores
`process-standby-message` and `process-echo` jobs: until `update-worker.sh`
has run, control words and replies by hand have no effect. The settings
card says so while the running worker's heartbeat lacks
`conversation-controls` (`WORKER_FEATURES`, a notice, no gate).

**Stop words from before the rollout** (`scripts/backfill-stop-words.ts`,
`lib/conversation/stop-word-backfill.ts`). Stop words sent before B5 was
live, or before the worker update, were not honoured. The backfill applies
them once from the stored Meta notifications (`WebhookEvent`) of the last 30
days (older ones no longer exist: the retention deletes them after 30 days,
[retention](retention.md)), read in batches of 200 by `createdAt` and id:
the DMs with text in `messaging` and `standby`, each message once, without
echoes, unsent (B6 redacted), deleted or unsupported messages and the
account's own. Only
whole stop and start words of the workspace's lists count
(`matchControlWord`), per account and person in time order: a start lifts
an earlier stop, a stop keeps the earliest time since the last start; a
hand-off word is not applied afterwards. For each person whose last such
word is a stop it writes what a stop word writes (`stopContact`: the stop
time, keeping an earlier one, the stop tag, the opt-out record), or only the
record when the person has no contact on the account. Nothing else: no
confirmation, no e-mail, no event, no Meta call, no Redis. It never lifts a
stop (one the owner set stays) and never stops again someone whose opt-out
the owner lifted after that stop (a `stop-lifted` event). A second run
changes nothing.

```bash
# On the worker's server, in the app's folder (DATABASE_URL and the web app's NEXTAUTH_SECRET):
node --env-file=.env --import tsx scripts/backfill-stop-words.ts --dry-run   # the default: counts only
node --env-file=.env --import tsx scripts/backfill-stop-words.ts --apply     # only after the owner's go
```

The dry run reads inside one `READ ONLY` transaction, so it cannot write.
Both print counts only (notifications read, DMs with text, stop and start
words, people stopped, with a contact or a record only, already stopped,
lifted by the owner, accounts no longer connected), never a text, an
Instagram id, a handle or the database's address; an error prints its kind
and Prisma's code only. Without `NEXTAUTH_SECRET` the script stops before
reading anything: the records would be keyed with a fallback and never
match. A run that stops halfway leaves what it wrote; the next run completes
it.

A revert stops honouring opt-outs and pauses. List the stopped contacts
first (read-only), revert as the handbook says (the migration and the schema
stay), and fix forward quickly: the states and records stay in the database
and apply again after a redeploy.

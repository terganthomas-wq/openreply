# Conversation detail failures (issue #60)

Issue: https://github.com/diwenne/openreply/issues/60

## Observed behavior

On the reporter's account, the expanded Instagram Login conversations request
succeeded with limit=41 and failed with limit=42 or 50. Using the outer cursor
after those 41 entries with limit=1:

| Fields | Result |
| --- | --- |
| id | Success |
| id,updated_time | Success |
| id,updated_time,participants | Meta OAuthException code 1 |
| id,messages.limit(1){message,from,created_time} | Meta OAuthException code 1 |

The reporter reproduced this in Postman with a newly issued token on v25. The
original inbox error also occurred on v26. The affected entries were identified
in the Instagram app as conversations with AIs from Instagram AI Studio. This
is an account-specific observation, not a claim about every AI Studio chat or
a universal 41-conversation limit. Meta's underlying reason is unknown.

## Recovery

Healthy accounts retain the normal expanded request. Only code-1 failures
reduce the page size, until an affected entry is isolated. That entry is read
with id,updated_time, marked detailsUnavailable and retained in the list.
Traversal continues using the OUTER conversation cursor; healthy pages grow
again. The existing scope remains up to 50 unique recent conversations.

The UI explains unavailable details and disables replies without a recipient.
An owner-only conversation no longer falls back to the owner as its recipient.
No participant or recipient is inferred from an unavailable entry.

Auth, permission, rate-limit, network and minimal-metadata errors propagate.
Each list request has a 20-second timeout (`CONVERSATION_LIST_TIMEOUT_MS`;
Instagram sometimes needs more than 10 seconds when the Inbox is first
opened), and both Inbox routes allow 60 seconds in all (`maxDuration`). A long
chain of narrower retries against a slow Meta can still pass 60 seconds and
then fails like any other error. Repeated cursors and excessive traversal
fail explicitly instead of silently returning a misleading partial list.
Recovery performs additional reads, so affected inboxes can load more slowly.
Only one conversation-list request per account runs in the same mounted inbox.
This is not a global cache or a guarantee against account-level rate limits.
The next refresh retries unavailable details, allowing transient failures to
recover. Warning logs contain only code/subcode/trace, not credentials or chats.

Each narrower retry is a request of its own, so the Inbox counts it against
its hourly read budget: `getConversations` asks its `beforeRequest` before
every request after the first, and stops with the rows read so far once the
budget is used up (with none read yet, the code-1 failure stands). The list
route marks such an answer `partial`, so the Inbox puts it on top of the list
it shows instead of replacing that list with it. The
Inbox's timer reads make exactly one request (`maxPages: 1`, no retry): a
refused page fails that read and the shown list stays. Opening the Inbox and
"Refresh" read the whole list as described above, and so does the read that
replaces a list copy the Inbox painted on opening. See
[Instagram reads of the dashboard](instagram-reads.md).

## Verification

The identical application code and regression tests passed TypeScript, lint,
all 247 tests (including 16 recovery tests), and the production build on the
reporter's test branch:
https://github.com/TylonHH/openreply/actions/runs/34864292076

The reporter deployed that build and confirmed the previously affected inbox
loads again. Runtime logs changed from whole-list errors to isolated detail
warnings. AI Studio chats were identified by checking Instagram itself. An
owner-only conversation has a disabled composer, accepted by the reporter.
No outbound message test was needed for this read-path change.

The clean upstream branch excludes fork deployment and test-image workflows.
No local test runtime was available while preparing it; the application/test
files were checked against the already validated versions. Upstream CI can
rerun the normal gates for the submitted commit.

Manual regression checks:

1. Refresh the affected inbox in a fresh browser session.
2. Confirm unavailable entries are explicitly labelled.
3. Check healthy entries following them remain present within the 50-entry scope.
4. Open healthy entries and inspect their messages.
5. Open an unavailable entry and verify its explanation and disabled composer.
6. Verify a healthy second account and repeated refreshes.

# Group sending permissions - 2026-11-02

Message creation now checks fresh provider metadata and the current account's
PN/LID identity. Announcement groups deny non-admin members, while admins and
superadmins can send. Missing metadata blocks creation until it can be verified.

The web checks on selection, live/focus refresh, every 15 seconds and before a
write. The composer, attachments, voice and suggestions show the restriction;
private agent discussion remains available with delivery capabilities removed.
Confirmed-restricted failed/queued browser attempts are discarded, never revived
on reopening the group. Uncertain in-flight work is not blindly resent.

MCP checks before proposals or canonical idempotency mutations. Connector checks
before reservations and again before the provider operation/claim. Text, media,
replies, forwards, polls/events, contacts and other visible-message creation share
the guarded boundary. Explicit provider 403 errors are non-retryable. A network
race after fresh metadata remains subject to WhatsApp's final enforcement.

Reactions, votes/retractions, event responses, reads and management keep their
separate semantics; announcement status alone does not prohibit these controls.
Reference: https://faq.whatsapp.com/582420703681043 .

Tests cover member denial, admin/superadmin allowance, role changes, PN/LID,
metadata failure, no ledger/provider write on denial, interaction scope, and
browser account/chat races. The browser test exercises desktop/mobile, queue
cleanup, no automatic resend after a role change and private assistant access.

Production cleanup removed only the owner-identified message and captured payload
from its exact account/chat. Its send-attempt record remains a content-free sent
idempotency tombstone annotated OWNER_DISCARDED_DO_NOT_RETRY, so the previous
attempt cannot be retried as prepared/failed. No proposal or active agent run
remained for that chat. Private backups and sanitized rollout evidence are kept
outside Git under the release evidence directory.

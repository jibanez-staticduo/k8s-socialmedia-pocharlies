/**
 * Instagram event ingestion — writes webhook events from the instagram-connector
 * directly to the unified messages table with platform='instagram'.
 *
 * This service intentionally does NOT go through the WhatsApp-centric
 * MessageIngestionService — IG payload shape is too different (DMs / comments /
 * mentions / story_mentions vs the WA wa_message_id / @g.us model). When the
 * 5-MCP split happens, this code moves to mcps/instagram/ and shares a
 * `@mcp-socialmedia/core` repository with the others.
 */
import { createHash } from 'node:crypto';
import { Pool } from 'pg';
import { requireAccount } from '../domain/account-registry';
import pino from 'pino';
import type { MinIOClient } from '../infrastructure/storage/minio-client';
import { downloadInstagramAvatar } from '../infrastructure/storage/instagram-avatar';

export interface InstagramEvent {
  platform: 'instagram';
  account: string; // an instagram accountId of the account registry
  eventType: 'dm' | 'comment' | 'mention' | 'story_mention' | 'media' | 'unknown';
  senderId: string;
  senderUsername?: string;
  peerId?: string;
  peerUsername?: string;
  peerAvatarUrl?: string;
  peerAvatarObservedAt?: string;
  attachmentPreview?: boolean;
  providerConversationId?: string;
  direction?: 'INBOUND' | 'OUTBOUND';
  conversationId?: string;
  messageId?: string;
  text?: string;
  mediaId?: string;
  timestamp: string;
}

export class InstagramIngestionService {
  private dbClient: Pool;
  private logger: pino.Logger;

  private avatarCache = new Map<string, { ref: string; expiresAt: number }>();
  private avatarUploads = new Map<string, Promise<string | undefined>>();

  constructor(
    dbClient: Pool,
    private storage?: Pick<MinIOClient, 'uploadFile'>,
    private downloadAvatar = downloadInstagramAvatar
  ) {
    this.dbClient = dbClient;
    this.logger = pino({
      transport: { target: 'pino-pretty', options: { colorize: true } },
    });
  }

  async handleEvent(event: InstagramEvent): Promise<void> {
    try {
      // DB namespace declared by the registry (skirmshop → professional,
      // barbelpapis → personal today). An undeclared account is refused: it
      // used to be filed under 'personal' silently.
      const account = requireAccount('instagram', event.account).namespace;
      // DM events have a real message id and conversation; comments/mentions are
      // attached to a media post and we synthesise a conversation key per post.
      const ts = new Date(event.timestamp || new Date().toISOString());

      let convId: string;
      let convName: string | null;
      let convType: 'INDIVIDUAL' | 'GROUP';
      let messageType: string;
      let waMessageId: string;
      let content = event.text || '';
      const outbound = event.eventType === 'dm' && event.direction === 'OUTBOUND';

      if (event.eventType === 'dm') {
        convId = `ig_${event.account}_thread_${event.conversationId || event.senderId}`;
        convName = event.peerUsername || (outbound
          ? event.peerId || null
          : event.senderUsername || event.senderId);
        convType = 'INDIVIDUAL';
        messageType = 'TEXT';
        waMessageId = event.messageId
          ? `ig_${event.account}_${event.messageId}`
          : `ig_${event.account}_${event.senderId}_${ts.getTime()}`;
      } else if (event.eventType === 'comment') {
        convId = `ig_${event.account}_post_${event.mediaId || 'unknown'}`;
        convName = `Post ${event.mediaId || ''}`.trim();
        convType = 'GROUP'; // comments stream — multiple users contribute
        messageType = 'COMMENT';
        waMessageId = event.messageId
          ? `ig_${event.account}_comment_${event.messageId}`
          : `ig_${event.account}_comment_${event.senderId}_${ts.getTime()}`;
      } else if (event.eventType === 'mention') {
        convId = `ig_${event.account}_mentions`;
        convName = 'Mentions';
        convType = 'GROUP';
        messageType = 'MENTION';
        waMessageId = `ig_${event.account}_mention_${event.mediaId || event.senderId}_${ts.getTime()}`;
        content = content || `mention by @${event.senderUsername || event.senderId}`;
      } else if (event.eventType === 'story_mention') {
        convId = `ig_${event.account}_story_mentions`;
        convName = 'Story mentions';
        convType = 'GROUP';
        messageType = 'STORY_MENTION';
        waMessageId = `ig_${event.account}_story_${event.mediaId || event.senderId}_${ts.getTime()}`;
        content = content || `story mention by @${event.senderUsername || event.senderId}`;
      } else if (event.eventType === 'media') {
        convId = `ig_${event.account}_media`;
        convName = `Instagram ${event.account} media`;
        convType = 'GROUP';
        messageType = 'MEDIA';
        waMessageId = event.mediaId
          ? `ig_${event.account}_media_${event.mediaId}`
          : `ig_${event.account}_media_${ts.getTime()}`;
        content = content || `instagram media ${event.mediaId || ''}`.trim();
      } else {
        this.logger.debug(`Skipping unknown IG event type: ${event.eventType}`);
        return;
      }

      // Scoped by Instagram account: the same IGSID seen by two accounts is two
      // participants. The bare `ig_<id>` key made the upsert below re-file the
      // participant under whichever account wrote last.
      const senderWaId = `ig_${event.account}_${event.senderId}`;
      const isGroup = convType === 'GROUP';
      const senderName = event.senderUsername || null;

      const metadata = {
        instagram_account: event.account,
        instagram_event_type: event.eventType,
        instagram_media_id: event.mediaId || null,
        instagram_sender_id: event.senderId,
        instagram_sender_username: event.senderUsername || null,
        ...(event.eventType === 'dm' && typeof event.attachmentPreview === 'boolean'
          ? { instagram_attachment_preview: event.attachmentPreview }
          : {}),
      };
      const conversationMetadata = event.eventType === 'dm' && event.providerConversationId
        ? JSON.stringify({ instagram_conversation_id: event.providerConversationId })
        : null;

      await this.dbClient.query(
        `INSERT INTO conversations (id, name, is_group, type, wa_chat_id, last_message_at, account, metadata)
         -- ::text casts: the NAS fork rekeyed these identity columns to text
         -- (migration 008_provider_identity_schema); a text literal must not be
         -- offered as an untyped parameter on a column that could still be uuid.
         VALUES ($1::text, $2, $3, $4, $1::text, $5, $6, $7::jsonb)
         ON CONFLICT (id) DO UPDATE SET
           name = CASE
             WHEN EXCLUDED.name ~ '^[0-9]+$' AND conversations.name !~ '^[0-9]+$'
               THEN conversations.name
             ELSE COALESCE(EXCLUDED.name, conversations.name)
           END,
           metadata = COALESCE(conversations.metadata || EXCLUDED.metadata, conversations.metadata,
                               EXCLUDED.metadata),
           account = EXCLUDED.account,
           last_message_at = GREATEST(conversations.last_message_at, EXCLUDED.last_message_at),
           updated_at = now()`,
        [convId, convName, isGroup, convType, ts, account, conversationMetadata]
      );

      await this.dbClient.query(
        `INSERT INTO participants (id, name, push_name, last_seen, account)
         VALUES ($1, $2::text, $2::text, now(), $3)
         ON CONFLICT (id) DO UPDATE SET
           name = COALESCE(EXCLUDED.name, participants.name),
           account = EXCLUDED.account,
           last_seen = now()`,
        [senderWaId, senderName, account]
      );

      await this.dbClient.query(
        `INSERT INTO conversation_participants (conversation_id, participant_id)
         VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [convId, senderWaId]
      );

      const result = await this.dbClient.query(
        `INSERT INTO messages (
           wa_message_id, conversation_id, sender_wa_id, wa_timestamp,
           direction, content, message_type, is_forwarded, platform, metadata, account
         ) VALUES ($1, $2, $3, $4, $9, $5, $6, false, 'instagram', $7, $8)
         ON CONFLICT (wa_message_id) DO UPDATE SET
           content = EXCLUDED.content,
           metadata = COALESCE(messages.metadata, '{}'::jsonb) ||
                      '{"instagram_attachment_preview":true}'::jsonb
         WHERE EXCLUDED.metadata @> '{"instagram_attachment_preview":true}'::jsonb
           AND messages.platform = EXCLUDED.platform
           AND messages.account_id = EXCLUDED.account_id
           AND (messages.conversation_id = EXCLUDED.conversation_id OR messages.conversation_id = $10)
           AND messages.is_edited IS NOT TRUE AND messages.is_deleted IS NOT TRUE
           AND messages.deleted_at IS NULL
           AND (messages.content IS NULL OR messages.content = '')`,
        [
          waMessageId,
          convId,
          senderWaId,
          ts,
          content,
          messageType,
          JSON.stringify(metadata),
          account,
          outbound ? 'OUTBOUND' : 'INBOUND',
          event.providerConversationId ? `ig_${event.account}_thread_${event.providerConversationId}` : null,
        ]
      );

      if ((result.rowCount || 0) > 0) {
        this.logger.info(`IG ${event.eventType} stored: ${waMessageId} (${event.account})`);
      }
      if (event.eventType === 'dm' && event.peerId && event.conversationId && event.peerAvatarUrl) {
        const observedAt = event.peerAvatarObservedAt ? new Date(event.peerAvatarObservedAt) : ts;
        if (Number.isFinite(observedAt.getTime())) {
          await this.updateAvatar(convId, `instagram:${event.account}`, event.peerAvatarUrl, observedAt);
        }
      }
    } catch (error) {
      this.logger.error(`Failed to ingest IG event: ${error}`);
      // Fail the caller: the NAS event pipeline retries on rejection, and a
      // swallowed error here used to drop the message without a trace.
      throw error;
    }
  }

  private async updateAvatar(convId: string, accountId: string, source: string, observedAt: Date) {
    try {
      const ref = await this.storeAvatar(convId, accountId, source);
      if (!ref) return;
      await this.dbClient.query(
        `UPDATE conversations
            SET avatar_url = $3,
                metadata = COALESCE(metadata, '{}'::jsonb) ||
                           jsonb_build_object('instagram_avatar_observed_at', $4::text),
                updated_at = now()
          WHERE id = $1 AND account_id = $2
            AND (metadata->>'instagram_avatar_observed_at' IS NULL
                 OR metadata->>'instagram_avatar_observed_at' < $4::text)`,
        [convId, accountId, ref, observedAt.toISOString()]
      );
    } catch {
      this.logger.warn({ accountId }, 'Instagram peer avatar copy failed');
    }
  }

  private async storeAvatar(convId: string, accountId: string, source: string) {
    const storage = this.storage;
    if (!storage || typeof source !== 'string' || source.length > 4096) return undefined;
    const thread = createHash('sha256').update(accountId).update('\0').update(convId).digest('hex');
    const key = createHash('sha256').update(thread).update(source).digest('hex');
    const cached = this.avatarCache.get(key);
    if (cached && Date.now() < cached.expiresAt) return cached.ref;
    const inFlight = this.avatarUploads.get(key);
    if (inFlight) return inFlight;
    if (this.avatarUploads.size >= 8) return undefined;

    const upload = (async () => {
      const image = await this.downloadAvatar(source);
      if (!image) return undefined;
      const version = createHash('sha256').update(image.bytes).digest('hex');
      const ref = await storage.uploadFile(
        `avatars/conversations/instagram/${thread}/${version}`, image.bytes, image.contentType
      );
      this.avatarCache.delete(key);
      this.avatarCache.set(key, { ref, expiresAt: Date.now() + 60 * 60_000 });
      if (this.avatarCache.size > 512) this.avatarCache.delete(this.avatarCache.keys().next().value!);
      return ref;
    })();
    this.avatarUploads.set(key, upload);
    try {
      return await upload;
    } finally {
      this.avatarUploads.delete(key);
    }
  }
}

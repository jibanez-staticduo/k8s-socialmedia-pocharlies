import { WHATSAPP_CONVERSATION_SQL } from './conversation-scope.mjs';
import { getDatabaseSchema, validDatabaseId } from './database-schema.mjs';
import {
  DELETED_AT_SQL, MESSAGE_LIST_SQL, MESSAGE_REPLY_JOIN_SQL,
  MESSAGE_REPLY_SELECT_SQL, MESSAGE_RETAINED_SQL, MESSAGE_VISIBLE_SQL,
} from './chat-names.mjs';
import { fail, required } from './security.mjs';

export function createConversationReader(query) {
  async function conversationFor(account, id) {
    const rows = await query(
      `SELECT id, name, wa_chat_id, COALESCE(is_group, false) AS is_group,
              COALESCE(archived, false) AS archived, COALESCE(unread_count, 0) AS unread,
              avatar_url
         FROM conversations c
        WHERE account=$1 AND c.id=$2 AND ${WHATSAPP_CONVERSATION_SQL}`,
      [account.accountId, id]
    );
    if (!rows.length) throw fail(404, 'Conversation not found');
    if (!rows[0].is_group && /\d+@(c\.us|s\.whatsapp\.net)$/.test(id)) {
      const linked = await query(
        `SELECT lid.id FROM conversations lid
          WHERE lid.account=$1 AND COALESCE(lid.is_group, false)=false AND lid.id ~ '@lid$'
            AND regexp_replace(lid.wa_chat_id, '@c\\.us$', '@s.whatsapp.net') =
                regexp_replace($2::text, '@c\\.us$', '@s.whatsapp.net')`,
        [account.accountId, id]
      );
      if (linked.length === 1) return conversationFor(account, linked[0].id);
    }
    return rows[0];
  }
  async function conversationReadIds(account, conversation) {
    if (conversation.is_group || !/@lid$/.test(conversation.id) || !conversation.wa_chat_id) return [conversation.id];
    const rows = await query(
      `SELECT pn.id FROM conversations pn
         WHERE pn.account=$1 AND COALESCE(pn.is_group, false)=false
           AND pn.id ~ '[0-9]+@(c\\.us|s\\.whatsapp\\.net)$'
           AND regexp_replace(pn.id, '@c\\.us$', '@s.whatsapp.net') =
               regexp_replace($2::text, '@c\\.us$', '@s.whatsapp.net')
           AND (SELECT COUNT(*) FROM conversations lid
                 WHERE lid.account=$1 AND COALESCE(lid.is_group, false)=false
                   AND lid.id ~ '@lid$'
                   AND regexp_replace(lid.wa_chat_id, '@c\\.us$', '@s.whatsapp.net') =
                       regexp_replace($2::text, '@c\\.us$', '@s.whatsapp.net')) = 1`,
      [account.accountId, conversation.wa_chat_id]
    );
    return [conversation.id, ...rows.map(row => row.id)];
  }
  return { conversationFor, conversationReadIds };
}

export function encodeMessageCursor(row) {
  const timestamp = row?.cursor_timestamp || (row?.timestamp instanceof Date ? row.timestamp.toISOString() : String(row?.timestamp || ''));
  if (!timestamp || !row?.id) return null;
  return Buffer.from(JSON.stringify({ timestamp, id: String(row.id) })).toString('base64url');
}

function decodeMessageCursor(value) {
  const raw = typeof value === 'string' && value.length <= 512 ? value.trim() : '';
  if (!raw) return null;
  try {
    const decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (decoded && typeof decoded === 'object' && typeof decoded.timestamp === 'string' && typeof decoded.id === 'string') return decoded;
  } catch { /* Legacy cursors are handled below. */ }
  if (Number.isFinite(Date.parse(raw))) return { timestamp: new Date(raw).toISOString(), id: null };
  return { timestamp: null, id: raw };
}

export async function readHistoryRows({ query, account, readIds, before, size }) {
  if (before) {
      const { messageIdType } = await getDatabaseSchema(query);
      const cursor = decodeMessageCursor(before);
      if (!cursor) throw fail(400, 'Invalid before');
      let cursorClause;
      let cursorArgs;
      if (cursor.timestamp && cursor.id) {
        if (!Number.isFinite(Date.parse(cursor.timestamp)) || !validDatabaseId(cursor.id, messageIdType)) throw fail(400, 'Invalid before');
        cursorClause = `(m.wa_timestamp, m.id) < ($3::timestamptz, $4::${messageIdType})`;
        cursorArgs = [account.accountId, readIds, cursor.timestamp, cursor.id];
      } else if (cursor.timestamp) {
        cursorClause = '(m.wa_timestamp < $3::timestamptz)';
        cursorArgs = [account.accountId, readIds, cursor.timestamp];
      } else {
        cursorClause = `(m.wa_timestamp, m.id) < (
          SELECT target.wa_timestamp, target.id FROM messages target
           WHERE target.account=$1 AND target.conversation_id=ANY($2::text[]) AND target.platform='whatsapp'
             AND ${MESSAGE_VISIBLE_SQL.replaceAll('m.', 'target.')}
             AND (${validDatabaseId(cursor.id, messageIdType) ? `target.id=$3::${messageIdType} OR target.wa_message_id=$4` : 'target.wa_message_id=$3'}) LIMIT 1
        )`;
        cursorArgs = [account.accountId, readIds, cursor.id, ...(validDatabaseId(cursor.id, messageIdType) ? [cursor.id] : [])];
      }
      const limitParam = `$${cursorArgs.length + 1}`;
      return query(
        `SELECT m.id, m.wa_message_id AS "waMessageId", m.content AS text, m.direction = 'OUTBOUND' AS "fromMe",
                m.wa_timestamp AS timestamp, m.wa_timestamp::text AS cursor_timestamp, m.message_type AS type, m.metadata,
                m.reply_to_message_id AS "replyToMessageId", COALESCE(m.is_edited, false) AS "isEdited",
                COALESCE(m.is_deleted, false) AS "isDeleted", ${DELETED_AT_SQL} AS "deletedAt", m.status AS "deliveryStatus",
                ${MESSAGE_REPLY_SELECT_SQL},
                CASE WHEN m.direction = 'OUTBOUND' THEN NULL ELSE COALESCE(p.name, p.push_name, p.id) END AS "senderName"
           FROM messages m
           LEFT JOIN participants p ON p.id=m.sender_wa_id AND p.account=m.account
           ${MESSAGE_REPLY_JOIN_SQL}
          WHERE m.account=$1 AND m.conversation_id=ANY($2::text[]) AND m.platform='whatsapp' AND ${MESSAGE_RETAINED_SQL}
            AND ${MESSAGE_VISIBLE_SQL}
            AND ${cursorClause}
          ORDER BY m.wa_timestamp DESC, m.id DESC LIMIT ${limitParam}`,
        [...cursorArgs, size]
      );
  }
  const rows = await query(MESSAGE_LIST_SQL, [account.accountId, readIds]);
  return rows.slice(0, size);
}

export async function readChatHistory({ query, accountId, target, before, limit }) {
  const account = { accountId };
  const { conversationFor, conversationReadIds } = createConversationReader(query);
  const conversation = await conversationFor(account, required(target, 'chat', 1024));
  const readIds = await conversationReadIds(account, conversation);
  const rows = await readHistoryRows({ query, account, readIds, before, size: limit });
  const nextCursor = rows.length === limit ? encodeMessageCursor(rows.at(-1)) : null;
  const messages = rows.reverse().map(row => ({
    id: String(row.id),
    waMessageId: row.waMessageId,
    text: row.text || '',
    type: row.type,
    timestamp: row.timestamp,
    fromMe: row.fromMe,
    isEdited: row.isEdited === true,
    isDeleted: row.isDeleted === true,
  }));
  return { target: conversation.id, messages, nextCursor };
}

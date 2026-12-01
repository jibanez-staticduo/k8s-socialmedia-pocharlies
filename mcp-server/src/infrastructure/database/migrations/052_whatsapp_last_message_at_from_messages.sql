-- Repair timestamps inflated by WhatsApp ingest. Leave chats without a
-- timestamped message alone. The shared conversations table has no platform.
WITH whatsapp_chats AS MATERIALIZED (
    SELECT c.id, c.account, c.account_id, c.merged_into, c.last_message_at, c.is_group,
           CASE WHEN NOT COALESCE(c.is_group, false) AND c.id LIKE '%@lid'
                THEN regexp_replace(c.wa_chat_id, '@c\.us$', '@s.whatsapp.net')
           END AS phone
    FROM conversations c
    LEFT JOIN social_accounts a ON a.id = c.account_id
    WHERE (c.account_id IS NULL OR (a.channel = 'whatsapp' AND a.legacy_namespace = c.account))
      AND c.id !~ '(^|:)(tg_|ig_)'
),
unique_lids AS (
    -- Match the NAS reader's unambiguous PN/LID pairing within an account.
    SELECT account, phone, min(id) AS id
    FROM whatsapp_chats
    WHERE merged_into IS NULL AND phone IS NOT NULL
    GROUP BY account, phone
    HAVING count(*) = 1
),
latest AS (
    SELECT target.id, target.account, target.account_id,
           target.last_message_at AS previous_ts, max(m.wa_timestamp) AS message_ts
    FROM whatsapp_chats source
    LEFT JOIN unique_lids lid
      ON lid.account = source.account
     AND NOT COALESCE(source.is_group, false)
     AND source.id ~ '(^|:)[0-9]+@(c\.us|s\.whatsapp\.net)$'
     AND lid.phone = regexp_replace(source.id, '@c\.us$', '@s.whatsapp.net')
    -- Read legacy messages still filed under merged rows, but write only
    -- to live rows so the tombstone activity trigger cannot replay stale time.
    JOIN whatsapp_chats target
      ON target.id IN (source.id, COALESCE(source.merged_into, lid.id))
     AND target.merged_into IS NULL
     AND target.account = source.account
     AND (target.account_id = source.account_id
          OR target.account_id IS NULL OR source.account_id IS NULL)
    JOIN LATERAL (
        SELECT message.wa_timestamp
        FROM messages message
        LEFT JOIN social_accounts a ON a.id = message.account_id
        WHERE message.conversation_id = source.id
          AND message.account = source.account
          AND message.platform = 'whatsapp'
          AND (message.account_id IS NULL OR (
               a.channel = 'whatsapp' AND a.legacy_namespace = message.account
               AND (source.account_id IS NULL OR message.account_id = source.account_id)
               AND (target.account_id IS NULL OR message.account_id = target.account_id)))
          AND message.wa_timestamp > '1970-01-01 00:00:00+00'
          AND message.wa_timestamp < 'infinity'
          AND message.message_type <> 'REACTION'
        ORDER BY message.wa_timestamp DESC
        LIMIT 1
    ) m ON true
    GROUP BY target.id, target.account, target.account_id, target.last_message_at
)
UPDATE conversations c
SET last_message_at = latest.message_ts
FROM latest
WHERE c.id = latest.id
  AND c.account = latest.account
  AND c.account_id IS NOT DISTINCT FROM latest.account_id
  AND c.merged_into IS NULL
  -- Keep a timestamp changed by ingestion since the repair took its snapshot.
  AND c.last_message_at IS NOT DISTINCT FROM latest.previous_ts
  AND c.last_message_at IS DISTINCT FROM latest.message_ts;

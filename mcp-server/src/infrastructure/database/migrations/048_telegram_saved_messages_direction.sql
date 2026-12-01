-- DGX-1938: Telegram previously delivered non-forwarded Saved Messages as INBOUND.
-- Infer each account's sender from existing outbound messages to other private
-- peers. Skip accounts with no evidence or more than one such sender.
WITH telegram_accounts AS (
    SELECT id, legacy_namespace AS account,
           CASE WHEN legacy_namespace = 'personal' THEN 'tg_'
                ELSE legacy_namespace || ':tg_' END AS prefix
    FROM social_accounts
    WHERE channel = 'telegram'
), verified_self AS (
    SELECT a.id, a.account, min(m.sender_wa_id) AS self_chat_id
    FROM telegram_accounts a
    JOIN messages m ON m.account = a.account AND (m.account_id IS NULL OR m.account_id = a.id)
    WHERE m.platform = 'telegram'
      AND m.direction = 'OUTBOUND'
      AND m.is_forwarded IS FALSE
      AND m.metadata->>'chat_type' = 'private'
      AND m.metadata->>'telegram_chat_id' ~ '^[1-9][0-9]*$'
      AND m.conversation_id = a.prefix || (m.metadata->>'telegram_chat_id')
      AND left(m.sender_wa_id, length(a.prefix)) = a.prefix
      AND substring(m.sender_wa_id FROM length(a.prefix) + 1) ~ '^[1-9][0-9]*$'
      AND m.sender_wa_id <> m.conversation_id
    GROUP BY a.id, a.account
    HAVING count(DISTINCT m.sender_wa_id) = 1
)
UPDATE messages m
SET direction = 'OUTBOUND'
FROM verified_self s
JOIN conversations c ON c.id = s.self_chat_id AND c.account = s.account
    AND (c.account_id IS NULL OR c.account_id = s.id) AND c.is_group IS FALSE
    AND c.merged_into IS NULL
WHERE m.conversation_id = c.id
  AND m.platform = 'telegram'
  AND m.account = s.account AND (m.account_id IS NULL OR m.account_id = s.id)
  AND m.sender_wa_id = s.self_chat_id
  AND m.direction = 'INBOUND'
  AND m.is_forwarded IS FALSE;

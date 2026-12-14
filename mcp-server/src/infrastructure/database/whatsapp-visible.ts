// Match the exclusions in apps/whatsapp/lib/chat-names.mjs.
export const VISIBLE_WHATSAPP_MESSAGES_SQL = `
  (m.metadata->>'deleted_for_me') IS DISTINCT FROM 'true'
  AND m.message_type NOT IN (
    'SENDERKEYDISTRIBUTIONMESSAGE', 'MESSAGECONTEXTINFO', 'POLL_VOTE', 'POLL_RESULT',
    'POLLUPDATEMESSAGE', 'ENCEVENTRESPONSEMESSAGE', 'ENCREACTIONMESSAGE', 'REACTION',
    'MESSAGEHISTORYNOTICE', 'MESSAGEHISTORYBUNDLE', 'KEEPINCHATMESSAGE',
    'ALBUMMESSAGE', 'PROTOCOLMESSAGE'
  )
  AND m.conversation_id !~ '@newsletter$'
  AND m.conversation_id !~ '(^|:)status@broadcast$'
`;

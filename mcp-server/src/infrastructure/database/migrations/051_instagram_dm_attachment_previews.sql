-- migrate:always-run
-- The legacy connector used [type] only when webhook text was absent, but the
-- ingestion retained the rendered text and Instagram origin, not raw attachments.
-- Match only known, whole placeholders on unedited Instagram webhook DM rows
-- with matching account and sender provenance. Keep identities and other fields.
UPDATE messages AS m
SET content = labels.preview
FROM (VALUES
  ('[attachment]', '📎 Adjunto'),
  ('[image]', '📷 Foto'),
  ('[audio]', '🎵 Audio'),
  ('[video]', '🎬 Vídeo'),
  ('[file]', '📎 Archivo'),
  ('[share]', '↗️ Contenido compartido'),
  ('[story]', '📖 Historia'),
  ('[story_mention]', '📖 Mención en una historia'),
  ('[reel]', '🎬 Reel'),
  ('[ig_reel]', '🎬 Reel'),
  ('[post]', '📄 Post'),
  ('[product_item]', '🛍️ Producto'),
  ('[coupon]', '🎟️ Cupón'),
  ('[template]', '💬 Plantilla'),
  ('[fallback]', '📩 Mensaje con enlace'),
  ('[unsupported]', '📩 Mensaje no compatible'),
  ('[unsupported_type]', '📩 Mensaje no compatible')
) AS labels(placeholder, preview)
WHERE m.platform = 'instagram'
  AND m.message_type = 'TEXT'
  AND m.content = labels.placeholder
  AND m.is_edited IS NOT TRUE
  AND m.is_deleted IS NOT TRUE
  AND m.deleted_at IS NULL
  AND m.wa_timestamp < transaction_timestamp()
  AND m.metadata->>'instagram_event_type' = 'dm'
  AND nullif(m.metadata->>'instagram_account', '') IS NOT NULL
  AND nullif(m.metadata->>'instagram_sender_id', '') IS NOT NULL
  AND m.account_id = 'instagram:' || (m.metadata->>'instagram_account')
  AND starts_with(m.conversation_id, 'ig_' || (m.metadata->>'instagram_account') || '_thread_')
  AND m.sender_wa_id = 'ig_' || (m.metadata->>'instagram_account') || '_' ||
                       (m.metadata->>'instagram_sender_id')
  AND NOT (m.metadata ? 'instagram_attachment_preview');

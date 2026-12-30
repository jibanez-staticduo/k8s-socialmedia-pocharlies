CREATE TEMP TABLE conversations (
  id text, account text, name text, wa_chat_id text, is_group boolean DEFAULT false,
  archived boolean DEFAULT false, unread_count integer DEFAULT 0, avatar_url text,
  last_message_at timestamp DEFAULT '2026-01-01', PRIMARY KEY (account, id)
);
CREATE TEMP TABLE whatsapp_contacts (
  account text, jid text, name text, updated_at timestamp DEFAULT '2026-01-01', PRIMARY KEY (account, jid)
);
CREATE TEMP TABLE participants (id text, account text, name text, push_name text, PRIMARY KEY (account, id));
CREATE TEMP TABLE messages (
  id bigint PRIMARY KEY, account text, conversation_id text, sender_wa_id text,
  wa_message_id text, reply_to_message_id text, is_edited boolean, is_deleted boolean, status text,
  direction text DEFAULT 'INBOUND', platform text DEFAULT 'whatsapp',
  message_type text DEFAULT 'TEXT', content text, metadata jsonb, wa_timestamp timestamp
);
CREATE INDEX ON messages (account, conversation_id, wa_timestamp DESC, id DESC);
CREATE TEMP TABLE attachments (
  id bigint, message_id bigint, mime_type text, file_name text, file_type text,
  file_size bigint, file_url text, storage_key text, caption text, duration_seconds integer
);
CREATE TEMP TABLE whatsapp_message_payloads (account text, wa_message_id text, message_payload jsonb);
CREATE TEMP TABLE whatsapp_chat_state (account text, chat_id text, pinned boolean, mute_until timestamptz);
INSERT INTO conversations (id, account, name, last_message_at, is_group)
  SELECT 'qa:room-' || i || '@g.us', 'alpha', 'Fixture room ' || i, '2026-02-01', true
  FROM generate_series(1, 120) AS i;
INSERT INTO conversations (id, account, name, wa_chat_id, is_group, archived) VALUES
  ('qa:101@lid', 'alpha', '101@lid', 'qa:12025550101@s.whatsapp.net', false, false),
  ('qa:12025550101@c.us', 'alpha', 'Old alias label', NULL, false, false),
  ('qa:102@lid', 'alpha', 'Old raw label', '102@lid', false, false),
  ('qa:103@lid', 'alpha', '+1∙∙∙∙∙∙∙∙03', 'qa:12025550103@s.whatsapp.net', false, false),
  ('qa:104@lid', 'alpha', '104@lid', '104@lid', false, true),
  ('qa:12025550105@c.us', 'alpha', '12025550105@c.us', NULL, false, false),
  ('qa:legacy-direct', 'alpha', 'legacy-direct', '12025550109@s.whatsapp.net', false, false),
  ('qa:106@lid', 'alpha', '106@lid', 'qa:12025550106@s.whatsapp.net', false, false),
  ('qa:107@lid', 'alpha', '107@lid', 'qa:12025550106@s.whatsapp.net', false, false),
  ('qa:12025550106@c.us', 'alpha', 'Ambiguous alias label', NULL, false, false),
  ('qa:108@g.us', 'alpha', '2026-12-21', '108@g.us', true, false),
  ('qa:101@lid', 'beta', '101@lid', 'qa:12025550101@s.whatsapp.net', false, false),
  ('qa:103@lid', 'beta', '103@lid', '103@lid', false, false);
INSERT INTO whatsapp_contacts (account, jid, name, updated_at) VALUES
  ('alpha', '101@lid', 'Superseded label', '2025-01-01'),
  ('alpha', '12025550101@c.us', '  Álbum Fíxture  ', '2026-01-01'),
  ('alpha', '102@lid', 'Literal 50%_ \ Marker', '2026-01-01'),
  ('alpha', '103@lid', '+1∙∙∙∙∙∙∙∙03', '2026-01-01'),
  ('alpha', '104@lid', U&'Archived re\0301sume\0301', '2026-01-01'),
  ('alpha', '108@g.us', 'Ignored group contact', '2026-01-01'),
  ('beta', '12025550101@c.us', 'Other account contact', '2026-01-01');
INSERT INTO participants VALUES
  ('qa:103@lid', 'alpha', '+1∙∙∙∙∙∙∙∙03', 'Participant label'),
  ('qa:103@lid', 'beta', 'Other account participant', NULL);
INSERT INTO messages (id, account, conversation_id, sender_wa_id, content, wa_timestamp) VALUES
  (1,'alpha','qa:103@lid','qa:103@lid','Fixture preview','2026-02-02'),
  (2,'alpha','qa:108@g.us','qa:103@lid','Group preview','2026-02-02'),
  (3,'beta','qa:103@lid','qa:103@lid','Foreign preview','2026-02-02');
UPDATE messages SET wa_message_id = 'qa-message-' || id;

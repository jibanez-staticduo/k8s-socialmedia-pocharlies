// Run with an empty disposable PostgreSQL database:
// WA_TIMESTAMPS_QA_DATABASE_URL=... pnpm exec tsx --test connectors/whatsapp-web/src/conversation-timestamps.postgres.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import pg from 'pg';
import migrator from '../../../mcp-server/src/infrastructure/database/migrate.ts';

const migration = readFileSync(
  new URL(
    '../../../mcp-server/src/infrastructure/database/migrations/052_whatsapp_last_message_at_from_messages.sql',
    import.meta.url
  ),
  'utf8'
);

test('WhatsApp conversation order on the fork PostgreSQL schema', async t => {
  const database = process.env.WA_TIMESTAMPS_QA_DATABASE_URL;
  assert.ok(database, 'Set WA_TIMESTAMPS_QA_DATABASE_URL to an empty disposable database');
  const db = new pg.Client({ connectionString: database });
  await db.connect();
  t.after(() => db.end());
  const { rows } = await db.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
  assert.deepEqual(rows, [], 'The PostgreSQL fixture requires an empty database');
  await migrator.runMigrations(db);

  await t.test(
    'the connector inserts unknown time as NULL and advances only on newer messages',
    async t => {
      process.env.DATABASE_URL = database;
      process.env.CONNECTOR_ACCOUNT = 'professional';
      const writer = await import('./db-writer.ts');
      t.after(() => writer.getPool().end());
      const id = '10000001@s.whatsapp.net';
      const data = { id, name: id, isGroup: false, participantCount: 2 };
      const current = async () =>
        (
          await db.query('SELECT name, last_message_at AS ts FROM conversations WHERE id = $1', [
            `professional:${id}`,
          ])
        ).rows[0];
      const latest = new Date('2026-10-12T12:10:00Z');
      const newer = new Date('2026-10-14T08:13:00Z');
      const old = new Date('2026-08-03T11:42:00Z');

      await writer.ensureConversation(data);
      assert.deepEqual(await current(), { name: id, ts: null });
      await writer.ensureConversation({ ...data, lastMessageAt: latest });
      await writer.ensureConversation({ ...data, lastMessageAt: old });
      assert.deepEqual(await current(), { name: id, ts: latest });
      await writer.ensureConversation({ ...data, name: 'Updated contact' });
      assert.deepEqual(await current(), { name: 'Updated contact', ts: latest });
      await writer.ensureConversation({ ...data, lastMessageAt: newer });
      assert.deepEqual(await current(), { name: 'Updated contact', ts: newer });
    }
  );

  await t.test(
    'the repair follows scoped aliases and preserves Telegram and Instagram',
    async () => {
      await db.query(`
      INSERT INTO conversations (id, account, wa_chat_id, last_message_at) VALUES
        ('10000002@lid', 'personal', '10000002@s.whatsapp.net', '2026-11-30'),
        ('10000002@c.us', 'personal', NULL, '2026-11-30'),
        ('professional:10000002@lid', 'professional', 'professional:10000002@s.whatsapp.net', '2026-11-30'),
        ('professional:10000002@s.whatsapp.net', 'professional', NULL, '2026-11-30'),
        ('10000003@lid', 'personal', '10000003@s.whatsapp.net', '2026-11-30'),
        ('10000004@lid', 'personal', '10000003@c.us', '2026-11-30'),
        ('10000003@c.us', 'personal', NULL, '2026-11-30'),
        ('merged-target', 'personal', NULL, '2026-11-30'),
        ('merged-alias', 'personal', NULL, '2026-11-30'),
        ('secondary:legacy', 'secondary', NULL, '2026-11-30'),
        ('10000005@g.us', 'personal', NULL, NULL),
        ('10000006@g.us', 'personal', NULL, '2026-11-30'),
        ('tg_123', 'personal', NULL, '2026-11-30'),
        ('ig_instagram_123', 'personal', NULL, '2026-11-30'),
        ('opaque-instagram', 'personal', NULL, '2026-11-30');

      UPDATE conversations SET account_id = 'instagram:barbelpapis' WHERE id = 'opaque-instagram';
      UPDATE conversations SET account_id = NULL WHERE id IN ('tg_123', 'ig_instagram_123');
      INSERT INTO messages
        (wa_message_id, conversation_id, account, platform, wa_timestamp, direction, sender_wa_id, message_type)
      SELECT key, chat, account, platform, ts::timestamp, 'INBOUND', 'synthetic', 'TEXT'
      FROM (VALUES
        ('wa1', '10000002@lid', 'personal', 'whatsapp', '2026-09-10'),
        ('wa2', '10000002@c.us', 'personal', 'whatsapp', '2026-09-12'),
        ('wa3', '10000002@lid', 'professional', 'whatsapp', '2026-09-24'),
        ('wa4', 'professional:10000002@lid', 'professional', 'whatsapp', '2026-09-20'),
        ('wa5', 'professional:10000002@s.whatsapp.net', 'professional', 'whatsapp', '2026-09-22'),
        ('wa6', '10000003@c.us', 'personal', 'whatsapp', '2026-09-08'),
        ('wa7', 'merged-alias', 'personal', 'whatsapp', '2026-09-11'),
        ('wa8', 'merged-target', 'personal', 'whatsapp', '2026-09-02'),
        ('wa9', 'secondary:legacy', 'secondary', 'whatsapp', '2026-09-16'),
        ('wa10', '10000005@g.us', 'personal', 'whatsapp', '2026-09-17'),
        ('wa11', '10000006@g.us', 'personal', 'whatsapp', '1970-01-01'),
        ('wa12', 'opaque-instagram', 'personal', 'whatsapp', '2026-09-18'),
        ('wa13', '10000002@lid', 'personal', 'whatsapp', '2026-09-26'),
        ('tg1', 'tg_123', 'personal', 'telegram', '2026-09-21'),
        ('tg2', '10000002@lid', 'personal', 'telegram', '2026-09-23'),
        ('ig1', 'ig_instagram_123', 'personal', 'instagram', '2026-09-21'),
        ('ig2', '10000002@lid', 'personal', 'instagram', '2026-09-25')
      ) AS fixture(key, chat, account, platform, ts);
      UPDATE messages SET account_id = 'whatsapp:professional' WHERE wa_message_id = 'wa13';
      UPDATE conversations SET merged_into = 'merged-target' WHERE id = 'merged-alias';
    `);

      assert.equal((await db.query(migration)).rowCount, 8);
      const chats = (
        await db.query('SELECT id, last_message_at::date::text AS day FROM conversations')
      ).rows;
      assert.deepEqual(Object.fromEntries(chats.map(({ id, day }) => [id, day])), {
        '10000002@lid': '2026-09-12',
        '10000002@c.us': '2026-09-12',
        'professional:10000002@lid': '2026-09-22',
        'professional:10000002@s.whatsapp.net': '2026-09-22',
        '10000003@lid': '2026-11-30',
        '10000004@lid': '2026-11-30',
        '10000003@c.us': '2026-09-08',
        'merged-target': '2026-09-11',
        'merged-alias': '2026-11-30',
        'secondary:legacy': '2026-09-16',
        '10000005@g.us': '2026-09-17',
        '10000006@g.us': '2026-11-30',
        tg_123: '2026-11-30',
        ig_instagram_123: '2026-11-30',
        'opaque-instagram': '2026-11-30',
        'professional:10000001@s.whatsapp.net': '2026-10-14',
      });
      assert.equal((await db.query(migration)).rowCount, 0, 'rerunning the repair changes no rows');
    }
  );
});

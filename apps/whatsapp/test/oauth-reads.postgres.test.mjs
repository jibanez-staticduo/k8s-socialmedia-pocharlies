import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { utcDatabaseTypes } from '../lib/database-time.mjs';
import { createApp } from '../server.mjs';
import { readChatHistory } from '../lib/chat-history.mjs';
import { readChatDirectory } from '../lib/chat-directory.mjs';
import { readableChatName } from '../lib/chat-names.mjs';
import { connectDisposableDatabase } from './postgres-fixture.mjs';

const databaseUrl = process.env.WHATSAPP_TEST_DATABASE_URL;
test('OAuth projections match web chat and history visibility, ordering and cursors', { skip: !databaseUrl }, async t => {
  const db = await connectDisposableDatabase(databaseUrl);
  const dir = await mkdtemp(join(tmpdir(), 'oauth-wa-reads-'));
  t.after(() => db.end());
  t.after(() => rm(dir, { recursive: true, force: true }));
  await db.query(await readFile(new URL('./fixtures/sidebar-conversation-search.sql', import.meta.url), 'utf8'));
  await db.query(`
    INSERT INTO messages (id,account,conversation_id,wa_message_id,content,wa_timestamp,metadata,message_type) VALUES
      (10,'alpha','qa:12025550101@c.us','pn-10','PN visible','2026-03-01 10:00:00.123456','{}','TEXT'),
      (11,'alpha','qa:101@lid','lid-11','LID visible','2026-03-01 10:00:00.123456','{}','TEXT'),
      (12,'alpha','qa:101@lid','lid-old','Older','2026-02-01','{}','TEXT'),
      (13,'alpha','qa:101@lid','locally-hidden','Do not expose','2026-04-01','{"deleted_for_me":true}','TEXT'),
      (14,'alpha','qa:101@lid','protocol-only','Do not expose','2026-05-01','{}','PROTOCOLMESSAGE'),
      (15,'beta','qa:101@lid','other-account','Do not expose','2026-06-01','{}','TEXT'),
      (16,'alpha','qa:101@lid','other-platform','Do not expose','2026-06-01','{}','TEXT');
    UPDATE messages SET platform='telegram' WHERE id=16;
  `);
  const types = utcDatabaseTypes(pg.types);
  const adapter = { query: (text, values) => db.query({ text, values, types }) };
  const query = async (text, values) => (await adapter.query(text, values)).rows;
  const app = await createApp({
    db: adapter, registry: [{ channel: 'whatsapp', accountId: 'alpha', connectorUrl: 'http://fixture.invalid' }],
    env: { DATA_DIR: dir, APP_REALTIME_ENABLED: 'false', UI_AUTH_USERNAME: 'fixture', UI_AUTH_PASSWORD: 'fixture', APP_PUBLIC_URL: 'https://fixture.invalid' },
    fetchImpl: async () => { throw Error('No external call expected'); },
  });
  t.after(() => app.close());
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const get = async (path, params) => {
    const response = await fetch(`http://127.0.0.1:${app.server.address().port}${path}?` + new URLSearchParams({ account: 'alpha', ...params }), {
      headers: { authorization: 'Basic ' + Buffer.from('fixture:fixture').toString('base64') },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const chatFields = rows => rows.map(row => [row.id, row.name, row.timestamp, row.archived]);
  for (const options of [{ limit: 1 }, { q: 'aLBUM fixture', limit: 10 }, { archived: true, limit: 10 }]) {
    const projected = await readChatDirectory({ query, account: 'alpha', ...options });
    const web = await get('/api/chats', options);
    const normalized = projected.chats.map(row => ({ ...row, name: readableChatName(row), timestamp: row.timestamp?.toISOString() ?? null }));
    assert.deepEqual(chatFields(normalized), chatFields(web.chats));
    assert.equal(projected.nextCursor, web.nextCursor);
  }
  const first = await readChatDirectory({ query, account: 'alpha', limit: 1 });
  assert.equal(first.chats[0].id, 'qa:101@lid');
  assert.equal(first.chats[0].timestamp.toISOString(), '2026-03-01T10:00:00.123Z');
  const second = await readChatDirectory({ query, account: 'alpha', limit: 1, cursor: first.nextCursor });
  assert.equal(second.chats[0].id, (await get('/api/chats', { limit: 1, cursor: first.nextCursor })).chats[0].id);
  await assert.rejects(readChatDirectory({ query, account: 'beta', cursor: first.nextCursor }), { status: 400 });

  const messageFields = rows => rows.map(row => [row.id, row.text, new Date(row.timestamp).toISOString()]);
  const pn = 'qa:12025550101@c.us';
  const page = await readChatHistory({ query, accountId: 'alpha', target: pn, limit: 1 });
  const webPage = await get('/api/messages', { chat: pn, limit: 1 });
  assert.equal(page.target, 'qa:101@lid');
  assert.equal(page.nextCursor, webPage.nextCursor);
  assert.match(JSON.parse(Buffer.from(page.nextCursor, 'base64url')).timestamp, /\.123456/);
  assert.deepEqual(messageFields(page.messages), messageFields(webPage.messages));
  const older = await readChatHistory({ query, accountId: 'alpha', target: page.target, before: page.nextCursor, limit: 2 });
  const webOlder = await get('/api/messages', { chat: page.target, before: webPage.nextCursor, limit: 2 });
  assert.deepEqual(messageFields(older.messages), messageFields(webOlder.messages));
  assert.deepEqual(older.messages.map(message => message.id), ['12', '10']);
  assert(older.messages.every(message => !Object.hasOwn(message, 'attachments') && !Object.hasOwn(message, 'metadata')));
});

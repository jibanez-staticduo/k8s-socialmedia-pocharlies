import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { readChatDirectory } from '../lib/chat-directory.mjs';
import { connectDisposableDatabase } from './postgres-fixture.mjs';

const databaseUrl = process.env.WHATSAPP_TEST_DATABASE_URL;

test('sidebar search matches the displayed title across all scoped chats before pagination', { skip: !databaseUrl }, async t => {
  const db = await connectDisposableDatabase(databaseUrl);
  t.after(() => db.end());
  await db.query(await readFile(new URL('./fixtures/sidebar-conversation-search.sql', import.meta.url), 'utf8'));
  const query = async (sql, args) => (await db.query(sql, args)).rows;
  const read = options => readChatDirectory({ query, account: 'alpha', ...options });
  const ids = result => result.chats.map(chat => chat.id);
  const findIds = async (q, options) => ids(await read({ q, ...options }));

  const first = await read({ limit: 100 });
  assert.equal(first.chats.length, 100);
  assert(!ids(first).includes('qa:101@lid'));
  const nameSearch = await read({ q: '  ALBUM FIXTURE  ', limit: 1 });
  assert.deepEqual(ids(nameSearch), ['qa:101@lid']);
  assert.equal(nameSearch.chats[0].name, '\u00c1lbum F\u00edxture');
  assert.equal(nameSearch.nextCursor, null);
  assert.deepEqual(await findIds('A\u0301lbum'), ['qa:101@lid']);
  assert.deepEqual(await findIds('archived resume'), []);
  assert.deepEqual(await findIds('archived resume', { archived: true }), ['qa:104@lid']);
  assert.deepEqual(await findIds('fixture room', { limit: 2 }), first.chats.filter(chat => chat.name.startsWith('Fixture room')).slice(0, 2).map(chat => chat.id));
  assert.deepEqual(await findIds('participant label'), ['qa:103@lid']);
  assert.equal((await read({q:'12025550103'})).chats[0].name, 'Participant label');
  assert.equal((await read({q:'2026-12-21'})).chats[0].name, '2026-12-21');
  assert.deepEqual(await findIds('ignored group contact'), []);
  assert.deepEqual(await findIds('superseded label'), []);
  assert.deepEqual(await findIds('old alias label'), ['qa:101@lid']);
  assert.deepEqual(await findIds('old raw label'), ['qa:102@lid']);
  assert.deepEqual(await findIds('50%_ \\ marker'), ['qa:102@lid']);
  assert.deepEqual(await findIds('%_'), ['qa:102@lid']);
  assert.deepEqual(await findIds('qa:101@lid'), ['qa:101@lid']);
  assert.deepEqual(await findIds('12025550101@s.whatsapp.net'), ['qa:101@lid']);
  assert.deepEqual(await findIds('+12025550105'), ['qa:12025550105@c.us']);
  assert.deepEqual(await findIds('+12025550109'), ['qa:legacy-direct']);
  assert.deepEqual(await findIds('ambiguous alias label'), ['qa:12025550106@c.us']);
  assert.deepEqual(await findIds('12025550106'), ['qa:12025550106@c.us', 'qa:107@lid', 'qa:106@lid']);
  assert.deepEqual(await findIds('other account'), []);
  assert.deepEqual(await findIds('album fixture', { account: 'beta' }), []);
  assert.deepEqual(await findIds('other account contact', { account: 'beta' }), ['qa:101@lid']);
  assert.deepEqual(await read({ q: 'fictional missing chat' }), { chats: [], nextCursor: null });
});

/**
 * SC-1258 — P0 para C10: tolerar cero cuentas de env con el store ON.
 *
 * Criterio C1:
 *  - flag ON + env de cuentas vacío → loadAccounts NO aborta (0 cuentas
 *    legacy, log claro), el conector arranca, /health responde 200 y la ruta
 *    por actor servida por el store funciona con filas fake del store.
 *  - flag OFF + env vacío → se conserva el `exit(1)` histórico. El spy de
 *    `onFatal` es exactamente el camino que en producción ejecuta
 *    `logger.error + process.exit(1)` (ver main.ts `die` por defecto).
 *
 * Criterio C2 (no regresión): con cuentas presentes el resultado es idéntico
 * con el flag ON o OFF — mismas claves, mismos tokens, sin abort.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { generateHMACSignature } from '@mcp-socialmedia/shared';
import type {
  CredentialChannel,
  CredentialStore,
  StoredCredential,
} from '@mcp-socialmedia/shared';
import { createInstagramApp, loadAccounts } from './main';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import type { WebhookEvent } from './webhook';

/** Env without a single account field — the exact state C10 leaves behind. */
const EMPTY_ACCOUNTS_ENV = {
  INSTAGRAM_ACCOUNTS: '',
  INSTAGRAM_ACCESS_TOKEN: '',
} as NodeJS.ProcessEnv;

for (const businessAccountId of ['biz-a', '']) {
  test(`legacy env webhook requires raw-byte signature (business ID ${businessAccountId ? 'configured' : 'discovered'})`, async () => {
    const originalFetch = globalThis.fetch;
    const events: unknown[] = [];
    let server: Server | undefined;
    const env = {
      INSTAGRAM_ACCESS_TOKEN: 'test-access-token',
      INSTAGRAM_BUSINESS_ACCOUNT_ID: businessAccountId,
      FACEBOOK_APP_SECRET: 'test-app-secret',
      WEBHOOK_VERIFY_TOKEN: 'test-verify-token',
    };
    try {
      globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
        if (String(url).includes('graph.instagram.com')) {
          return new Response(JSON.stringify({ id: 'biz-a' }), { status: 200 });
        }
        return originalFetch(url as never, init as never);
      }) as typeof fetch;
      const accounts = loadAccounts({ env });
      const app = await createInstagramApp({ env, accounts, credentialStore: null,
        publisher: { publish(account, event) { events.push({ account, event }); } } });
      const listening = await listen(app);
    server = listening.server;
      const body = '{ "object": "instagram", "entry": [{ "id": "biz-a", "messaging": [{ "sender": { "id": "sender-a" }, "recipient": { "id": "biz-a" }, "timestamp": 1700000000, "message": { "mid": "message-a", "text": "hello" } }] }] }';
      const sign = (raw: string) => 'sha256=' + createHmac('sha256', env.FACEBOOK_APP_SECRET).update(raw).digest('hex');
      const post = (signature?: string) => originalFetch(listening.base + '/webhook', {
        method: 'POST', headers: { 'content-type': 'application/json',
          ...(signature === undefined ? {} : { 'x-hub-signature-256': signature }) }, body,
      });
      assert.equal((await post()).status, 401);
      assert.equal((await post('sha256=' + '0'.repeat(64))).status, 401);
      assert.equal((await post(sign(JSON.stringify(JSON.parse(body))))).status, 401);
      assert.equal(events.length, 0, 'unsigned or altered requests never publish events');
      assert.equal((await post(sign(body))).status, 200);
      assert.equal(events.length, 1);
      assert.equal((events[0] as { account: string }).account, 'default');
      assert.equal((await originalFetch(listening.base + '/webhook?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=challenge')).status, 200);
      accounts.get('default')!.config.appSecret = '';
      await new Promise<void>(resolve => server!.close(() => resolve()));
      server = undefined;
      const missingSecretApp = await createInstagramApp({
        env: { ...env, FACEBOOK_APP_SECRET: '' },
        accounts,
        credentialStore: null,
        publisher: { publish() {} },
      });
      const missingSecret = await listen(missingSecretApp);
      server = missingSecret.server;
      const postMissingSecret = () =>
        originalFetch(missingSecret.base + '/webhook', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
          body,
        });
      assert.equal(
        (await postMissingSecret()).status,
        503,
        'missing app secret never permits unsigned delivery'
      );
      assert.equal(events.length, 1);
    } finally {
      globalThis.fetch = originalFetch;
      if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    }
  });
}

test('registry app isolates account listing and keeps OAuth routes before account authorization', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'ig-registry-app-')), 'accounts.json');
  writeFileSync(file, JSON.stringify([
    { channel: 'instagram', accountId: 'test-one', enabled: true, secretEnv: 'ONE' },
    { channel: 'instagram', accountId: 'second', enabled: true, secretEnv: 'TWO' },
  ]));
  const env = {
    SOCIAL_ACCOUNTS_FILE: file,
    INSTAGRAM_ACCOUNTS: 'test-one,second',
    ONE: 'one',
    TWO: 'two',
    CONNECTOR_SHARED_SECRET: CONNECTOR_KEY,
  };
  const accounts = loadAccounts({ env });
  assert.equal(accounts.size, 2);
  assert.equal(accounts.get('test-one')?.ready, false);
  const app = await createInstagramApp({ env, accounts, credentialStore: null, publisher: { publish() {} } });
  const { server, base } = await listen(app);
  const get = (path: string, token = '') =>
    fetch(base + path, {
      headers: connectorHeaders({ authorization: `Bearer ${token}` }),
    });
  try {
    assert.deepEqual(await (await get('/health')).json(), { status: 'alive' });
    assert.equal((await get('/api/v1/accounts')).status, 401);
    const list = await get('/api/v1/accounts', 'one');
    assert.equal(list.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await list.json(), { accounts: [{ name: 'test-one', status: 'setup-required' }] });
    assert.equal((await get('/api/v1/second/profile', 'one')).status, 401);
    assert.equal((await get('/api/v1/test-one/profile', 'one')).status, 503);
    const oauth = await fetch(base + '/api/v1/oauth/instagram/authorize-url', {
      headers: connectorHeaders({ 'x-user-sub': 'test-user' }),
    });
    assert.equal(oauth.status, 400);
    assert.equal((await oauth.json()).error.code, 'instagram_pairing_unavailable');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

class FakeStore implements CredentialStore {
  rows = new Map<string, StoredCredential>();
  reads = 0;

  seed(key: string, payload: Record<string, unknown>): void {
    this.rows.set(`${key}/instagram`, {
      sessionKey: key,
      channel: 'instagram',
      payload: payload as StoredCredential['payload'],
      updatedAt: new Date(),
    });
  }
  async get(sessionKey: string, channel: CredentialChannel): Promise<StoredCredential | null> {
    this.reads++;
    return this.rows.get(`${sessionKey}/${channel}`) ?? null;
  }
  async put(
    sessionKey: string,
    channel: CredentialChannel,
    payload: Record<string, unknown>
  ): Promise<void> {
    this.rows.set(`${sessionKey}/${channel}`, {
      sessionKey,
      channel,
      payload: payload as StoredCredential['payload'],
      updatedAt: new Date(),
    });
  }
  async delete(sessionKey: string, channel: CredentialChannel): Promise<void> {
    this.rows.delete(`${sessionKey}/${channel}`);
  }
}

async function listen(app: Awaited<ReturnType<typeof createInstagramApp>>): Promise<{
  server: Server;
  base: string;
}> {
  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  return { server, base: `http://127.0.0.1:${port}` };
}

/** SKIRM-112: /api/v1 needs the connector signature; a GET signs `{}`. */
const CONNECTOR_KEY = 'boot-test-connector-key';
function connectorHeaders(extra: Record<string, string>, body: unknown = {}): Record<string, string> {
  const ts = Math.floor(Date.now() / 1000);
  return {
    'x-connector-timestamp': String(ts),
    'x-connector-signature': generateHMACSignature(body, ts, CONNECTOR_KEY),
    ...extra,
  };
}

test('registry routes two accounts on one system token and keeps API and mobile DMs in the inbound thread', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ig-system-token-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'accounts.json');
  writeFileSync(file, JSON.stringify(['first', 'second'].map(name =>
    ({ channel: 'instagram', accountId: name, enabled: true, secretEnv: name })
  )));
  const env = {
    SOCIAL_ACCOUNTS_FILE: file,
    INSTAGRAM_ACCOUNTS: 'first,second',
    INSTAGRAM_FIRST_BUSINESS_ACCOUNT_ID: 'legacy-first',
    INSTAGRAM_SECOND_BUSINESS_ACCOUNT_ID: 'legacy-second',
    INSTAGRAM_FIRST_INSTAGRAM_USER_ID: '1001',
    INSTAGRAM_SECOND_INSTAGRAM_USER_ID: '1002',
    INSTAGRAM_FIRST_FB_ACCESS_TOKEN: 'shared-fake-system-token',
    INSTAGRAM_SECOND_FB_ACCESS_TOKEN: 'shared-fake-system-token',
    INSTAGRAM_FIRST_APP_SECRET: 'first-meta',
    INSTAGRAM_SECOND_APP_SECRET: 'second-meta',
    first: 'first-api',
    second: 'second-api',
    WEBHOOK_VERIFY_TOKEN: 'meta-verify',
    CONNECTOR_SHARED_SECRET: CONNECTOR_KEY,
  };
  const fetchLocal = globalThis.fetch;
  const graphCalls: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === '127.0.0.1') return fetchLocal(input, init);
    assert.equal(url.hostname, 'graph.facebook.com');
    assert.equal(url.searchParams.get('access_token'), 'shared-fake-system-token');
    const [, , id, route] = url.pathname.split('/');
    graphCalls.push(`${id}/${route}`);
    if (route === 'conversations') {
      const fields = url.searchParams.get('fields');
      assert.match(fields || '', /^id,participants\{id,username,profile_picture_url\}/);
      return Response.json({ data: [{
        id: `provider-${id}`, participants: { data: [
          { id, username: `own-${id}`, profile_picture_url: `https://cdninstagram.com/own-${id}.jpg` },
          { id: '4000', username: `customer-${id}`, profile_picture_url: `https://cdninstagram.com/peer-${id}.jpg` },
        ] },
      }] });
    }
    assert.equal(route, 'messages');
    assert.equal(init?.method, 'POST');
    return Response.json({ recipient_id: '4000', message_id: 'sent-id' });
  };
  t.after(() => { globalThis.fetch = fetchLocal; });
  const published: Array<{ account: string; event: WebhookEvent }> = [];
  const app = await createInstagramApp({
    env, accounts: loadAccounts({ env }), credentialStore: null,
    publisher: { publish(account, event) { published.push({ account, event }); } },
  });
  const { server, base } = await listen(app);
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));

  const webhook = (accountId: string, sender: string, recipient: string, mid: string,
    key: string, { echo = false, change = false, attachment = false } = {}) => {
    const dm = { sender: { id: sender }, recipient: { id: recipient }, timestamp: 1700000000000,
      message: { mid, ...(attachment ? { attachments: [{ type: 'ig_reel' }] } : { text: mid }),
        ...(echo ? { is_echo: true } : {}) } };
    const body = JSON.stringify({ object: 'instagram', entry: [{
      id: accountId, ...(change ? { changes: [{ field: 'messages', value: dm }] } : { messaging: [dm] }),
    }] });
    const signature = createHmac('sha256', key).update(body).digest('hex');
    return fetchLocal(base + '/webhook', { method: 'POST', body,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${signature}` } });
  };
  assert.equal((await webhook('legacy-first', '4000', '1001', 'in-first', 'first-meta', { attachment: true })).status, 200);
  assert.equal((await webhook('1002', '4000', '1002', 'in-second', 'second-meta', { change: true })).status, 200);
  const send = { recipient_id: '4000', message: 'reply via API' };
  const response = await fetchLocal(base + '/api/v1/second/messages/send', { method: 'POST',
    body: JSON.stringify(send),
    headers: connectorHeaders({ authorization: 'Bearer second-api', 'content-type': 'application/json' }, send) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { recipient_id: '4000', message_id: 'sent-id' });
  assert.equal((await webhook('1002', '1002', '4000', 'sent-id', 'second-meta', { echo: true })).status, 200);
  assert.equal((await webhook('1002', '1002', '4000', 'mobile-id', 'second-meta', { change: true, attachment: true })).status, 200);
  assert.equal((await webhook('1002', '1001', '4000', 'cross', 'second-meta', { echo: true })).status, 403);
  assert.equal((await webhook('1002', '1002', '4000', 'wrong-key', 'first-meta', { echo: true })).status, 401);
  assert.deepEqual(graphCalls, ['1001/conversations', '1002/conversations', '1002/messages']);
  const expected = [
    ['first', 'in-first', 'INBOUND', '4000-1001', 'customer-1001', 'provider-1001'],
    ['second', 'in-second', 'INBOUND', '4000-1002', 'customer-1002', 'provider-1002'],
    ['second', 'sent-id', 'OUTBOUND', '4000-1002', 'customer-1002', 'provider-1002'],
    ['second', 'sent-id', 'OUTBOUND', '4000-1002', 'customer-1002', 'provider-1002'],
    ['second', 'mobile-id', 'OUTBOUND', '4000-1002', 'customer-1002', 'provider-1002'],
  ];
  assert.deepEqual(published.map(({ account, event }) => [
    account, event.messageId, event.direction, event.conversationId, event.peerUsername,
    event.providerConversationId,
  ]), expected);
  assert.equal(published[4].event.senderUsername, undefined);
  assert.equal(published[4].event.timestamp, '2023-11-14T22:13:20.000Z');
  assert.deepEqual(published.map(({ event }) => event.peerAvatarUrl), [
    'https://cdninstagram.com/peer-1001.jpg',
    ...Array(4).fill('https://cdninstagram.com/peer-1002.jpg'),
  ]);
  assert.ok(published.every(({ event }) => Number.isFinite(Date.parse(event.peerAvatarObservedAt ?? ''))));
  assert.equal(published[1].event.peerAvatarObservedAt, published[4].event.peerAvatarObservedAt);
  for (const index of [0, 4]) {
    assert.equal(published[index].event.text, '🎬 Reel');
    assert.equal(published[index].event.attachmentPreview, true);
  }
  assert.equal(published[1].event.attachmentPreview, false);
  const indexPath = base + '/api/v1/second/conversations?index=true';
  assert.equal((await fetchLocal(indexPath, {
    headers: connectorHeaders({ authorization: 'Bearer first-api' }),
  })).status, 401);
  const indexResponse = await fetchLocal(indexPath, {
    headers: connectorHeaders({ authorization: 'Bearer second-api' }),
  });
  assert.equal(indexResponse.status, 200);
  const index = await indexResponse.json();
  assert.equal(index.ownId, '1002');
  assert.deepEqual(index.ownAliases.sort(), ['1002', 'legacy-second']);
  assert.equal(index.data[0].participants.data[1].profile_picture_url,
    'https://cdninstagram.com/peer-1002.jpg');
});

test('flag ON + env de cuentas vacío → arranca con 0 legacy y log claro (C1)', () => {
  const infos: string[] = [];
  let fatalCalls = 0;
  const accounts = loadAccounts({
    env: EMPTY_ACCOUNTS_ENV,
    storeEnabled: true,
    onFatal: () => {
      fatalCalls++;
    },
    info: msg => infos.push(msg),
  });
  assert.equal(fatalCalls, 0, 'con el store ON cero cuentas NO es fatal');
  assert.equal(accounts.size, 0);
  assert.ok(
    infos.some(m => m.includes('0 legacy account(s), credential-store ENABLED')),
    `log claro ausente: ${JSON.stringify(infos)}`
  );
});

test('flag OFF + env vacío → se conserva el abort histórico (C1)', () => {
  // Sin onFatal inyectado, loadAccounts ejecuta el default: logger.error +
  // process.exit(1). El spy prueba que ESE camino se toma (es el mismo que
  // aborta el proceso en producción).
  const fatal: string[] = [];
  const accounts = loadAccounts({
    env: EMPTY_ACCOUNTS_ENV,
    storeEnabled: false,
    onFatal: msg => fatal.push(msg),
  });
  assert.equal(fatal.length, 1);
  assert.match(fatal[0], /No accounts configured\. Set INSTAGRAM_ACCOUNTS or INSTAGRAM_ACCESS_TOKEN\./);
  assert.equal(accounts.size, 0);

  // INSTAGRAM_ACCOUNTS malformado (enumera cuentas sin token) cae bajo la
  // misma regla: fatal con flag OFF, válido con flag ON.
  const malformed = { INSTAGRAM_ACCOUNTS: 'skirmshop,barbelpapis' } as NodeJS.ProcessEnv;
  const fatalOff: string[] = [];
  loadAccounts({ env: malformed, storeEnabled: false, onFatal: msg => fatalOff.push(msg) });
  assert.equal(fatalOff.length, 1);
  assert.match(fatalOff[0], /No valid accounts configured\./);
  const infos: string[] = [];
  const on = loadAccounts({ env: malformed, storeEnabled: true, onFatal: () => {}, info: m => infos.push(m) });
  assert.deepEqual([...on.keys()], ['skirmshop', 'barbelpapis']);
  assert.equal(on.get('skirmshop')?.ready, false);
  assert.ok(infos.some(m => m.includes('credential-store ENABLED')));
});

test('store-only accounts route signed webhooks to the configured account', async () => {
  const env = {
    INSTAGRAM_ACCOUNTS: 'one,two',
    INSTAGRAM_ONE_BUSINESS_ACCOUNT_ID: 'biz-one',
    INSTAGRAM_TWO_BUSINESS_ACCOUNT_ID: 'biz-two',
    INSTAGRAM_ONE_APP_SECRET: 'one-secret',
    INSTAGRAM_TWO_APP_SECRET: 'two-secret',
    WEBHOOK_VERIFY_TOKEN: 'verify-token',
  };
  const accounts = loadAccounts({ env, storeEnabled: true });
  const events: string[] = [];
  const app = await createInstagramApp({
    env,
    accounts,
    credentialStore: new FakeStore(),
    publisher: { publish(account) { events.push(account); } },
  });
  const { server, base } = await listen(app);
  try {
    const body = JSON.stringify({ object: 'instagram', entry: [{
      id: 'biz-two', messaging: [{
        sender: { id: 'peer-id' }, recipient: { id: 'biz-two' },
        timestamp: 1700000000000, message: { mid: 'msg-1', text: 'hola' },
      }],
    }] });
    const post = (secret: string) => fetch(`${base}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` },
      body,
    });
    assert.equal((await post(env.INSTAGRAM_ONE_APP_SECRET)).status, 401);
    assert.equal((await post(env.INSTAGRAM_TWO_APP_SECRET)).status, 200);
    assert.deepEqual(events, ['two']);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('C2 no regresión: con cuentas presentes, flag ON y OFF dan el mismo mapa', () => {
  const env = {
    INSTAGRAM_ACCOUNTS: 'skirmshop, barbelpapis',
    INSTAGRAM_SKIRMSHOP_ACCESS_TOKEN: 'tok-a',
    INSTAGRAM_SKIRMSHOP_BUSINESS_ACCOUNT_ID: 'biz-a',
    INSTAGRAM_BARBELPAPIS_ACCESS_TOKEN: 'tok-b',
    INSTAGRAM_BARBELPAPIS_BUSINESS_ACCOUNT_ID: 'biz-b',
  } as NodeJS.ProcessEnv;
  let fatal = 0;
  const off = loadAccounts({ env, storeEnabled: false, onFatal: () => fatal++ });
  const on = loadAccounts({ env, storeEnabled: true, onFatal: () => fatal++ });
  assert.equal(fatal, 0);
  for (const accounts of [off, on]) {
    assert.deepEqual([...accounts.keys()], ['skirmshop', 'barbelpapis']);
    assert.equal(accounts.get('skirmshop')?.config.accessToken, 'tok-a');
    assert.equal(accounts.get('barbelpapis')?.config.businessAccountId, 'biz-b');
  }
});

test('boot con store ON y 0 cuentas: /health 200 y ruta por actor sirve desde el store (C1)', async () => {
  const originalFetch = globalThis.fetch;
  const profileCalls: string[] = [];
  try {
    // Instagram Graph stub: getProfile responde con el token que resolvió el store.
    // Sólo interceptamos las URLs de Meta — el test sigue llamando a /health y
    // a las rutas del conector con el fetch real.
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (!u.includes('graph.instagram.com') && !u.includes('graph.facebook.com')) {
        return originalFetch(url as never, init as never);
      }
      profileCalls.push(u);
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: '17841444094675941', username: 'mi_cuenta', followers_count: 7 }),
        text: async () => '',
      };
    }) as unknown as typeof fetch;

    const store = new FakeStore();
    store.seed('u-123:mi_cuenta', {
      accessToken: 'EAAL-store-token',
      businessAccountId: '17841444094675941',
      username: 'mi_cuenta',
      issuedAt: Date.now() - 3 * 24 * 3600 * 1000,
      expiresAt: Date.now() + 57 * 24 * 3600 * 1000,
    });

    const accounts = loadAccounts({
      env: EMPTY_ACCOUNTS_ENV,
      storeEnabled: true,
      onFatal: () => assert.fail('no debía abortar con el store ON'),
      info: () => {},
    });
    assert.equal(accounts.size, 0);

    const app = await createInstagramApp({
      env: {
        ...EMPTY_ACCOUNTS_ENV,
        CREDENTIAL_STORE_ENABLED: 'true',
        CONNECTOR_SHARED_SECRET: CONNECTOR_KEY,
      },
      accounts,
      credentialStore: store,
      publisher: { publish: () => {} },
    });
    const { server, base } = await listen(app);
    try {
      const health = await fetch(`${base}/health`);
      assert.equal(health.status, 200);
      const body = (await health.json()) as Record<string, unknown>;
      assert.equal(body.status, 'ok');
      assert.deepEqual(body.accounts, {}, '/health con 0 cuentas legacy debe ser un objeto vacío');

      // Ruta por actor: sin filas legacy, sólo el store puede servirla.
      const profile = await fetch(`${base}/api/v1/mi_cuenta/profile`, {
        headers: connectorHeaders({ 'x-user-sub': 'u-123' }),
      });
      const profileText = await profile.text();
      assert.equal(profile.status, 200, profileText);
      const prof = JSON.parse(profileText) as { username: string };
      assert.equal(prof.username, 'mi_cuenta');
      assert.equal(store.reads, 1, 'la petición debe haber leído exactamente la fila del store');
      assert.ok(
        profileCalls.some(u => u.includes('access_token=EAAL-store-token')),
        `el perfil debe servirse con el token de la fila del store: ${JSON.stringify(profileCalls)}`
      );

      // Un sub sin fila sigue recibiendo el error explícito (SC-1194 criterio 4).
      const denied = await fetch(`${base}/api/v1/mi_cuenta/profile`, {
        headers: connectorHeaders({ 'x-user-sub': 'pm-test-sin-fila' }),
      });
      assert.equal(denied.status, 400);
      const deniedBody = (await denied.json()) as { error: { code: string } };
      assert.equal(deniedBody.error.code, 'no_instagram_credential');
    } finally {
      server.close();
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import * as MinIO from 'minio';
import { BaileysClient } from './baileys-client.js';

for (const hintFails of [false, true]) {
  test(`committed media refreshes its account without invalidating the upload (hintFails=${hintFails})`, async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const connect = pg.Pool.prototype.connect;
    const query = pg.Pool.prototype.query;
    const put = MinIO.Client.prototype.putObject;
    const client = Object.create(BaileysClient.prototype) as any;
    const warnings: string[] = [];
    client.logger = { warn: (value: string) => warnings.push(value) };
    (pg.Pool.prototype as any).connect = async () => ({
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (hintFails && sql.includes('pg_notify'))
          throw Object.assign(new Error('notify unavailable'), { code: '53300' });
        return { rows: sql.includes('SELECT id') ? [{ id: 'message-uuid' }] : [] };
      },
      release: () => calls.push({ sql: 'release', params: [] }),
    });
    (pg.Pool.prototype as any).query = async (sql: string, params: unknown[]) => {
      throw new Error('Do not acquire another connection while holding the upload connection');
    };
    (MinIO.Client.prototype as any).putObject = async () => ({ etag: 'stored' });
    try {
      const result = await client.storeMediaBytesOnce(
        'message-uuid', Buffer.from('photo'), 'IMAGE', 'image/jpeg', 'photo-\u00e1.jpg', 'caption-\u00e1'
      );
      assert.equal(result.fileSize, 5);
      const attachment = calls.find(call => call.sql.includes('INSERT INTO attachments'))!;
      assert.equal(attachment.params[3], 'photo-\u00e1.jpg');
      assert.equal(attachment.params[6], 'caption-\u00e1');
      const commit = calls.findIndex(call => call.sql === 'COMMIT');
      const hint = calls.findIndex(call => call.sql.includes('pg_notify'));
      assert.ok(hint > commit, 'readers must see the attachment before receiving the hint');
      assert.deepEqual(calls[hint].params, ['message-uuid', 'personal']);
      assert.match(calls[hint].sql, /account=\$2 AND platform='whatsapp'/);
      assert.match(calls[hint].sql, /'reason', 'attachment'/);
      assert.doesNotMatch(calls[hint].sql, /caption|file_url|content/);
      assert.equal(calls.some(call => call.sql === 'ROLLBACK'), false);
      assert.equal(warnings.length, hintFails ? 1 : 0);
    } finally {
      pg.Pool.prototype.connect = connect;
      pg.Pool.prototype.query = query;
      MinIO.Client.prototype.putObject = put;
    }
  });
}

function photo(location: { url?: string; directPath?: string }) {
  return {
    key: { id: 'EXAMPLE', remoteJid: '123@g.us', fromMe: false },
    message: { imageMessage: { mediaKey: Buffer.alloc(32, 7), ...location } },
  };
}

test('encrypted WhatsApp media downloads over HTTPS from approved CDN hosts and with directPath', async t => {
  const { getMediaKeys } = await import('@whiskeysockets/baileys');
  const { createCipheriv } = await import('node:crypto');
  const { openChatMedia } = await import('./chat-media');
  const { buffer } = await import('node:stream/consumers');
  const plain = Buffer.from('synthetic image payload');
  const key = photo({}).message.imageMessage.mediaKey;
  const { cipherKey, iv } = await getMediaKeys(key, 'image');
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final(), Buffer.alloc(10)]);
  const signal = new AbortController().signal;
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, options: RequestInit) => {
    assert.equal(options.signal, signal);
    assert.equal(options.redirect, 'error');
    calls.push(input);
    return new Response(encrypted);
  });

  for (const [location, expected] of [
    [{ url: 'https://mmg.whatsapp.net/synthetic' }, 'https://mmg.whatsapp.net/synthetic'],
    [{ directPath: '/synthetic?token=fixture' }, 'https://mmg.whatsapp.net/synthetic?token=fixture'],
    [{ url: 'https://mmg-fna.whatsapp.net/ignored', directPath: '/synthetic' }, 'https://mmg-fna.whatsapp.net/synthetic'],
    [{ url: 'https://media-example.cdn.whatsapp.net/synthetic' }, 'https://media-example.cdn.whatsapp.net/synthetic'],
  ] as const) {
    assert.deepEqual(await buffer(await openChatMedia(photo(location), signal)), plain);
    assert.equal(calls.at(-1), expected);
  }
  assert.equal(calls.length, 4);
});

test('attachment transport rejects unsafe hosts, schemes and direct paths before any network request', async t => {
  const { openChatMedia } = await import('./chat-media');
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network request'); });
  const signal = new AbortController().signal;
  for (const location of [
    { url: 'http://mmg.whatsapp.net/synthetic' },
    { url: 'https://mmg.whatsapp.net.attacker.invalid/synthetic' },
    { url: 'https://api.whatsapp.net/synthetic' },
    { url: 'https://127.0.0.1/synthetic' },
    { url: 'https://user@mmg.whatsapp.net/synthetic' },
    { url: 'https://mmg.whatsapp.net:8443/synthetic' },
    { url: 'https://attacker.invalid/ignored', directPath: '/synthetic' },
    { directPath: '//attacker.invalid/synthetic' },
    { directPath: String.raw`/\attacker.invalid/synthetic` },
    { directPath: 'https://attacker.invalid/synthetic' },
  ]) {
    await assert.rejects(openChatMedia(photo(location), signal), { status: 'unavailable' });
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('attachment download never follows redirects or starts an uncancellable provider re-upload', async t => {
  const client = Object.create(BaileysClient.prototype) as any;
  const { EventEmitter } = await import('node:events');
  const events = new EventEmitter();
  let requests = 0;
  let cancelled = 0;
  client.sock = {
    ev: events,
    updateMediaMessage: () => {
      requests++;
      events.on('messages.media-update', () => {});
      events.on('connection.update', () => {});
      return new Promise(() => {});
    },
  };
  client.ready = true;
  client.logger = { warn() {} };
  let status = 302;
  const fetchMock = t.mock.method(globalThis, 'fetch', async (_input: string, options: RequestInit) => {
    assert.equal(options.redirect, 'error');
    return new Response(new ReadableStream({ cancel() { cancelled++; } }), { status,
      ...(status === 302 ? { headers: { location: 'https://attacker.invalid/generated' } } : {}),
    });
  });
  const msg = photo({ url: 'https://mmg.whatsapp.net/synthetic' });
  for (const outcome of [302, 404, 410, 429, 404]) {
    status = outcome;
    await assert.rejects(
      client.downloadAndStoreMediaUnlocked(msg, 'fixture', 'IMAGE', undefined, { strict: true }),
      { status: status === 404 || status === 410 ? 'unavailable' : 'retryable' }
    );
  }
  assert.equal(cancelled, 5);
  assert.equal(fetchMock.mock.callCount(), 5);
  assert.equal(requests, 0);
  assert.equal(events.listenerCount('messages.media-update'), 0);
  assert.equal(events.listenerCount('connection.update'), 0);
});

test('attachment timeout cancels the HTTP request and the stream cap destroys its source', async t => {
  const { openChatMedia } = await import('./chat-media');
  const { createCipheriv } = await import('node:crypto');
  const { getMediaKeys } = await import('@whiskeysockets/baileys');
  const { readNovedadesMediaStream } = await import('./novedades-reader');
  const msg = photo({ url: 'https://mmg.whatsapp.net/synthetic' });
  const controller = new AbortController();
  let pending = 0;
  const mock = t.mock.method(globalThis, 'fetch', async (_input: string, { signal }: RequestInit) => {
    assert.ok(signal);
    pending++;
    queueMicrotask(() => controller.abort());
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => { pending--; reject(signal.reason); }, { once: true });
    });
  });
  await assert.rejects(openChatMedia(msg, controller.signal), { status: 'retryable' });
  assert.equal(pending, 0);
  mock.mock.restore();

  const { cipherKey, iv } = await getMediaKeys(msg.message.imageMessage.mediaKey, 'image');
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
  const encrypted = Buffer.concat([cipher.update(Buffer.alloc(1024, 4)), cipher.final()]);
  let release!: () => void;
  const sourceClosed = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(source) { source.enqueue(new Uint8Array(encrypted)); },
    cancel() { release(); },
  })));
  await assert.rejects(
    readNovedadesMediaStream(() => openChatMedia(msg, new AbortController().signal), 1000, 8),
    { code: 'NOVEDADES_MEDIA_TOO_LARGE' }
  );
  await sourceClosed;
});

test('rc13 HTTP transport passes the redirect policy and deadline to native fetch', async () => {
  const { getHttpStream } = await import('@whiskeysockets/baileys');
  const { createServer } = await import('node:http');
  let redirectsFollowed = 0;
  let disconnected!: () => void;
  let started!: () => void;
  const closed = new Promise<void>(resolve => { disconnected = resolve; });
  const slowRequest = new Promise<void>(resolve => { started = resolve; });
  const server = createServer((request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(302, { location: '/target' }).end();
    } else if (request.url === '/slow') {
      response.once('close', disconnected);
      started();
    } else {
      redirectsFollowed++;
      response.end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as { port: number };
    const url = `http://127.0.0.1:${port}`;
    await assert.rejects(getHttpStream(url + '/redirect', { redirect: 'error' }));
    assert.equal(redirectsFollowed, 0);
    const controller = new AbortController();
    const waiting = getHttpStream(url + '/slow', { signal: controller.signal });
    await slowRequest;
    controller.abort();
    await assert.rejects(waiting, { name: 'AbortError' });
    await closed;
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

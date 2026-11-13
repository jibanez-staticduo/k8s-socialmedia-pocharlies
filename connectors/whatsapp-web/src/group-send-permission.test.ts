import './test-env';
import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import pg from 'pg';
import { BaileysClient } from './baileys-client';
import { groupSendPermission, GroupSendPermissionError } from './group-send-permission';
import { GroupMetadataCache } from './group-metadata-cache';
import { createRouter } from './api/controller';
import { generateHMACSignature } from './api/auth';

const GROUP = '120363000000000001@g.us';
const PN = '34600111222@s.whatsapp.net';
const LID = '900@lid';
const metadata = (admin: 'admin' | 'superadmin' | null = null, announce = true) => ({
  id: GROUP,
  subject: 'Group',
  announce,
  participants: [{ id: LID, admin }],
});

function fixture() {
  const client = new BaileysClient('/home/staticduo/tmp/unused-group-permission', 'k'.repeat(16), {
    ingest: false,
  }) as any;
  const calls = { sent: 0, claims: 0, persisted: 0, refresh: 0, metadata: 0 };
  let meta: any = metadata();
  const sock: any = {
    user: { id: '34600111222:5@s.whatsapp.net' },
    groupMetadata: async () => {
      calls.metadata++;
      if (meta instanceof Error) throw meta;
      return meta;
    },
    signalRepository: { lidMapping: { getLIDForPN: async () => LID } },
    sendMessage: async (jid: string, content: any, options: any) => {
      calls.sent++;
      return {
        key: { remoteJid: jid, id: options?.messageId || 'SENT', fromMe: true },
        message: content,
      };
    },
  };
  client.sock = sock;
  client.isConnected = () => true;
  client.outgoingEphemeral = async () => undefined;
  client.refreshGroupSession = async () => {
    calls.refresh++;
    return {};
  };
  client.waitForImmediateSendFailure = async () => undefined;
  client.persistDurablePayload = async () => {
    calls.persisted++;
  };
  client.persistSentMessage = async () => {
    calls.persisted++;
  };
  client.currentMessage = async () => ({ key: { id: 'ORIG' }, message: { conversation: 'old' } });
  return {
    client,
    sock,
    calls,
    setMeta: (value: any) => {
      meta = value;
      client.invalidateGroupMetadata(GROUP);
    },
    claim: async () => {
      calls.claims++;
    },
  };
}

const forbidden = (error: unknown) =>
  error instanceof GroupSendPermissionError && error.status === 403;

test('permissions use own PN/LID aliases and allow admin, superadmin and ordinary groups', () => {
  for (const role of ['admin', 'superadmin'] as const) {
    assert.equal(groupSendPermission(GROUP, metadata(role), [LID]).canSend, true);
    assert.equal(
      groupSendPermission(
        GROUP,
        { ...metadata(role), participants: [{ id: 'other@lid', phoneNumber: PN, admin: role }] },
        [PN]
      ).canSend,
      true
    );
    assert.equal(
      groupSendPermission(
        GROUP,
        { ...metadata(role), participants: [{ id: PN, lid: LID, admin: role }] },
        [LID]
      ).canSend,
      true
    );
  }
  assert.equal(groupSendPermission(GROUP, metadata(), [LID]).reason, 'admins_only');
  assert.equal(groupSendPermission(GROUP, metadata(null, false), []).canSend, true);
  assert.equal(groupSendPermission(GROUP, metadata(), []).reason, 'metadata_unavailable');
  assert.equal(groupSendPermission(GROUP, null, [LID]).canSend, false);
});

test('central boundary rejects every new content family before claim, provider and persistence', async () => {
  const { client, sock, calls, claim } = fixture();
  for (const content of [
    { text: 'hello' },
    { image: Buffer.from('x') },
    { video: Buffer.from('x') },
    { audio: Buffer.from('x'), ptt: true },
    { document: Buffer.from('x') },
    { sticker: Buffer.from('x') },
    { video: Buffer.from('x'), gifPlayback: true },
    { contacts: { contacts: [] } },
    { poll: { name: 'poll', values: ['a', 'b'] } },
    { event: { name: 'event' } },
    { location: { degreesLatitude: 1, degreesLongitude: 2 } },
    { forward: { key: { id: 'ORIG' }, message: { conversation: 'old' } } },
    { text: 'reply', contextInfo: { stanzaId: 'ORIG' } },
  ])
    await assert.rejects(
      client.sendWithReceiptSnapshot(sock, GROUP, content, {}, claim),
      forbidden
    );
  assert.equal(calls.sent, 0);
  assert.equal(calls.claims, 0);
  assert.equal(calls.persisted, 0);
});

test('public text, voice, poll, event, contact and forwarding cannot bypass the boundary', async () => {
  const { client, calls, claim } = fixture();
  for (const send of [
    () => client.sendMessage(GROUP, 'hello', { beforeSend: claim }),
    () => client.sendVoice(GROUP, Buffer.from('x'), undefined, { beforeSend: claim }),
    () =>
      client.sendPoll(
        GROUP,
        { name: 'poll', values: ['a', 'b'], selectableCount: 1 },
        { beforeSend: claim }
      ),
    () => client.sendEvent(GROUP, { name: 'event', startTime: 2000000000 }, { beforeSend: claim }),
    () =>
      client.shareContacts(GROUP, [{ displayName: 'Name', phone: '+34600111222' }], {
        beforeSend: claim,
      }),
    () => client.shareContact(GROUP, { displayName: 'Name', phone: '+34600111222' }),
    () => client.forwardMessage('34600@c.us', 'ORIG', GROUP),
  ])
    await assert.rejects(send, forbidden);
  assert.equal(calls.sent, 0);
  assert.equal(calls.claims, 0);
  assert.equal(calls.persisted, 0);
});

test('invalidated metadata permits promotion and prevents demotion, unknown metadata fails closed', async () => {
  const { client, calls, claim, setMeta } = fixture();
  client.groupMetaCache.set(GROUP, metadata('admin'));
  await assert.rejects(
    client.sendVoice(GROUP, Buffer.from('x'), undefined, { beforeSend: claim }),
    forbidden
  );
  setMeta(metadata('superadmin'));
  assert.equal(
    await client.sendVoice(GROUP, Buffer.from('x'), undefined, { beforeSend: claim }),
    'SENT'
  );
  setMeta(metadata());
  await assert.rejects(
    client.sendVoice(GROUP, Buffer.from('x'), undefined, { beforeSend: claim }),
    forbidden
  );
  setMeta(new Error('metadata unavailable'));
  await assert.rejects(
    client.sendVoice(GROUP, Buffer.from('x'), undefined, { beforeSend: claim }),
    (e: any) => e.status === 503
  );
  assert.equal(calls.sent, 1);
  assert.equal(calls.claims, 1);
  assert.equal(calls.metadata, 4);
});

test('admin and superadmin accounts can send text and claim exactly once', async () => {
  for (const role of ['admin', 'superadmin'] as const) {
    const { client, calls, claim, setMeta } = fixture();
    setMeta(metadata(role));
    assert.equal(await client.sendMessage(GROUP, 'allowed', { beforeSend: claim }), 'SENT');
    assert.equal(calls.sent, 1);
    assert.equal(calls.claims, 1);
    assert.equal(calls.persisted, 1);
  }
});

test('permission bursts and normal text sends share metadata without session repair or cache bypass', async () => {
  const f = fixture();
  f.setMeta(metadata('admin'));
  const options: any[] = [];
  const originalSend = f.sock.sendMessage;
  f.sock.sendMessage = async (jid: string, content: any, opts: any) => {
    options.push(opts);
    return originalSend(jid, content, opts);
  };
  const permissions = await Promise.all(Array.from({ length: 20 }, () => f.client.getChatSendPermission(GROUP)));
  assert.ok(permissions.every(permission => permission.canSend));
  await f.client.sendMessage(GROUP, 'one');
  await f.client.sendVoice(GROUP, Buffer.from('x'));
  assert.equal(f.calls.metadata, 1);
  assert.equal(f.calls.refresh, 0);
  assert.ok(options.every(opts => opts?.useCachedGroupMetadata !== false));
});

test('live participant/group events invalidate permission roles; replaced socket events are ignored', async () => {
  const f = fixture();
  f.setMeta(metadata('admin'));
  const handlers: Record<string, (event: any) => void> = {};
  f.sock.ev = { on: (name: string, handler: (event: any) => void) => { handlers[name] = handler; } };
  f.client.bindSocketEvents(async () => {});
  assert.equal((await f.client.getChatSendPermission(GROUP)).canSend, true);
  f.sock.groupMetadata = async () => { f.calls.metadata++; return metadata(); };
  handlers['group-participants.update']({ id: GROUP, action: 'demote', participants: [LID] });
  assert.equal((await f.client.getChatSendPermission(GROUP)).canSend, false);
  f.sock.groupMetadata = async () => { f.calls.metadata++; return metadata('admin'); };
  handlers['groups.update']([{ id: GROUP, announce: true }]);
  assert.equal((await f.client.getChatSendPermission(GROUP)).canSend, true);
  f.client.sock = { ...f.sock, groupMetadata: async () => metadata() };
  assert.equal((await f.client.getChatSendPermission(GROUP)).canSend, false);
  handlers['groups.upsert']([metadata('admin')]);
  assert.equal((await f.client.getChatSendPermission(GROUP)).canSend, false);
});

test('a timed-out provider lookup releases single-flight and permits a later metadata read', async () => {
  const f = fixture();
  let now = 0;
  f.client.groupMetadataReads = new GroupMetadataCache(30_000, () => now);
  const race = f.client.race.bind(f.client);
  let hung = true;
  f.client.race = (promise: Promise<unknown>, ms: number, message: string) => {
    if (hung && message === 'Group metadata lookup timeout') return Promise.reject(new Error(message));
    return race(promise, ms, message);
  };
  f.sock.groupMetadata = () => hung ? new Promise(() => {}) : Promise.resolve(metadata('admin'));
  assert.equal((await f.client.getChatSendPermission(GROUP)).reason, 'metadata_unavailable');
  now = 2_000;
  hung = false;
  assert.equal((await f.client.getChatSendPermission(GROUP)).canSend, true);
});

test('text retry rechecks role and provider 403 is never retried or persisted', async () => {
  const f = fixture();
  f.setMeta(metadata('admin'));
  f.sock.sendMessage = async () => {
    f.calls.sent++;
    f.setMeta(metadata());
    throw new Error('No sessions');
  };
  await assert.rejects(f.client.sendMessage(GROUP, 'hello'), forbidden);
  assert.equal(f.calls.sent, 1);
  assert.equal(f.calls.persisted, 0);
  const g = fixture();
  g.setMeta(metadata('admin'));
  g.sock.sendMessage = async () => {
    g.calls.sent++;
    throw { output: { statusCode: 403 } };
  };
  await assert.rejects(
    g.client.sendMessage(GROUP, 'hello'),
    (e: any) => e.details.failureClass === 'group_send_forbidden'
  );
  assert.equal(g.calls.sent, 1);
  assert.equal(g.calls.refresh, 0);
  assert.equal(g.calls.persisted, 0);
});

test('reactions, edits, deletes, pins and disappearing settings do not require sending permission', async () => {
  const { client, sock, calls } = fixture();
  for (const content of [
    { react: { text: 'x', key: {} } },
    { edit: {} },
    { delete: {} },
    { pin: {} },
    { disappearingMessagesInChat: 0 },
  ]) {
    await client.sendWithReceiptSnapshot(sock, GROUP, content);
  }
  assert.equal(calls.sent, 5);
  assert.equal(calls.metadata, 0);
});

test('encrypted poll votes and event responses remain available in admins-only groups', async () => {
  const { client, sock, claim, calls } = fixture();
  const relayed: any[] = [];
  sock.relayMessage = async (_jid: string, content: any) => { relayed.push(content); };
  assert.equal((await client.getChatSendPermission(GROUP)).canSend, false);
  calls.metadata = 0;
  for (const content of [
    { pollUpdateMessage: { pollCreationMessageKey: { id: 'poll' }, vote: { encPayload: Buffer.from('vote'), encIv: Buffer.alloc(12) } } },
    { encEventResponseMessage: { eventCreationMessageKey: { id: 'event' }, encPayload: Buffer.from('rsvp'), encIv: Buffer.alloc(12) } },
  ]) await client.relayStructured(sock, GROUP, content, { beforeSend: claim }, PN);
  assert.equal(calls.metadata, 0);
  assert.equal(calls.claims, 2);
  assert.equal(relayed.length, 2);
  assert.ok(relayed[0].pollUpdateMessage);
  assert.ok(relayed[1].encEventResponseMessage);
  assert.equal(calls.sent, 0, 'control updates never create a visible message through sendMessage');
});

test('authenticated permission endpoint and text preflight reject before any ledger write', async () => {
  const f = fixture();
  f.client.ingest = true;
  const sql: string[] = [];
  const original = pg.Pool.prototype.query;
  (pg.Pool.prototype as any).query = async (query: string) => {
    sql.push(query);
    return { rows: [], rowCount: 0 };
  };
  const app = express();
  app.use(express.json());
  const secret = 'group-permission-fixture';
  app.use(createRouter(f.client, {} as any, secret));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const call = (path: string, body?: unknown) => {
    const timestamp = Math.floor(Date.now() / 1000);
    return fetch(base + path, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers: {
        'content-type': 'application/json',
        'x-connector-timestamp': String(timestamp),
        'x-connector-signature': generateHMACSignature(body || {}, timestamp, secret),
        'idempotency-key': 'forbidden-group-fixture',
      },
    });
  };
  const previous = process.env.ENABLE_SENDING;
  process.env.ENABLE_SENDING = 'true';
  try {
    assert.equal((await fetch(base + `/chats/${GROUP}/send-permission`)).status, 401);
    const permission = await call(`/chats/${GROUP}/send-permission`);
    assert.equal(permission.status, 200);
    assert.equal(((await permission.json()) as any).reason, 'admins_only');
    const sent = await call('/messages/send', {
      conversationId: GROUP,
      content: 'blocked',
      sendToken: 'fixture',
    });
    assert.equal(sent.status, 403);
    assert.equal(((await sent.json()) as any).failureClass, 'group_send_forbidden');
    assert.deepEqual(sql, []);
    assert.equal(f.calls.sent, 0);
    // Votes and event responses have separate provider rules; the visible-message
    // permission must not stop their authenticated routes.
    f.client.ingest = false;
    let controls = 0;
    f.client.sendPollVote = async () => { controls++; return { messageId: 'vote' }; };
    f.client.respondToEvent = async () => { controls++; return { messageId: 'response' }; };
    const metadataReads = f.calls.metadata;
    for (const [path, body] of [
      ['/messages/poll/vote', { conversationId: GROUP, messageId: 'poll', options: ['a'] }],
      ['/messages/event/respond', { conversationId: GROUP, messageId: 'event', response: 'going' }],
    ] as const) assert.equal((await call(path, body)).status, 200);
    assert.equal(controls, 2);
    assert.equal(f.calls.metadata, metadataReads);
    assert.equal(f.calls.sent, 0);
  } finally {
    process.env.ENABLE_SENDING = previous;
    (pg.Pool.prototype as any).query = original;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

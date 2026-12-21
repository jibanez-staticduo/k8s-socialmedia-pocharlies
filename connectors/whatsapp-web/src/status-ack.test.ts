import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import type { BinaryNode } from '@whiskeysockets/baileys';
import { buildAckStanza } from '@whiskeysockets/baileys/lib/Utils/stanza-ack.js';
import { bindStatusAcks } from './status-ack';

test('acknowledges live and replayed status stanzas on the current socket', () => {
  const ws = new EventEmitter();
  const sent: BinaryNode[] = [];
  let current = true;
  const socket = {
    ws,
    sendMessageAck: async (node: BinaryNode, errorCode?: number) => {
      sent.push(buildAckStanza(node, errorCode, '100@s.whatsapp.net'));
    },
  } as Parameters<typeof bindStatusAcks>[0];
  bindStatusAcks(socket, () => current, assert.fail);
  ws.emit('CB:message', { tag: 'message', attrs: { id: 'm', from: 'status@broadcast' } });
  ws.emit('CB:status', { tag: 'status', attrs: { id: 'invalid' } });
  ws.emit('CB:status', {
    tag: 'status',
    attrs: { id: 'live', from: 'status@broadcast', type: 'text' },
  });
  ws.emit('CB:status', {
    tag: 'status',
    attrs: {
      id: 'offline',
      from: 'status@broadcast',
      type: 'media',
      participant: '101@lid',
      recipient: '100@s.whatsapp.net',
      offline: 'true',
    },
  });
  current = false;
  ws.emit('CB:status', { tag: 'status', attrs: { id: 'stale', from: 'status@broadcast' } });
  assert.deepEqual(sent, [
    { tag: 'ack', attrs: { id: 'live', to: 'status@broadcast', class: 'status', type: 'text' } },
    {
      tag: 'ack',
      attrs: {
        id: 'offline',
        to: 'status@broadcast',
        class: 'status',
        type: 'media',
        participant: '101@lid',
        recipient: '100@s.whatsapp.net',
      },
    },
  ]);
});

test('a failed status acknowledgement is logged without leaking stanza details', async () => {
  const ws = new EventEmitter();
  const warnings = new EventEmitter();
  const socket = {
    ws,
    sendMessageAck: async () => {
      throw new Error('test socket closed with private details');
    },
  } as unknown as Parameters<typeof bindStatusAcks>[0];
  bindStatusAcks(socket, () => true, message => warnings.emit('warning', message));
  const warning = once(warnings, 'warning');
  ws.emit('CB:status', { tag: 'status', attrs: { id: 'x', from: 'status@broadcast' } });
  assert.deepEqual(await warning, ['WhatsApp status acknowledgement failed']);
});

/**
 * DGX-1938: Telegram hands the messages of Saved Messages (the chat with
 * ourselves) over with out=false, so every own message there ingested as
 * INBOUND and /messages showed each send twice (its optimistic bubble only
 * pairs with an outbound echo). parseMessage now marks a non-forwarded message
 * of that chat as ours, TDLib's rule; a forward and any other chat keep
 * Telegram's flag.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramClientWrapper } from './telegram-client';

const SELF = 123456;
const me = { type: 'user', id: SELF, firstName: 'Owner' };
const contact = { type: 'user', id: 777, firstName: 'Contact' };

async function parseMessage(message: Record<string, unknown>, selfId = SELF) {
  const wrapper = Object.assign(Object.create(TelegramClientWrapper.prototype), {
    selfId: String(selfId),
  }) as unknown as {
    parseMessage(m: unknown): Promise<import('./telegram-client').TelegramMessage | null>;
  };
  return wrapper.parseMessage({
    id: 42,
    date: new Date(0),
    text: 'example',
    media: null,
    forward: null,
    replyToMessage: null,
    markup: null,
    isOutgoing: false,
    ...message,
  });
}

async function isOutbound(message: Record<string, unknown>, selfId = SELF) {
  return (await parseMessage(message, selfId))?.isOutbound;
}

test('Saved Messages: our own message, delivered with out=false, is outbound', async () => {
  assert.equal(await isOutbound({ chat: me, sender: me }), true);
});

test('Saved Messages: a forwarded message keeps Telegram flag (inbound, as the apps show it)', async () => {
  assert.equal(
    await isOutbound({ chat: me, sender: me, forward: { date: new Date(0), sender: contact } }),
    false
  );
});

test('a normal chat is unchanged: out=false is inbound, out=true is outbound', async () => {
  assert.equal(await isOutbound({ chat: contact, sender: contact }), false);
  assert.equal(await isOutbound({ chat: contact, sender: me, isOutgoing: true }), true);
});

test('the same bare chat ID is not Saved Messages for a different account', async () => {
  assert.equal(await isOutbound({ chat: me, sender: me }, contact.id), false);
});

test('poll media supplies the message content and the full poll payload', async () => {
  const parsed = await parseMessage({
    chat: contact,
    sender: contact,
    text: '',
    media: {
      type: 'poll',
      question: 'Choose a snack',
      answers: [{ text: 'Chips' }, { text: 'Nuts' }],
      isMultiple: true,
    },
  });
  assert.equal(parsed?.messageType, 'POLL');
  assert.equal(parsed?.content, 'Choose a snack');
  assert.deepEqual(parsed?.poll, {
    question: 'Choose a snack',
    options: ['Chips', 'Nuts'],
    multiple: true,
  });
});

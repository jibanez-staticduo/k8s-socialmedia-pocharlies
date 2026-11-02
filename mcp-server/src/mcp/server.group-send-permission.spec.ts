import { createHmac } from 'node:crypto';
import { MCPServer } from './server';
import { SOCIAL_TOOL_REGISTRY } from './tool-registry';

const GROUP = '120363000000001@g.us';
const TURN = '11111111-1111-4111-8111-111111111111';
const SECRET = 'test-group-send-permission';

function tool(name: string) {
  const definition = SOCIAL_TOOL_REGISTRY.find(item => item.name === name);
  if (!definition) throw new Error(`Missing tool ${name}`);
  return definition;
}

function capability(operation: 'propose' | 'send') {
  const payload = Buffer.from(JSON.stringify({
    account: 'personal', chat: `personal:${GROUP}`, turn: TURN,
    exp: Math.floor(Date.now() / 1000) + 120, ops: [operation],
    ...(operation === 'send' ? { requestId: '22222222-2222-4222-8222-222222222222' } : {}),
  })).toString('base64url');
  return `${payload}.${createHmac('sha256', SECRET).update(payload).digest('base64url')}`;
}

function server() {
  const instance: any = Object.create(MCPServer.prototype);
  instance.logger = { error: jest.fn() };
  instance.redisClient = {
    get: jest.fn(async () => TURN),
    set: jest.fn(async () => 'OK'),
    eval: jest.fn(),
  };
  instance.dispatchCanonicalTool = jest.fn(async () => ({
    content: [{ type: 'text', text: JSON.stringify({ messageId: 'sent' }) }],
  }));
  return instance;
}

describe('MCP WhatsApp group send permission preflight', () => {
  const previous = { ...process.env };
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;
  beforeEach(() => {
    process.env.ENABLE_SENDING = 'true';
    process.env.HERMES_CHAT_ALLOW_PROPOSALS = 'true';
    process.env.HERMES_CHAT_ALLOW_DIRECT_SEND = 'true';
    process.env.HERMES_CHAT_TOOL_SECRET = SECRET;
    delete process.env.EMERGENCY_DISABLE_SENDING;
    fetchMock = jest.fn(async () => ({ ok: true, json: async () => ({
      chatId: GROUP, isGroup: true, canSend: false, reason: 'admins_only',
      announcementOnly: true, ownRole: 'member',
    }) }));
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    process.env = { ...previous };
    global.fetch = originalFetch;
  });

  test.each([
    { message: 'text' },
    { attachments: [{ url: 'https://example.test/image.jpg' }] },
    { message: 'reply', replyTo: 'message-1' },
  ])('blocks message creation before dispatch or ledger mutation: %j', async payload => {
    const instance = server();
    const result = await instance.executeCanonicalTool(tool('social_send_message'), {
      channel: 'whatsapp', accountId: 'personal', target: `personal:${GROUP}`,
      idempotencyKey: 'blocked-send', ...payload,
    });
    expect(result.structuredContent).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(instance.dispatchCanonicalTool).not.toHaveBeenCalled();
    expect(instance.redisClient.set).not.toHaveBeenCalled();
    expect(instance.redisClient.eval).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining(
      `/api/v1/chats/${encodeURIComponent(GROUP)}/send-permission`
    ), expect.objectContaining({ method: 'GET', headers: expect.objectContaining({ 'X-Connector-Signature': expect.any(String) }) }));
  });

  test('forwarding checks its destination group', async () => {
    const instance = server();
    const result = await instance.executeCanonicalTool(tool('social_forward_message'), {
      channel: 'whatsapp', accountId: 'personal', target: GROUP,
      fromTarget: '123@s.whatsapp.net', messageId: 'm1', idempotencyKey: 'forward',
    });
    expect(result.structuredContent.ok).toBe(false);
    expect(instance.dispatchCanonicalTool).not.toHaveBeenCalled();
    expect(instance.redisClient.set).not.toHaveBeenCalled();
  });

  test.each([
    ['social_send_poll', { question: 'Lunch?', options: ['Yes', 'No'] }],
    ['social_send_event', { name: 'Lunch', startTime: '2026-11-03T12:00:00Z' }],
    ['social_send_sticker', { fileUrl: 'https://example.test/image.webp' }],
    ['social_send_gif', { fileUrl: 'https://example.test/image.mp4' }],
    ['social_share_contact', { contacts: [{ displayName: 'Test', phone: '+34123456789' }] }],
  ])('blocks other group message creation in %s', async (name, payload) => {
    const instance = server();
    const result = await instance.executeCanonicalTool(tool(name), {
      channel: 'whatsapp', accountId: 'personal', target: GROUP,
      idempotencyKey: 'creation', ...payload,
    });
    expect(result.structuredContent).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(instance.dispatchCanonicalTool).not.toHaveBeenCalled();
    expect(instance.redisClient.set).not.toHaveBeenCalled();
    expect(instance.redisClient.eval).not.toHaveBeenCalled();
  });

  test('checks an approved draft destination before the delivery ledger', async () => {
    const instance = server();
    instance.requireDraftAccount = jest.fn(async () => undefined);
    instance.draftService = { getDraftById: jest.fn(async () => ({
      conversationId: `personal:${GROUP}`, status: 'APPROVED', content: 'draft',
    })) };
    const result = await instance.executeCanonicalTool(tool('social_send_draft'), {
      channel: 'whatsapp', accountId: 'personal', sendToken: 'send-draft-123',
      idempotencyKey: 'draft',
    });
    expect(result.structuredContent).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(instance.requireDraftAccount).toHaveBeenCalledWith('draft', 'personal');
    expect(instance.dispatchCanonicalTool).not.toHaveBeenCalled();
    expect(instance.redisClient.set).not.toHaveBeenCalled();
  });

  test.each(['social_send_current_chat', 'social_deliver_current_chat'])(
    '%s checks the signed group before proposals or delivery ledger mutation', async name => {
      const instance = server();
      const result = await instance.executeCanonicalTool(tool(name), {
        capability: capability(name === 'social_send_current_chat' ? 'propose' : 'send'),
        text: 'blocked', idempotencyKey: 'hermes',
      });
      expect(result.structuredContent).toMatchObject({ ok: false, error: { code: 'forbidden' } });
      expect(instance.dispatchCanonicalTool).not.toHaveBeenCalled();
      expect(instance.redisClient.set).not.toHaveBeenCalled();
      expect(instance.redisClient.eval).not.toHaveBeenCalled();
    }
  );

  test.each([
    { announcementOnly: true, ownRole: 'admin' },
    { announcementOnly: true, ownRole: 'superadmin' },
    { announcementOnly: false, ownRole: 'member' },
  ])('allows permitted groups using fresh metadata: %j', async permission => {
    const instance = server();
    fetchMock.mockImplementation(async () => ({ ok: true, json: async () => ({
      chatId: GROUP, isGroup: true, canSend: true, reason: 'allowed', ...permission,
    }) }));
    const args = { channel: 'whatsapp', accountId: 'personal', target: GROUP, message: 'allowed' };
    expect((await instance.executeCanonicalTool(tool('social_send_message'), args)).structuredContent.ok).toBe(true);
    expect((await instance.executeCanonicalTool(tool('social_send_message'), args)).structuredContent.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(instance.dispatchCanonicalTool).toHaveBeenCalledTimes(2);
  });

  test.each([
    { chatId: GROUP, isGroup: true, canSend: false, reason: 'metadata_unavailable' },
    { chatId: 'other@g.us', isGroup: true, canSend: true, reason: 'allowed' },
    {},
  ])('fails closed for unavailable or malformed permission: %j', async permission => {
    const instance = server();
    fetchMock.mockImplementation(async () => ({ ok: true, json: async () => permission }));
    const result = await instance.executeCanonicalTool(tool('social_send_message'), {
      channel: 'whatsapp', accountId: 'personal', target: GROUP, message: 'blocked', idempotencyKey: 'op',
    });
    expect(result.structuredContent).toMatchObject({ ok: false, error: { code: 'provider_error' } });
    expect(instance.dispatchCanonicalTool).not.toHaveBeenCalled();
    expect(instance.redisClient.set).not.toHaveBeenCalled();
  });

  test('propagates connector unavailability without claiming the local ledger', async () => {
    const instance = server();
    fetchMock.mockRejectedValue(new Error('connector unavailable'));
    const result = await instance.executeCanonicalTool(tool('social_send_message'), {
      channel: 'whatsapp', accountId: 'personal', target: GROUP, message: 'blocked', idempotencyKey: 'op',
    });
    expect(result.structuredContent.ok).toBe(false);
    expect(instance.redisClient.set).not.toHaveBeenCalled();
  });

  test.each([
    ['social_send_message', { target: '123@s.whatsapp.net', message: 'contact' }],
    ['social_mark_read', { target: GROUP }],
    ['social_react_message', { target: GROUP, messageId: 'm1', emoji: 'ok' }],
    ['social_vote_poll', { target: GROUP, messageId: 'poll-1', options: ['Yes'] }],
    ['social_vote_poll', { target: GROUP, messageId: 'poll-1', options: [] }],
    ['social_respond_event', { target: GROUP, messageId: 'event-1', response: 'going' }],
    ['social_edit_message', { target: GROUP, messageId: 'm1', message: 'edited' }],
    ['social_delete_message', { target: GROUP, messageId: 'm1' }],
    ['social_pin_message', { target: GROUP, messageId: 'm1', pin: true }],
  ])('preserves contact and non-creation semantics for %s', async (name, args) => {
    const instance = server();
    const result = await instance.executeCanonicalTool(tool(name), {
      channel: 'whatsapp', accountId: 'personal', ...args,
    });
    expect(result.structuredContent.ok).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

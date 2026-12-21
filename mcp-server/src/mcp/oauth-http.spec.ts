import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRemoteJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { getRequestActor } from '@mcp-socialmedia/shared';
import { useTestAccounts } from '../domain/test-accounts';
import { MCPServer } from './server';
import { SOCIAL_TOOL_REGISTRY, publicToolDefinition } from './tool-registry';
import {
  createOAuthMcpHandler,
  loadOAuthMcpConfig,
  OAUTH_MCP_PATH,
  OAUTH_METADATA_PATH,
} from './oauth-http';

const issuer = 'https://identity.example/realms/apps';
const resource = 'https://social.example/mcp/oauth';
const clientIds = ['test-chatgpt', 'test-muse'];
const subject = 'fixture-owner';
const headers = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};
const signers = {
  good: generateKeyPair('RS256', { extractable: true }),
  foreign: generateKeyPair('RS256'),
};

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address');
  return `http://127.0.0.1:${address.port}`;
}

for (const client of clientIds) {
  describe(client, () => {
    let dir: string;
    let bindingsFile: string;
    let endpoint: string;
    let jwks: Server;
    let http: Server;
    let keyStatus: number;
    let mcp: MCPServer;
    const audit = jest.fn();
    const dispatch = jest.fn(async (_handler, _args) => ({ legacy: true }));
    const listConversationsFor = jest.fn(async (_channel, _account) => ({ conversations: [] }));
    const digestStatus = jest.fn(async (_id: string) => ({
      account: 'personal', platforms: ['telegram', 'instagram'],
    }));
    const visibleConversations = jest.fn(async _options => {
      expect(getRequestActor().sub).toBe(subject);
      return { conversations: [], count: 0, nextCursor: null };
    });

    function writeGrants(grants: object[]) {
      writeFileSync(bindingsFile, JSON.stringify({ grants }));
    }

    const primaryGrant = {
      subject,
      clientId: client,
      channel: 'whatsapp',
      accountId: 'personal',
      tools: ['social_list_accounts', 'social_list_conversations', 'social_list_messages'],
    };

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), 'social-oauth-test-'));
      bindingsFile = join(dir, 'grants.json');
      writeGrants([primaryGrant]);
      useTestAccounts({
        whatsapp: { personal: 'http://wa-personal', secondary: 'http://wa-secondary' },
        telegram: { personal: 'http://tg-personal' },
        instagram: { instagram: 'http://ig-fixture' },
      });
      audit.mockClear();
      dispatch.mockClear();
      visibleConversations.mockClear();
      listConversationsFor.mockClear();
      digestStatus.mockClear();
      mcp = Object.assign(Object.create(MCPServer.prototype), {
        dispatchCanonicalTool: dispatch,
        readOAuthDirectory: visibleConversations,
        listConversationsFor,
        unreadDigestService: { status: digestStatus },
      });
      const config = loadOAuthMcpConfig({
        SOCIAL_MCP_OAUTH_ENABLED: 'true',
        SOCIAL_MCP_OAUTH_RESOURCE: resource,
        SOCIAL_MCP_OAUTH_ISSUER: issuer,
        SOCIAL_MCP_OAUTH_SUBJECT: subject,
        SOCIAL_MCP_OAUTH_CHATGPT_CLIENT_ID: clientIds[0],
        SOCIAL_MCP_OAUTH_MUSE_CLIENT_ID: clientIds[1],
        SOCIAL_MCP_OAUTH_GRANTS_FILE: bindingsFile,
      });
      if (!config) throw new Error('Fixture OAuth is disabled');
      const key = await exportJWK((await signers.good).publicKey);
      keyStatus = 200;
      jwks = createServer((_req, res) => {
        res.writeHead(keyStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ keys: [{ ...key, kid: 'fixture', alg: 'RS256' }] }));
      });
      const jwksUrl = await listen(jwks);
      const handle = createOAuthMcpHandler(
        config,
        mcp,
        createRemoteJWKSet(new URL(jwksUrl)),
        audit
      );
      http = createServer((req, res) => {
        void handle(req, res, new URL(req.url ?? '/', resource).pathname).catch(error => {
          res.writeHead(500);
          res.end(String(error));
        });
      });
      endpoint = await listen(http);
    });

    afterEach(async () => {
      await Promise.all(
        [http, jwks]
          .filter(Boolean)
          .map(server => new Promise<void>(resolve => server.close(() => resolve())))
      );
      rmSync(dir, { recursive: true, force: true });
    });

    async function token(overrides: object = {}, signer: keyof typeof signers = 'good') {
      return new SignJWT({
        iss: issuer,
        sub: subject,
        aud: resource,
        azp: client,
        typ: 'Bearer',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 60,
        scope: 'openid social.read',
        ...overrides,
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
        .sign((await signers[signer]).privateKey);
    }

    const rpc = (method: string, params = {}, notification = false) => ({
      jsonrpc: '2.0',
      ...(notification ? {} : { id: 1 }),
      method,
      params,
    });
    const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
    function post(body: object, bearer?: string, extraHeaders: Record<string, string> = {}) {
      return fetch(endpoint + OAUTH_MCP_PATH, {
        method: 'POST',
        headers: {
          ...headers,
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
          ...extraHeaders,
        },
        body: JSON.stringify(body),
      });
    }

    it('serves RFC 9728 metadata and withholds the catalog on an anonymous request', async () => {
      const discovery = await fetch(endpoint + OAUTH_METADATA_PATH);
      expect(discovery.status).toBe(200);
      expect(await discovery.json()).toEqual({
        resource,
        authorization_servers: [issuer],
        scopes_supported: ['social.read'],
        bearer_methods_supported: ['header'],
      });
      const response = await post(rpc('tools/list'), undefined, { 'X-User-Sub': subject });
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe(
        'Bearer resource_metadata="https://social.example' +
          OAUTH_METADATA_PATH +
          '", scope="social.read"'
      );
      expect(await response.text()).not.toContain('social_list');
    });

    it('authenticates initialization, catalog, and reads independently and ignores forged actor headers', async () => {
      const bearer = await token();
      const initial = await post(
        rpc('initialize', {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'fixture', version: '1' },
        }),
        bearer
      );
      expect(((await initial.json()) as any).result.serverInfo.name).toBe('socialmedia-mcp-server');
      expect(initial.headers.has('mcp-session-id')).toBe(false);
      const ready = await post(rpc('notifications/initialized', {}, true), bearer);
      expect(ready.status).toBe(202);
      const list = await post(rpc('tools/list'), bearer);
      expect(
        ((await list.json()) as any).result.tools.map((tool: { name: string }) => tool.name)
      ).toEqual(['social_list_accounts', 'social_list_conversations', 'social_list_messages']);
      const accounts = await post(call('social_list_accounts', {}), bearer);
      expect(((await accounts.json()) as any).result.structuredContent.data.accounts).toEqual([
        expect.objectContaining({ channel: 'whatsapp', accountId: 'personal' }),
      ]);
      const read = await post(
        call('social_list_conversations', { channel: 'whatsapp', accountId: 'personal' }),
        await token({ iat: Math.floor(Date.now() / 1000) + 1 }),
        { 'X-User-Sub': 'other', 'X-User-Name': 'forged' }
      );
      expect(((await read.json()) as any).result.structuredContent.data).toEqual({
        conversations: [],
        count: 0,
        nextCursor: null,
      });
      expect(visibleConversations).toHaveBeenCalledWith(
        expect.objectContaining({ account: 'personal', limit: 100 })
      );
      expect(audit).toHaveBeenLastCalledWith({
        event: 'social_mcp_oauth_tool',
        requestId: read.headers.get('x-request-id'),
        utc: expect.any(String),
        client: client.slice('test-'.length),
        identityVerified: true,
        tool: 'social_list_conversations',
        outcome: 'ok',
      });
      const replay = await post(rpc('tools/list'), undefined, { 'Mcp-Session-Id': 'borrowed' });
      expect(replay.status).toBe(401);
    });

    it('denies foreign accounts, aggregate requests, writes and ACL revocation before dispatch', async () => {
      const bearer = await token();
      for (const args of [
        { channel: 'telegram', accountId: 'personal' },
        { channel: 'whatsapp', accountId: 'secondary' },
        {},
      ]) {
        const response = await post(call('social_list_conversations', args), bearer);
        expect(((await response.json()) as any).result.isError).toBe(true);
      }
      const write = await post(call('social_send_message', {}), bearer);
      expect(((await write.json()) as any).error.code).toBe(-32601);
      for (const args of [
        { channel: 'whatsapp', accountId: 'personal', target: 'secondary:1@c.us' },
        { channel: 'whatsapp', accountId: 'personal', target: '1@c.us', readSource: 'provider' },
      ]) {
        const messages = await post(call('social_list_messages', args), bearer);
        expect(((await messages.json()) as any).result.isError).toBe(true);
      }
      writeGrants([]);
      expect((await post(rpc('tools/list'), bearer)).status).toBe(403);
      rmSync(bindingsFile);
      expect((await post(rpc('tools/list'), bearer)).status).toBe(503);
      expect(dispatch).not.toHaveBeenCalled();
      expect(visibleConversations).not.toHaveBeenCalled();
    });

    it('rejects a foreign or incomplete JWT tuple and fails closed if JWKS is down', async () => {
      keyStatus = 502;
      expect((await post(rpc('tools/list'), await token())).status).toBe(503);
      keyStatus = 200;
      for (const claims of [
        { iss: issuer + '-foreign' },
        { aud: resource + '/' },
        { aud: [resource, 'other'] },
        { sub: 'other' },
        { azp: 'other' },
        { exp: 1 },
        { exp: undefined },
        { typ: 'ID' },
        { typ: 'Refresh' },
        { typ: 'Offline' },
      ]) {
        const response = await post(rpc('tools/list'), await token(claims));
        expect(response.status).toBe(401);
        expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
      }
      expect((await post(rpc('tools/list'), await token({}, 'foreign'))).status).toBe(401);
      const insufficient = await post(
        rpc('tools/list'), await token({ scope: 'openid social.read-extra' })
      );
      expect(insufficient.status).toBe(403);
      expect(audit).toHaveBeenLastCalledWith({
        event: 'social_mcp_oauth_rejected',
        utc: expect.any(String),
        requestId: insufficient.headers.get('x-request-id'),
        status: 403,
        reason: 'insufficient_scope',
        client: client.slice('test-'.length),
        identityVerified: true,
      });
      const wrongOrigin = await post(
        rpc('tools/list'), await token(), { Origin: 'https://other.example' }
      );
      expect(wrongOrigin.status).toBe(403);
      expect(audit).toHaveBeenLastCalledWith({
        event: 'social_mcp_oauth_rejected',
        utc: expect.any(String),
        requestId: wrongOrigin.headers.get('x-request-id'),
        status: 403,
        reason: 'forbidden_origin',
      });
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('filters discovery and dispatch by individual account and tool grants', async () => {
      writeGrants([
        primaryGrant,
        { ...primaryGrant, accountId: 'secondary', tools: ['social_list_accounts'] },
      ]);
      const bearer = await token();
      const accounts = await post(call('social_list_accounts', {}), bearer);
      expect(((await accounts.json()) as any).result.structuredContent.data.accounts).toHaveLength(
        2
      );
      const conversations = await post(
        call('social_list_conversations', { channel: 'whatsapp', accountId: 'secondary' }),
        bearer
      );
      expect(((await conversations.json()) as any).result.structuredContent.error.code).toBe(
        'forbidden'
      );
      expect(visibleConversations).not.toHaveBeenCalled();
      writeGrants([{ ...primaryGrant, tools: ['social_list_accounts'] }]);
      const list = await post(rpc('tools/list'), bearer);
      expect(
        ((await list.json()) as any).result.tools.map((tool: { name: string }) => tool.name)
      ).toEqual(['social_list_accounts']);
      const revoked = await post(
        call('social_list_messages', {
          channel: 'whatsapp',
          accountId: 'personal',
          target: '1@c.us',
        }),
        bearer
      );
      expect(((await revoked.json()) as any).error.code).toBe(-32601);
      writeGrants([{ ...primaryGrant, tools: ['social_send_message'] }]);
      expect((await post(rpc('tools/list'), bearer)).status).toBe(503);
    });

    it('keeps simultaneous client grants and atomic revocation independent', async () => {
      const other = clientIds.find(id => id !== client);
      writeGrants([
        primaryGrant,
        {
          ...primaryGrant,
          clientId: other,
          accountId: 'secondary',
          tools: ['social_list_accounts'],
        },
      ]);
      const own = await token();
      const different = await token({ azp: other });
      const getAccounts = async (bearer: string) => {
        const response = await post(call('social_list_accounts', {}), bearer);
        return ((await response.json()) as any).result.structuredContent.data.accounts;
      };
      expect(await getAccounts(own)).toEqual([expect.objectContaining({ accountId: 'personal' })]);
      expect(await getAccounts(different)).toEqual([
        expect.objectContaining({ accountId: 'secondary' }),
      ]);
      const rejected = await post(
        call('social_list_conversations', { channel: 'whatsapp', accountId: 'personal' }),
        different
      );
      expect(((await rejected.json()) as any).error.code).toBe(-32601);
      writeFileSync(
        bindingsFile + '.next',
        JSON.stringify({
          grants: [
            {
              ...primaryGrant,
              clientId: other,
              accountId: 'secondary',
              tools: ['social_list_accounts'],
            },
          ],
        })
      );
      renameSync(bindingsFile + '.next', bindingsFile);
      expect((await post(rpc('tools/list'), own)).status).toBe(403);
      expect(await getAccounts(different)).toHaveLength(1);
    });

    it('serves the shared canonical catalog and dispatches only inside the owner binding', async () => {
      const owner = {
        subject,
        clients: clientIds,
        accounts: [
          { channel: 'whatsapp', accountId: 'personal' },
          { channel: 'telegram', accountId: 'personal' },
          { channel: 'instagram', accountId: 'instagram' },
        ],
      };
      writeFileSync(bindingsFile, JSON.stringify({ owner }));
      const bearer = await token({ scope: 'openid social.read social.write' });
      const readToken = await token();
      const readList = await post(rpc('tools/list'), readToken);
      expect(((await readList.json()) as any).result.tools).toEqual(
        SOCIAL_TOOL_REGISTRY.filter(tool => tool.authScope === 'social.read').map(publicToolDefinition)
      );
      const list = await post(rpc('tools/list'), bearer);
      expect(SOCIAL_TOOL_REGISTRY).toHaveLength(78);
      expect(((await list.json()) as any).result.tools).toEqual(SOCIAL_TOOL_REGISTRY.map(publicToolDefinition));

      const args = { channel: 'telegram', accountId: 'personal' };
      const read = await post(call('social_validate_account', args), bearer);
      expect(((await read.json()) as any).result.structuredContent.ok).toBe(true);
      expect(dispatch).toHaveBeenLastCalledWith('validateAccount', args);
      dispatch.mockClear();
      const aggregate = await post(call('social_list_conversations', { accountId: 'personal' }), bearer);
      expect(((await aggregate.json()) as any).result.structuredContent.ok).toBe(true);
      expect(listConversationsFor.mock.calls.map(([channel, account]) => [channel, account]))
        .toEqual([['whatsapp', 'personal'], ['telegram', 'personal']]);

      const denied = [
        ['social_validate_account', { channel: 'whatsapp', accountId: 'secondary' }],
        ['social_validate_account', { channel: 'instagram', accountId: 'personal' }],
        ['social_get_conversation', { ...args, target: 'secondary:99' }],
        ['social_start_digest', { ...args, channels: ['instagram'] }],
        ['social_get_digest', { ...args, digestId: 'fixture-digest' }],
        ['social_publish_status', { channel: 'whatsapp', accountId: 'personal', type: 'text', recipients: ['fixture'], text: 'fixture' }],
        ['social_send_message', { ...args, target: '99', attachments: [{ url: 'file:///fixture' }] }],
      ] as const;
      for (const [tool, input] of denied) {
        const response = await post(call(tool, input), bearer);
        expect(((await response.json()) as any).result.isError).toBe(true);
      }
      const write = await post(call('social_send_message', { ...args, target: '99', message: 'fixture' }), readToken);
      expect(((await write.json()) as any).error.code).toBe(-32601);
      expect(dispatch).not.toHaveBeenCalled();
      expect(digestStatus).toHaveBeenCalledWith('fixture-digest');

      const other = clientIds.find(id => id !== client);
      const otherBearer = await token({ azp: other, scope: 'openid social.read social.write' });
      writeFileSync(bindingsFile + '.next', JSON.stringify({ owner: { ...owner, clients: [other] } }));
      renameSync(bindingsFile + '.next', bindingsFile);
      expect((await post(rpc('tools/list'), bearer)).status).toBe(403);
      const otherList = await post(rpc('tools/list'), otherBearer);
      expect(((await otherList.json()) as any).result.tools).toHaveLength(78);
    });

    it('passes validated media to the canonical handler and binds pairing to the verified subject', async () => {
      const oldSending = process.env.ENABLE_SENDING;
      process.env.ENABLE_SENDING = 'true';
      try {
        writeFileSync(bindingsFile, JSON.stringify({
          owner: {
            subject,
            clients: clientIds,
            accounts: [
              { channel: 'telegram', accountId: 'personal' },
              { channel: 'instagram', accountId: 'instagram' },
            ],
          },
        }));
        const pairing = jest.fn(async (_method, _url, _body) => ({
          url: 'https://www.instagram.com/oauth/authorize',
        }));
        Object.assign(mcp, { instagramCall: pairing });
        const bearer = await token({ scope: 'openid social.read social.write' });
        const url = 'data:image/png;base64,ZmFrZQ==';
        const sent = await post(call('social_send_message', {
          channel: 'telegram', accountId: 'personal', target: '99',
          attachments: [{ url }],
        }), bearer);
        expect(((await sent.json()) as any).result.structuredContent.ok).toBe(true);
        expect(dispatch).toHaveBeenCalledWith('sendMessage', expect.objectContaining({
          attachments: [expect.objectContaining({ url })],
        }));

        const pair = { channel: 'instagram', action: 'startPairing' };
        for (const accountId of [undefined, 'unbound']) {
          const denied = await post(call('social_manage_session', { ...pair, accountId }), bearer);
          expect(((await denied.json()) as any).result.isError).toBe(true);
        }
        expect(pairing).not.toHaveBeenCalled();
        const response = await post(call('social_manage_session', { ...pair, accountId: 'instagram' }),
          bearer, { 'X-User-Sub': 'forged' });
        expect(((await response.json()) as any).result.structuredContent.ok).toBe(true);
        expect(pairing).toHaveBeenCalledWith('POST', '/api/v1/oauth/instagram/authorize-bound', {
          subject, account: 'instagram',
        });
      } finally {
        if (oldSending === undefined) delete process.env.ENABLE_SENDING;
        else process.env.ENABLE_SENDING = oldSending;
      }
    });
  });
}

it('disables the OAuth resource by default and rejects incomplete activation', () => {
  expect(loadOAuthMcpConfig({})).toBeNull();
  expect(() => loadOAuthMcpConfig({ SOCIAL_MCP_OAUTH_ENABLED: 'true' })).toThrow();
});

it('allows draft discovery with zero enabled clients and refuses every MCP token', async () => {
  const config = loadOAuthMcpConfig({
    SOCIAL_MCP_OAUTH_ENABLED: 'true',
    SOCIAL_MCP_OAUTH_RESOURCE: resource,
    SOCIAL_MCP_OAUTH_ISSUER: issuer,
  })!;
  const getKey = jest.fn();
  const createSessionServer = jest.fn();
  const handle = createOAuthMcpHandler(config, { createSessionServer }, getKey);
  const server = createServer(
    (req, res) => void handle(req, res, new URL(req.url!, resource).pathname)
  );
  const base = await listen(server);
  try {
    expect((await fetch(base + OAUTH_METADATA_PATH)).status).toBe(200);
    const call = await fetch(base + OAUTH_MCP_PATH, {
      headers: { Authorization: 'Bearer fixture' },
    });
    expect(call.status).toBe(401);
    expect(getKey).not.toHaveBeenCalled();
    expect(createSessionServer).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

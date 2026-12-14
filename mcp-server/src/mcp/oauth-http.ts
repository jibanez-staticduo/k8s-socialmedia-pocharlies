import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { runWithRequestActor } from '@mcp-socialmedia/shared';
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { getAccounts, socialAccountId } from '../domain/account-registry';
import { identityBindingsFile, loadIdentityBindings } from '../domain/identity-bindings';
import type { MCPServer } from './server';

export const OAUTH_MCP_PATH = '/mcp/oauth';
export const OAUTH_METADATA_PATH = '/.well-known/oauth-protected-resource' + OAUTH_MCP_PATH;
export const OAUTH_READ_SCOPE = 'social.read';

export interface OAuthMcpConfig {
  resource: URL;
  issuer: URL;
  subject: string;
  clients: ReadonlyMap<string, 'chatgpt' | 'muse'>;
  bindingsFile: string;
}

function httpsUrl(value: string | undefined, name: string): URL {
  const url = new URL(value ?? '');
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be an HTTPS URL without userinfo, query or fragment`);
  }
  return url;
}

export function loadOAuthMcpConfig(env: NodeJS.ProcessEnv = process.env): OAuthMcpConfig | null {
  if (env.SOCIAL_MCP_OAUTH_ENABLED !== 'true') return null;
  const resource = httpsUrl(env.SOCIAL_MCP_OAUTH_RESOURCE, 'SOCIAL_MCP_OAUTH_RESOURCE');
  const issuer = httpsUrl(env.SOCIAL_MCP_OAUTH_ISSUER, 'SOCIAL_MCP_OAUTH_ISSUER');
  if (resource.pathname !== OAUTH_MCP_PATH || issuer.pathname.endsWith('/')) {
    throw new Error(
      'OAuth MCP requires the canonical resource path and issuer without a trailing slash'
    );
  }
  const subject = env.SOCIAL_MCP_OAUTH_SUBJECT?.trim();
  const chatgpt = env.SOCIAL_MCP_OAUTH_CHATGPT_CLIENT_ID?.trim();
  const muse = env.SOCIAL_MCP_OAUTH_MUSE_CLIENT_ID?.trim();
  if (!subject || (!chatgpt && !muse) || (chatgpt && chatgpt === muse)) {
    throw new Error('OAuth MCP requires an allowed subject and distinct configured client IDs');
  }
  if (!env.SOCIAL_IDENTITY_BINDINGS_FILE) {
    throw new Error('OAuth MCP requires an explicit SOCIAL_IDENTITY_BINDINGS_FILE');
  }
  const clients = new Map<string, 'chatgpt' | 'muse'>();
  if (chatgpt) clients.set(chatgpt, 'chatgpt');
  if (muse) clients.set(muse, 'muse');
  return { resource, issuer, subject, clients, bindingsFile: identityBindingsFile(env) };
}

const invalidTokenErrors = [
  errors.JWTClaimValidationFailed,
  errors.JWTExpired,
  errors.JWSInvalid,
  errors.JWTInvalid,
  errors.JWSSignatureVerificationFailed,
  errors.JWKSNoMatchingKey,
  errors.JOSEAlgNotAllowed,
  errors.JOSENotSupported,
];

export function createOAuthMcpHandler(
  config: OAuthMcpConfig,
  server: Pick<MCPServer, 'createSessionServer'>,
  getKey: JWTVerifyGetKey = createRemoteJWKSet(
    new URL(`${config.issuer.href}/protocol/openid-connect/certs`)
  ),
  log: (event: Record<string, unknown>) => void = event => console.info(JSON.stringify(event))
) {
  const resource = config.resource.href;
  const issuer = config.issuer.href;
  const metadataUrl = new URL(OAUTH_METADATA_PATH, config.resource).href;
  const bearerChallenge = `Bearer resource_metadata="${metadataUrl}", scope="${OAUTH_READ_SCOPE}"`;

  return async (req: IncomingMessage, res: ServerResponse, path: string): Promise<void> => {
    const reply = (status: number, body: object) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (path === OAUTH_METADATA_PATH) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        reply(405, { error: 'method_not_allowed' });
        return;
      }
      reply(200, {
        resource,
        authorization_servers: [issuer],
        scopes_supported: [OAUTH_READ_SCOPE],
        bearer_methods_supported: ['header'],
      });
      return;
    }
    if (req.headers.origin !== undefined && req.headers.origin !== config.resource.origin) {
      reply(403, { error: 'forbidden_origin' });
      return;
    }

    const unauthorized = (invalid = false) => {
      res.setHeader(
        'WWW-Authenticate',
        bearerChallenge + (invalid ? ', error="invalid_token"' : '')
      );
      reply(401, { error: invalid ? 'invalid_token' : 'unauthorized' });
    };
    const token = /^Bearer +([^\s,]+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!token || req.headersDistinct.authorization?.length !== 1) {
      unauthorized(req.headers.authorization !== undefined);
      return;
    }

    let payload;
    try {
      ({ payload } = await jwtVerify(token, getKey, {
        algorithms: ['RS256'],
        issuer,
        audience: resource,
        subject: config.subject,
        requiredClaims: ['exp', 'iat', 'azp', 'typ'],
      }));
    } catch (error) {
      if (invalidTokenErrors.some(TokenError => error instanceof TokenError)) {
        unauthorized(true);
      } else {
        reply(503, { error: 'identity_unavailable' });
      }
      return;
    }

    const client = typeof payload.azp === 'string' ? config.clients.get(payload.azp) : undefined;
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!client || audiences.length !== 1 || payload.typ !== 'Bearer') {
      unauthorized(true);
      return;
    }
    if (
      typeof payload.scope !== 'string' ||
      !payload.scope.split(/\s+/).includes(OAUTH_READ_SCOPE)
    ) {
      res.setHeader('WWW-Authenticate', bearerChallenge + ', error="insufficient_scope"');
      reply(403, { error: 'insufficient_scope' });
      return;
    }

    let accounts;
    try {
      const binding = loadIdentityBindings(config.bindingsFile).get(config.subject);
      accounts = getAccounts().filter(account =>
        binding?.accounts.includes(socialAccountId(account.channel, account.accountId))
      );
    } catch {
      reply(503, { error: 'account_policy_unavailable' });
      return;
    }
    if (!accounts.length) {
      reply(403, { error: 'no_authorized_accounts' });
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      reply(405, { error: 'method_not_allowed' });
      return;
    }

    const requestId = randomUUID();
    res.setHeader('X-Request-Id', requestId);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const session = server.createSessionServer({
      accounts,
      audit: (tool, outcome) =>
        log({
          event: 'social_mcp_oauth_tool',
          utc: new Date().toISOString(),
          requestId,
          client,
          identityVerified: true,
          tool,
          outcome,
        }),
    });
    // The transport and connectors only receive the verified actor, never the incoming bearer.
    const privateHeaders = ['authorization', 'x-user-sub', 'x-user-name'];
    for (let index = req.rawHeaders.length - 2; index >= 0; index -= 2) {
      if (privateHeaders.includes(req.rawHeaders[index].toLowerCase())) {
        req.rawHeaders.splice(index, 2);
      }
    }
    for (const header of privateHeaders) delete req.headers[header];
    try {
      await session.connect(transport);
      await runWithRequestActor({ sub: config.subject }, () => transport.handleRequest(req, res));
    } finally {
      await session.close();
    }
  };
}

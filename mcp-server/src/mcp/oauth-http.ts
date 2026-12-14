import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { runWithRequestActor } from '@mcp-socialmedia/shared';
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { loadOAuthAuthorization } from './oauth-grants';
import type { MCPServer } from './server';

export const OAUTH_MCP_PATH = '/mcp/oauth';
export const OAUTH_METADATA_PATH = '/.well-known/oauth-protected-resource' + OAUTH_MCP_PATH;
export const OAUTH_READ_SCOPE = 'social.read';

export interface OAuthMcpConfig {
  resource: URL;
  issuer: URL;
  subject?: string;
  clients: ReadonlyMap<string, 'chatgpt' | 'muse'>;
  grantsFile?: string;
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
  const grantsFile = env.SOCIAL_MCP_OAUTH_GRANTS_FILE?.trim();
  if (chatgpt || muse) {
    if (!subject || !grantsFile || (chatgpt && chatgpt === muse)) {
      throw new Error(
        'OAuth MCP requires a subject, grants file and distinct configured client IDs'
      );
    }
  }
  const clients = new Map<string, 'chatgpt' | 'muse'>();
  if (chatgpt) clients.set(chatgpt, 'chatgpt');
  if (muse) clients.set(muse, 'muse');
  return { resource, issuer, subject, clients, grantsFile };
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
    const requestId = randomUUID();
    res.setHeader('X-Request-Id', requestId);
    const reject = (
      status: number,
      reason: string,
      client?: 'chatgpt' | 'muse'
    ) => {
      log({
        event: 'social_mcp_oauth_rejected',
        utc: new Date().toISOString(),
        requestId,
        status,
        reason,
        ...(client ? { client, identityVerified: true } : {}),
      });
      reply(status, { error: reason });
    };
    if (req.headers.origin !== undefined && req.headers.origin !== config.resource.origin) {
      reject(403, 'forbidden_origin');
      return;
    }

    const unauthorized = (invalid = false) => {
      res.setHeader(
        'WWW-Authenticate',
        bearerChallenge + (invalid ? ', error="invalid_token"' : '')
      );
      reject(401, invalid ? 'invalid_token' : 'unauthorized');
    };
    if (!config.clients.size || !config.subject || !config.grantsFile) {
      unauthorized();
      return;
    }
    const subject = config.subject;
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
        subject,
        requiredClaims: ['exp', 'iat', 'azp', 'typ'],
      }));
    } catch (error) {
      if (invalidTokenErrors.some(TokenError => error instanceof TokenError)) {
        unauthorized(true);
      } else {
        reject(503, 'identity_unavailable');
      }
      return;
    }

    const clientId = payload.azp;
    const client = typeof clientId === 'string' ? config.clients.get(clientId) : undefined;
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (
      typeof clientId !== 'string' ||
      !client ||
      audiences.length !== 1 ||
      payload.typ !== 'Bearer'
    ) {
      unauthorized(true);
      return;
    }
    const scopes = new Set<string>(typeof payload.scope === 'string' ? payload.scope.split(/\s+/) : []);
    if (!scopes.has(OAUTH_READ_SCOPE)) {
      res.setHeader('WWW-Authenticate', bearerChallenge + ', error="insufficient_scope"');
      reject(403, 'insufficient_scope', client);
      return;
    }

    let authorization;
    try {
      authorization = await loadOAuthAuthorization(config.grantsFile, clientId, subject);
    } catch {
      reject(503, 'account_policy_unavailable', client);
      return;
    }
    if (!authorization.accounts.length) {
      reject(403, 'no_authorized_accounts', client);
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      reply(405, { error: 'method_not_allowed' });
      return;
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const session = server.createSessionServer({
      authorization,
      scopes,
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
      await runWithRequestActor({ sub: subject }, () => transport.handleRequest(req, res));
    } finally {
      await session.close();
    }
  };
}

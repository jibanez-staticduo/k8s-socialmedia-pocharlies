# Social Media MCP OAuth

## Candidate and destination

The NAS Nginx Proxy Manager host for `ss.staticduo.com` already forwards all paths to
`socialmedia-mcp-sse:3010` on its Docker network. The NAS
`socialmedia-gateway-1` serves WhatsApp QR routes and is outside this rollout.
The live `/mcp` and both legacy well-known probes returned HTTP 401 without
`WWW-Authenticate`. On 2026-12-14, the effective `mcp-sse` container reported source
`0838ab36f516957b0916269b9a38976473f4ff68`, version `v2026.12.03.1`, image
`docker.staticduo.com/socialmedia/mcp@sha256:4c8bcc2cc0068c94b5da35ea4596b8fdd182c194f6043321dd10ade604c28ced`
and Compose at `/volume2/docker/social-media/docker-compose.yaml`.
Check those values again before promotion.

The candidate serves `https://ss.staticduo.com/mcp/oauth` through the same virtual host.
Unauthenticated MCP requests receive a Bearer challenge with
`https://ss.staticduo.com/.well-known/oauth-protected-resource/mcp/oauth`. That metadata is
public and contains the exact URL, the issuer and the `social.read` scope. The catalog
requires a verified token and a current account binding. The Streamable HTTP endpoint uses
stateless POSTs for requests and notifications and returns 405 for authenticated GET/DELETE.
The legacy Bearer endpoints keep their existing transport and credential.

The first OAuth catalog contains `social_list_accounts`, `social_list_conversations` and
`social_list_messages`. Account listing returns bound, enabled account identifiers and labels
from the registry. Conversation reads require an explicit channel and account. Message reads
use the index with account and channel predicates. The resource server validates RS256 against
the issuer JWKS, expiry, issuer, singleton exact audience, allowed `azp`, configured `sub`,
Keycloak access-token type and `social.read` on every HTTP request. Connector calls retain
their normal service credentials and verified actor context.

## Runtime configuration for review

Add these variables only to NAS service `mcp-sse`, together with a read-only mount of the
verified NAS authorization table.

```dotenv
SOCIAL_MCP_OAUTH_ENABLED=false
SOCIAL_MCP_OAUTH_RESOURCE=https://ss.staticduo.com/mcp/oauth
SOCIAL_MCP_OAUTH_ISSUER=https://auth.staticduo.com/realms/apps
SOCIAL_MCP_OAUTH_SUBJECT=<verified Keycloak apps realm subject>
SOCIAL_MCP_OAUTH_CHATGPT_CLIENT_ID=socialmedia-chatgpt
SOCIAL_MCP_OAUTH_MUSE_CLIENT_ID=socialmedia-muse
SOCIAL_IDENTITY_BINDINGS_FILE=/identity/social-oauth-bindings.yaml
```

The binding file uses the existing `bindings` format with exact `channel:accountId` entries
in `accounts`. The table shipped for the Kubernetes `edani` realm uses different subjects
and bare account IDs. The live NAS has a configured account registry and a shared Bearer,
and its `mcp-sse` container has no mounted user ACL. Reconcile every proposed NAS binding
against the owner's existing access before enabling it. An account registry entry alone
does not establish the titular user's entitlement. Keep the legacy `SOCIAL_IDENTITY_BINDING`
flag and shared Bearer at their current values.

## Keycloak and application configuration

Live public metadata for the `apps` realm returned HTTP 200 on both OIDC and RFC 8414
paths. It identified the same issuer, exposed the JWKS and advertised authorization code,
refresh, S256 and RFC 9207 issuer identification. Keycloak reported version 26.8.2 and
container image ID `sha256:d72eb68fef4720057461b3f383b4a1fb56e635c6300223d950455bde0f440f2a`.
The observed production startup configuration does not opt into `resource-indicators`.

- Both clients use Authorization Code and enforced PKCE S256, each with its exact callback.
  Disable service accounts, implicit flow, direct grants, wildcard callbacks, full scope
  and unrelated audience mappers. Use the existing subject mapper and a client-specific
  `social.read` scope. Make `profile` and `email` available per client when requested.
- For ChatGPT web, use the app management page for the exact redirect URI and the supported
  predefined client credentials. The public PKCE client tested locally is the proposed first
  choice if the UI supports it. Realm metadata does not list `none`; the isolated Keycloak
  accepted the public token exchange, so actual ChatGPT web compatibility still requires a
  real check. The fixture used `https://chatgpt.com/connector_platform_oauth_redirect`, which
  is the documented stable URI when both success and error callbacks carry the right
  `iss`. Use the callback shown for this particular app even if it is callback-ID-specific.
- For Muse, configure a manual confidential client with callback
  `https://agent.meta.ai/api/hatch/oauth/callback`. The isolated exchange used
  `client_secret_post`. Confirm the app's supported method in the real UI. The fixture
  needed a user already entitled to `offline_access` and that scope linked to the dedicated
  client while full scope stayed off. Use the secret only in the trusted Muse client form
  or the approved secret store.
- For strict RFC 8707, Keycloak 26.8.2 requires the experimental
  `resource-indicators` feature, a resource client whose **client ID and**
  `resource_url` **are both the exact MCP URL**, and a dedicated Audience mapper in each
  RP with that resource client as Included Client Audience. Keep the resource client
  without any enabled grant flow. With a different resource client ID, the Muse offline
  refresh used that ID as the audience and the exact-URL resource server would reject it.
  A mismatch between authorization and token `resource` was rejected at the token endpoint
  as `invalid_target`. The fixture also accepted Muse with `resource` omitted at both
  stages via the exact-URL mapper.
- A fixed custom audience mapper gives an exact URL even on Keycloak without the feature.
  The isolated experiment showed that this mode ignores differing authorization/token
  `resource` parameters. Treat it as a single-resource compatibility mode if explicitly
  chosen. Strict ChatGPT resource processing requires its own approved Keycloak change.

## Evidence and promotion sequence

1. Review the candidate diff, the NAS entitlement source, the rollback pin and the
   Keycloak mode. Strict RFC 8707 affects Keycloak startup, so plan and approve that change
   separately from rolling out Social Media.
2. Record the current image digest and the effective Compose configuration hash privately.
   Build and record the immutable candidate image from the reviewed commit. Prepare a
   Compose change for only `mcp-sse` and the ACL mount. Activate the approved configuration
   with one service recreation without dependency changes. Nginx Proxy Manager should need
   no routing change because its existing host uses a catch-all location. Confirm its live
   forwarding of the new paths and the challenge after activation.
3. If ChatGPT shows its callback only after saving an app draft, let Jordi create the
   OAuth draft using the new MCP URL and copy the exact callback and configured OAuth
   client mode from its management page. The runtime can advertise discovery with a planned
   client ID before its Keycloak client exists. Configure and enable each reviewed
   Keycloak client and its corresponding runtime allowlist entry. Jordi completes official
   sign-in and consent in ChatGPT web and Muse and runs `social_list_accounts` in each.
4. For each client retain UTC, opaque request ID where available, verified client alias,
   granted scopes, refresh mode and RPC outcome, including a second successful read after
   the original access token expires. The server emits `social_mcp_oauth_tool` with UTC,
   `requestId`, `client`, `identityVerified`, allowlisted tool and outcome. Verify exact
   resource, issuer and azp through the server policy and correlate the log event. Capture
   only scope names and sanitized status from Keycloak. Keep tokens, query strings, form
   contents and social data out of evidence. A plain HTTP 200 is insufficient. Verify the
   existing Bearer can still initialize and list and an anonymous OAuth request can only
   reach metadata. No read test requires a send or publication.

The isolated Keycloak test used the same image ID as production, a fresh realm and user,
loopback TLS and locally intercepted callbacks. ChatGPT's fixture exchanged
`openid profile email social.read` and renewed with a normal refresh token. Muse's
fixture exchanged `openid profile email offline_access social.read` and renewed with an
offline token. The candidate verified JWKS and returned RPC success on `social_list_accounts`
for initial and refreshed access tokens from both clients. These are fixture observations.
The actual ChatGPT callback and mode, both apps' request scopes, and both installed apps'
refresh behavior still require the app and issuer checks above.

## Rollback

Remove either individual client ID from the allowlist to withdraw its access. For full
reversal, disable the two dedicated Keycloak clients and remove their app connections,
set `SOCIAL_MCP_OAUTH_ENABLED=false`, restore the saved `mcp-sse` Compose and image pin
and recreate only that service. Check the existing Bearer's initialize/list again. If a
separately approved Keycloak feature change was applied, restore its previous startup
configuration under the Keycloak rollback plan. No schema migration is required.

References include [RFC 9728](https://www.rfc-editor.org/rfc/rfc9728.html),
[MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization),
[OpenAI plugin authentication](https://developers.openai.com/plugins/build/auth),
[Keycloak MCP authorization server](https://www.keycloak.org/securing-apps/mcp-authz-server).

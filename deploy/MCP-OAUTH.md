# Social Media MCP OAuth

## Evidence and scope

The NAS WhatsApp web app is the source of the verified access. Its active OIDC
allowlist has **one** subject. An in-place equality check matched that issuer and
subject to the known owner's independently scoped OAuth gateway. The deployed web
app checks the OIDC subject before authenticated requests and serves **two** enabled
WhatsApp accounts from its registry. Both are present in the NAS MCP registry.
The live app source has authenticated, account-scoped operations for account
listing, conversation listing and message history. No subject, account identifier,
credential, session file or social record is included in this report.

The live Bearer source declares **78** tools: 36 read, 1 compute, 5 internal write,
27 external write and 9 destructive. It uses a shared Bearer, so the declared
registry is evidence of service capabilities only. The NAS has four enabled provider
accounts across three channels. The OAuth candidate supports **one** channel,
**two** accounts eligible for review and **three** equivalent operations, for up to
**six** explicit account/tool grants. Other tools have no approved MCP grant in
this candidate. The web app has more actions, but they have not been mapped to
equivalent MCP effects, per-chat checks and data visibility. The Telegram and
Instagram connectors each have a registered account, and the active deployments
have neither an enabled per-user credential store nor an OIDC/account-binding
configuration. Prior operator requests and shared credentials do not demonstrate
ongoing per-tool delegation to either app.

The three OAuth operations are `social_list_accounts`,
`social_list_conversations` and `social_list_messages`. They serve the local
WhatsApp index. Both the web and OAuth use the same sidebar query and
history reader. The directory uses the web's PN/LID collapse, visible title
and name search, last visible timestamp, archive filter and ordering. The
unfiltered directory supports the web's account/archive cursor. Search
returns a single page, as in the web sidebar. History resolves the same
PN/LID aliases, uses the web's visibility predicates, and returns each page
in chronological order with a compatible before cursor. OAuth returns a
smaller projection without attachments, provider enrichment, preview/reply
details, reactions, raw metadata or web-only local state. No sending or
publication is available through this route.

To authorize further access, Jordi must identify the exact channel/account
pairs and MCP tools or operations that may be used in ChatGPT web and Muse,
including any provider-side, media, write or destructive access and whether
both apps should receive the same grant. For an account outside the verified
WhatsApp allowlist, indicate the existing account ownership or delegated
permission source. Concrete grants can be exchanged privately. Any expansion
needs a review of the corresponding tool behavior and constraints first.
Real acceptance tests use reading only.

## Destination and runtime configuration

The NAS Nginx Proxy Manager host for `ss.staticduo.com` forwards to
`socialmedia-mcp-sse:3010` using its existing catch-all location. The separate
Social Media QR gateway is outside this rollout. The last inspected deployment
reported source `0838ab36f516957b0916269b9a38976473f4ff68`, version
`v2026.12.03.1` and image
`docker.staticduo.com/socialmedia/mcp@sha256:4c8bcc2cc0068c94b5da35ea4596b8fdd182c194f6043321dd10ade604c28ced`.
Before promotion, recheck those values and the actual Compose path, most recently
`/volume2/docker/social-media/docker-compose.yaml`.

The OAuth URL is `https://ss.staticduo.com/mcp/oauth`. The 401 challenge names
`https://ss.staticduo.com/.well-known/oauth-protected-resource/mcp/oauth`,
which serves RFC 9728 metadata with no account or tool data. The resource uses
stateless Streamable HTTP POSTs. Each request requires RS256 signature/JWKS,
expiry, exact issuer and singleton audience, the allowed client, the pinned
subject, Keycloak access-token type and `social.read`. The grant file is read
on each authenticated request. Tool discovery advertises only granted
operations. Calls require the exact channel/account/operation grant, including
per-account filtering of account listings. Invalid or unavailable policy
fails closed. Runtime logs contain a request ID, UTC, client alias, verified
identity status, allowlisted tool and RPC outcome.

The NAS legacy MCP does not mount an identity table. Its existing global
`SOCIAL_IDENTITY_BINDING` flag would deny account-routed calls from Bearer
clients that carry no verified actor. Leave that flag and the current Bearer
values as they are. The new OAuth grant file has its own environment variable
and is read only by the new OAuth route.

For discovery only, set these values in the `mcp-sse` service and omit the
client IDs. The challenge and metadata work, and every RPC remains closed.

```dotenv
SOCIAL_MCP_OAUTH_ENABLED=true
SOCIAL_MCP_OAUTH_RESOURCE=https://ss.staticduo.com/mcp/oauth
SOCIAL_MCP_OAUTH_ISSUER=https://auth.staticduo.com/realms/apps
```

For an approved client, set its dedicated client ID and these values in
`mcp-sse`. Mount a dedicated private host directory read-only at `/identity/social-oauth`.

```dotenv
SOCIAL_MCP_OAUTH_SUBJECT=<verified owner subject>
SOCIAL_MCP_OAUTH_GRANTS_FILE=/identity/social-oauth/grants.json
SOCIAL_MCP_OAUTH_CHATGPT_CLIENT_ID=<approved dedicated ChatGPT client ID>
SOCIAL_MCP_OAUTH_MUSE_CLIENT_ID=<approved dedicated Muse client ID>
```

The mount contains JSON `{"grants":[...]}` with one object per vetted
client ID/subject/channel/account tuple. Each client needs its own entries. Use the full list of audited operations only
where they are authorized. The following illustrates the file shape with
placeholders. Use a private file and never commit real values.

```json
{
  "grants": [
    {
      "clientId": "<one dedicated Keycloak client ID>",
      "subject": "<verified owner subject>",
      "channel": "whatsapp",
      "accountId": "<one verified WhatsApp account>",
      "tools": ["social_list_accounts", "social_list_conversations", "social_list_messages"]
    }
  ]
}
```

Use a host directory dedicated to this policy and a Compose bind in long form:

```yaml
volumes:
  - type: bind
    source: /private/host/path/social-oauth
    target: /identity/social-oauth
    read_only: true
    bind:
      create_host_path: false
```

For live revocation, remove that client's tuples and atomically rename the
validated replacement file onto `grants.json` from the same directory.
Keep the directory fixed and grant read access only to the service and its
operator. Check that the revoked client now receives 403 and that the other
client still completes the approved read. Access already dispatched before
replacement may finish. A bind of the file itself can preserve the old inode.
[Docker bind mounts](https://docs.docker.com/engine/storage/bind-mounts/).

## Issuer support and client evidence

Public metadata of the existing Keycloak `apps` realm advertises S256,
authorization code, refresh and RFC 9207 issuer identification. The deployed
Keycloak reports 26.8.2, with no startup opt-in to `resource-indicators`.
The matching upstream version marks the feature experimental. Its resource
client and client-policy executor become effective only when the server
feature is enabled. There is no documented, supported per-client or per-realm
switch for strict RFC 8707 on that running Keycloak. Leave the global setting
alone for this rollout. [Keycloak MCP authorization](https://www.keycloak.org/securing-apps/mcp-authz-server) and [26.8.2 feature definition](https://github.com/keycloak/keycloak/blob/26.8.2/common/src/main/java/org/keycloak/common/Profile.java).

In the original isolated Keycloak 26.8.2 experiment, a dedicated fixed
audience mapper gave each client a singleton audience equal to the exact MCP
URL. The fixture ChatGPT public client exchanged and renewed
`openid profile email social.read` with a normal refresh token. The fixture
Muse confidential client used `client_secret_post` and renewed
`openid profile email offline_access social.read` with an offline token. The
fixed mapper ignored differences between the authorization and token
`resource` parameters. It is not strict RFC 8707.

In the isolated strict experiment, both client fixtures passed PKCE, exchange
and refresh with the resource-client ID **and** `resource_url` equal to the MCP
URL. An authorization/token mismatch was rejected as `invalid_target`. Muse's
offline renewal produced a different audience when the resource-client ID
differed from its URL. The exact-URL ID fixed it. The fixture also accepted
Muse with the resource omitted in all stages via the exact-URL audience
mapper. These observations describe fixture clients. They do not establish an
actual ChatGPT or Muse incompatibility.

OpenAI documents sending the exact `resource` in authorization and token
requests and directs the app owner to the management page for the exact
callback. Its docs support predefined static OAuth credentials, CIMD and DCR.
The public client without a secret was tested against isolated Keycloak.
The real ChatGPT web form, app callback and compatibility with the production
issuer still need verification. Keep ChatGPT authorization blocked if it
requires strict RFC 8707. The fixed mapper alone does not meet that condition.
An independently supported strict authorization-server option requires a
separate reviewed design. [OpenAI OAuth](https://developers.openai.com/plugins/build/auth) and [Custom MCP server](https://developers.openai.com/api/docs/guides/custom-mcp-server).

Muse's known manual flow uses a dedicated confidential client, Authorization
Code with required S256 and exact callback
`https://agent.meta.ai/api/hatch/oauth/callback`. The supported client-auth
method and requested scopes should be confirmed in Muse. Offline access
requires an existing entitlement and a client scope assignment. A dedicated
fixed-audience Muse deployment is a separate decision and is viable only if
its actual flow is confirmed compatible and the reviewed configuration
requires the same exact audience. Do not silently substitute it for strict
resource processing or enable ChatGPT on the strength of the Muse fixtures.

## Promotion and rollback

1. Review the commit, the private grant inputs and the issuer mode. Record the
   current configuration hash and image digest privately. Build and pin the
   candidate image by digest. Keep a mode-0600 copy of the active Compose
   file. Start from the deployed config and compare the candidate config
   locally. Only the `mcp-sse` image and approved OAuth settings/mount should
   differ.
2. After approval, roll out discovery only. Validate Compose with
   `docker compose ... config --quiet`; use the recorded production project
   and env file. Recreate only `mcp-sse` with
   `docker compose ... up -d --no-deps --force-recreate mcp-sse`. Check health,
   anonymous metadata and challenge, and the legacy Bearer's initialize and
   list. Existing Nginx Proxy Manager forwarding requires no route edit.
3. Jordi opens ChatGPT web's custom MCP form, selects OAuth and uses the
   exact final MCP URL. Copy the callback and client mode if the app can be
   saved or managed before connecting. The official procedure exposes the
   callback from the app's management page and does not guarantee that it is
   visible before discovery, while the actual saved-draft UI was outside this
   review. An exact callback before any rollout is therefore unverified.
   The discovery-only step allows trying it before access to data or
   Keycloak client activation. If the UI insists on fetching the private
   catalog before showing the callback, stop there and use the exact URI
   confirmed through the supported UI flow. Avoid mixed authentication,
   wildcard redirects and public tool discovery.
4. For each flow separately, apply only the approved dedicated Keycloak
   client settings and runtime allowlist entry. Require S256, set the exact
   callback and minimize scopes. Disable service accounts, implicit flow,
   direct grants, Full Scope Allowed and unrelated audiences. Jordi completes
   official consent. Confirm issuer, audience, granted scope names and
   refresh mode in sanitized evidence. Run `social_list_accounts` once from
   each connected app, then repeat after the original access token expires.
   Match the UTC and server request ID to the verified client alias and
   successful RPC. Keep token, claims containing private identifiers, form
   data and tool results out of the evidence.
5. For per-client rollback, atomically remove its grant tuples first, then
   disable the dedicated client. Remove its runtime allowlist ID on the next
   selective recreation. Removing the tuples cuts off existing access tokens
   at the resource without restarting the service. To roll back the feature, set
   `SOCIAL_MCP_OAUTH_ENABLED=false`, restore the saved `mcp-sse` config and
   image digest, and recreate only that service. Test the original Bearer
   again. No database migration or production Keycloak startup change is
   part of this plan.

## Validation

The PostgreSQL comparison exercises the web routes and shared OAuth
projections with synthetic PN/LID, accented title search, archive filters,
locally hidden and protocol rows, account/platform collisions and multi-page
cursors with microseconds. The isolated image checks cover the zero-client
challenge, RFC 9728 metadata, Bearer reconnect, distinct concurrent client
grants and live atomic replacement using a read-only directory bind.
Production acceptance still requires the approved rollout and real app
read/refresh checks. No real app session or social data is used in the fixtures.

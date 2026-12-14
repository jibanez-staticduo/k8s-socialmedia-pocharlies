import { readFile } from 'node:fs/promises';
import { findAccount, getAccounts, socialAccountId, type AccountChannel } from '../domain/account-registry';

export const OAUTH_READ_TOOL_NAMES = [
  'social_list_accounts',
  'social_list_conversations',
  'social_list_messages',
] as const;
export type OAuthReadTool = (typeof OAUTH_READ_TOOL_NAMES)[number];

export interface OAuthAccountGrant {
  channel: 'whatsapp';
  accountId: string;
  label: string;
  tools: ReadonlySet<OAuthReadTool>;
}

export interface OAuthOwnerAccount {
  channel: AccountChannel;
  accountId: string;
  label: string;
  namespace: string;
}

export type OAuthAuthorization =
  | { kind: 'owner'; accounts: readonly OAuthOwnerAccount[] }
  | { kind: 'read'; accounts: readonly OAuthAccountGrant[] };

export function isOAuthReadTool(name: unknown): name is OAuthReadTool {
  return OAUTH_READ_TOOL_NAMES.some(tool => tool === name);
}

/** Match explicit operation grants against the enabled registry on every request. */
export async function loadOAuthAuthorization(
  file: string,
  clientId: string,
  subject: string
): Promise<OAuthAuthorization> {
  const document = JSON.parse(await readFile(file, 'utf8')) as { grants?: unknown; owner?: unknown };
  if (document?.owner !== undefined) {
    if (document.grants !== undefined) throw new Error('Mixed OAuth MCP policy formats');
    const owner = document.owner as {
      subject?: unknown;
      clients?: unknown;
      accounts?: unknown;
    } | null;
    if (
      typeof owner?.subject !== 'string' || !owner.subject || owner.subject.includes('*') ||
      !Array.isArray(owner.clients) ||
      !owner.clients.every(id => typeof id === 'string' && id.trim() === id && id && !id.includes('*')) ||
      new Set(owner.clients).size !== owner.clients.length ||
      !Array.isArray(owner.accounts)
    ) {
      throw new Error('Invalid OAuth MCP owner binding');
    }
    const seen = new Set<string>();
    const accounts: OAuthOwnerAccount[] = [];
    for (const selector of owner.accounts) {
      if (
        !['whatsapp', 'telegram', 'instagram'].includes(selector?.channel) ||
        typeof selector.accountId !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(selector.accountId)
      ) {
        throw new Error('Invalid OAuth MCP account selector');
      }
      const { channel, accountId } = selector as { channel: AccountChannel; accountId: string };
      const key = socialAccountId(channel, accountId);
      if (seen.has(key)) throw new Error('Duplicate OAuth MCP owner account');
      seen.add(key);
      const account = findAccount(channel, accountId);
      if (account) accounts.push({ channel, accountId, label: account.label, namespace: account.namespace });
    }
    return {
      kind: 'owner',
      accounts: owner.subject === subject && owner.clients.includes(clientId) ? accounts : [],
    };
  }
  if (!Array.isArray(document?.grants)) throw new Error('Invalid OAuth MCP grants');
  const registered = getAccounts('whatsapp');
  const seen = new Set<string>();
  const permitted: OAuthAccountGrant[] = [];
  for (const grant of document.grants) {
    if (
      typeof grant?.clientId !== 'string' ||
      !grant.clientId.trim() ||
      grant.clientId.includes('*') ||
      typeof grant.subject !== 'string' ||
      !grant.subject.trim() ||
      grant.subject.includes('*') ||
      grant.channel !== 'whatsapp' ||
      typeof grant.accountId !== 'string' ||
      !/^[a-z][a-z0-9_-]*$/.test(grant.accountId) ||
      !Array.isArray(grant.tools) ||
      !grant.tools.every(isOAuthReadTool)
    ) {
      throw new Error('Invalid OAuth MCP grant');
    }
    if (grant.clientId !== clientId || grant.subject !== subject) continue;
    const key = socialAccountId(grant.channel, grant.accountId);
    if (seen.has(key)) throw new Error('Duplicate OAuth MCP grant');
    seen.add(key);
    const account = registered.find(account => account.accountId === grant.accountId);
    if (!account || !grant.tools.length) continue;
    permitted.push({
      channel: 'whatsapp',
      accountId: account.accountId,
      label: account.label,
      tools: new Set<OAuthReadTool>(grant.tools),
    });
  }
  return { kind: 'read', accounts: permitted };
}

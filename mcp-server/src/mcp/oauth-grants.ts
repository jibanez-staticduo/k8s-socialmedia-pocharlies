import { readFile } from 'node:fs/promises';
import { getAccounts, socialAccountId } from '../domain/account-registry';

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

export function isOAuthReadTool(name: unknown): name is OAuthReadTool {
  return OAUTH_READ_TOOL_NAMES.some(tool => tool === name);
}

/** Match explicit operation grants against the enabled registry on every request. */
export async function loadOAuthGrants(
  file: string,
  clientId: string,
  subject: string
): Promise<OAuthAccountGrant[]> {
  const document = JSON.parse(await readFile(file, 'utf8')) as { grants?: unknown };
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
  return permitted;
}

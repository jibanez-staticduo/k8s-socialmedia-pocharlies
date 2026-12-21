import { types, type Pool } from 'pg';
import { resolve } from 'node:path';

type Query = (sql: string, values: unknown[]) => Promise<unknown[]>;
type DirectoryOptions = {
  account: string;
  limit: number;
  archived?: boolean;
  cursor?: string;
  q?: string;
};
type HistoryOptions = { accountId: string; target: string; limit: number; before?: string };
type ChatRow = {
  id: string;
  name: string | null;
  isGroup: boolean;
  archived: boolean;
  timestamp: Date | null;
};
type Directory = {
  readChatDirectory(
    options: DirectoryOptions & { query: Query }
  ): Promise<{ chats: ChatRow[]; nextCursor: string | null }>;
};
type Names = { readableChatName(chat: ChatRow): string | null };
type History = {
  readChatHistory(options: HistoryOptions & { query: Query }): Promise<{
    target: string;
    messages: unknown[];
    nextCursor: string | null;
  }>;
};

function modulePath(name: string): string {
  return resolve(__dirname, '../../../apps/whatsapp/lib', name);
}

function databaseQuery(db: Pool): Query {
  const { utcDatabaseTypes } = require(modulePath('database-time.mjs'));
  const parsers = utcDatabaseTypes(types);
  return async (text, values) => (await db.query({ text, values, types: parsers })).rows;
}

export async function readOAuthChatDirectory(db: Pool, options: DirectoryOptions) {
  const directory: Directory = require(modulePath('chat-directory.mjs'));
  const names: Names = require(modulePath('chat-names.mjs'));
  const { chats, nextCursor } = await directory.readChatDirectory({
    ...options,
    query: databaseQuery(db),
  });
  const conversations = chats.map(chat => ({
    target: chat.id,
    name: names.readableChatName(chat),
    type: chat.isGroup ? 'group' : 'user',
    archived: chat.archived,
    lastMessageAt: chat.timestamp,
  }));
  return { conversations, count: conversations.length, nextCursor };
}

export async function readOAuthChatHistory(db: Pool, options: HistoryOptions) {
  const history: History = require(modulePath('chat-history.mjs'));
  return history.readChatHistory({ ...options, query: databaseQuery(db) });
}

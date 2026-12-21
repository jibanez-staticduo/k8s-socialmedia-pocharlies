import { jidNormalizedUser } from '@whiskeysockets/baileys';

const userJid = /^\d+(?:\.\d+)?(?:_\d+)?(?::\d+)?@(?:s\.whatsapp\.net|c\.us|lid)$/;
const conversationJid = /^\d+(?:[-.]\d+)?@g\.us$|^\d+@(?:bot|broadcast)$/;

/** Validate the wire form before Baileys strips device and agent qualifiers. */
export function normalizeArchiveChatId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 200 || /\s/.test(value)) return null;
  if (userJid.test(value)) return jidNormalizedUser(value);
  return conversationJid.test(value) ? value : null;
}

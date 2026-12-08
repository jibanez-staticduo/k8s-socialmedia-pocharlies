import {
  DEF_MEDIA_HOST,
  downloadContentFromMessage,
  normalizeMessageContent,
  type WAMessage,
} from '@whiskeysockets/baileys';

export const CHAT_MEDIA_TYPES = ['IMAGE', 'VIDEO', 'AUDIO', 'PTT', 'DOCUMENT', 'STICKER'];

export type ChatMediaRecoveryStatus = 'available' | 'unavailable' | 'retryable' | 'too_large' | 'busy';

export class ChatMediaDownloadError extends Error {
  constructor(readonly status: 'unavailable' | 'retryable' | 'too_large') {
    super(status);
  }
}

function chatMediaContent(message: WAMessage) {
  const content = normalizeMessageContent(message.message);
  const fields = ['image', 'video', 'audio', 'document', 'sticker'] as const;
  const type = fields.find(field => content?.[`${field}Message`]);
  if (!type) return undefined;
  const media = content?.[`${type}Message`];
  if (!media || media.mediaKey?.length !== 32 || !(media.directPath || media.url)) return undefined;
  return { type, media, mediaKey: media.mediaKey };
}

export function chatMediaDescriptor(message: WAMessage) {
  return chatMediaContent(message)?.media;
}

// Only the attachment CDN hosts are needed here. Keep this narrower than the
// avatar policy, which also accepts Meta's general-purpose image hosts.
function attachmentUrl(value: string): URL {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
      !/^(?:mmg(?:-fna)?|(?:[a-z0-9-]+\.)+(?:cdn|fna))\.whatsapp\.net$/.test(url.hostname))
    throw new ChatMediaDownloadError('unavailable');
  return url;
}

export async function openChatMedia(message: WAMessage, signal: AbortSignal) {
  const descriptor = chatMediaContent(message);
  if (!descriptor) throw new ChatMediaDownloadError('unavailable');
  const { type, media, mediaKey } = descriptor;

  const source = media.url ? attachmentUrl(media.url) : undefined;
  let url = source;
  if (media.directPath) {
    // rc13 appends directPath to an authority. Resolve only single-slash
    // paths so the field cannot substitute a host, port or credentials.
    if (!/^\/(?![\/\\])/.test(media.directPath) || /[\\\u0000-\u0020\u007f]/.test(media.directPath))
      throw new ChatMediaDownloadError('unavailable');
    const base = source?.origin ?? `https://${DEF_MEDIA_HOST}`;
    url = attachmentUrl(new URL(media.directPath, base).href);
  }
  if (!url) throw new ChatMediaDownloadError('unavailable');

  try {
    // rc13's re-upload has no timeout or cancellation and keeps listeners
    // until the phone responds or disconnects. Fetch only the existing CDN
    // reference, through the patched, abortable Baileys download transport.
    return await downloadContentFromMessage({ url: url.href, mediaKey }, type, {
      options: { redirect: 'error', signal },
    });
  } catch (error) {
    const status = (error as { output?: { statusCode?: number } })?.output?.statusCode;
    if (status === 404 || status === 410) throw new ChatMediaDownloadError('unavailable');
    throw new ChatMediaDownloadError('retryable');
  }
}

import { downloadMediaMessage, normalizeMessageContent, proto, type WAMessage } from '@whiskeysockets/baileys';

export const CHAT_MEDIA_TYPES = ['IMAGE', 'VIDEO', 'AUDIO', 'PTT', 'DOCUMENT', 'STICKER'];

export type ChatMediaRecoveryStatus = 'available' | 'unavailable' | 'retryable' | 'too_large' | 'busy';

export class ChatMediaDownloadError extends Error {
  constructor(readonly status: 'unavailable' | 'retryable' | 'too_large') {
    super(status);
  }
}

export function chatMediaDescriptor(message: WAMessage) {
  const content = normalizeMessageContent(message.message);
  const media = content?.imageMessage || content?.videoMessage || content?.audioMessage ||
    content?.documentMessage || content?.stickerMessage;
  return media?.mediaKey?.length === 32 && (media.directPath || media.url) ? media : undefined;
}

function statusCode(error: unknown): number | undefined {
  const value = error as { status?: number; output?: { statusCode?: number } } | undefined;
  return value?.output?.statusCode ?? value?.status;
}

export async function openChatMedia(
  message: WAMessage,
  reupload?: (message: WAMessage) => Promise<WAMessage>,
  deadline?: AbortSignal
) {
  const open = (value: WAMessage) => downloadMediaMessage(value, 'stream', {});
  try {
    return await open(message);
  } catch (error) {
    // rc13 checks error.status, while its fetch transport throws Boom.
    if (!reupload || deadline?.aborted || ![404, 410].includes(statusCode(error) ?? 0)) throw error;
  }

  // updateMediaMessage mutates its argument. Keep the saved provider payload
  // intact while preserving the original LID/PN, participant and wrapper.
  const copy = { ...message, message: proto.Message.fromObject(message.message!) };
  let refreshed: WAMessage;
  try {
    refreshed = await reupload(copy);
  } catch (error) {
    if ((error as { data?: { result?: number } })?.data?.result === proto.MediaRetryNotification.ResultType.NOT_FOUND)
      throw new ChatMediaDownloadError('unavailable');
    throw error;
  }
  deadline?.throwIfAborted();
  return open(refreshed);
}

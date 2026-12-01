import { dmConversationId, instagramAttachmentPreview } from '@mcp-socialmedia/shared';
import type { InstagramEvent } from '../application/instagram-ingestion.service';

export type InstagramConversation = {
  id: string;
  updated_time?: string;
  participants?: { data?: Array<{ id?: string; username?: string; profile_picture_url?: string }> };
  messages?: { data?: InstagramMessage[] };
};

export type InstagramMessage = {
  id?: string;
  message?: string;
  text?: string;
  created_time?: string;
  from?: { id?: string; username?: string };
  attachments?: { data?: GraphAttachment[] } | GraphAttachment[];
};

type GraphAttachment = {
  type?: string;
  mime_type?: string;
  image_data?: unknown;
  video_data?: unknown;
  audio_data?: unknown;
  file_url?: string;
};

function graphAttachmentType(attachment: GraphAttachment): string | undefined {
  if (attachment.type) return attachment.type;
  const mimeType = attachment.mime_type?.split('/')[0];
  if (mimeType === 'image' || mimeType === 'video' || mimeType === 'audio') return mimeType;
  if (attachment.image_data) return 'image';
  if (attachment.video_data) return 'video';
  if (attachment.audio_data) return 'audio';
  if (attachment.file_url || mimeType) return 'file';
  return undefined;
}

export function messageToEvent(
  account: string,
  ownId: string,
  ownAliases: ReadonlySet<string>,
  conversation: InstagramConversation,
  message: InstagramMessage,
  observedAt?: string
): InstagramEvent | undefined {
  const from = message.from;
  const peers = conversation.participants?.data?.filter(p => p.id && !ownAliases.has(p.id));
  const peer = peers?.length === 1 ? peers[0] : undefined;
  if (!from?.id || !peer?.id || !message.id) return undefined;
  const outbound = ownAliases.has(from.id);
  if (!outbound && from.id !== peer.id) return undefined;
  const attachments = message.attachments;
  const attachment = (Array.isArray(attachments) ? attachments : attachments?.data)?.[0];
  const preview =
    !message.message && !message.text && attachment
      ? instagramAttachmentPreview(graphAttachmentType(attachment))
      : undefined;

  return {
    platform: 'instagram',
    account,
    eventType: 'dm',
    direction: outbound ? 'OUTBOUND' : 'INBOUND',
    senderId: outbound ? ownId : peer.id,
    senderUsername: from.username,
    peerId: peer.id,
    peerUsername: peer.username || (outbound ? undefined : from.username),
    peerAvatarUrl: peer.profile_picture_url,
    peerAvatarObservedAt: peer.profile_picture_url ? observedAt : undefined,
    conversationId: dmConversationId(peer.id, ownId),
    providerConversationId: conversation.id,
    messageId: message.id,
    text: message.message || message.text || preview || '',
    attachmentPreview: Boolean(preview),
    timestamp: message.created_time || conversation.updated_time || new Date().toISOString(),
  };
}

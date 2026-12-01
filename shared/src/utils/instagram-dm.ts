const attachmentLabels: ReadonlyMap<string, string> = new Map([
  ['attachment', '📎 Adjunto'],
  ['image', '📷 Foto'],
  ['audio', '🎵 Audio'],
  ['video', '🎬 Vídeo'],
  ['file', '📎 Archivo'],
  ['share', '↗️ Contenido compartido'],
  ['story', '📖 Historia'],
  ['story_mention', '📖 Mención en una historia'],
  ['reel', '🎬 Reel'],
  ['ig_reel', '🎬 Reel'],
  ['post', '📄 Post'],
  ['product_item', '🛍️ Producto'],
  ['coupon', '🎟️ Cupón'],
  ['template', '💬 Plantilla'],
  ['fallback', '📩 Mensaje con enlace'],
  ['unsupported', '📩 Mensaje no compatible'],
  ['unsupported_type', '📩 Mensaje no compatible'],
]);

export function instagramAttachmentPreview(type: unknown): string {
  if (typeof type !== 'string' || !/^[a-z0-9_]{1,64}$/.test(type)) return '📎 Adjunto';
  return attachmentLabels.get(type) ?? `📩 Mensaje (${type})`;
}

/** Match the peer-first key used for existing inbound DM rows. */
export function dmConversationId(peerId: string, ownId: string): string | undefined {
  return peerId && ownId ? `${peerId}-${ownId}` : undefined;
}

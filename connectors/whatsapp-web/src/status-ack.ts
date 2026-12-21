import type { BinaryNode, WASocket } from '@whiskeysockets/baileys';

type StatusSocket = Pick<WASocket, 'ws' | 'sendMessageAck'>;

export function bindStatusAcks(
  socket: StatusSocket,
  isCurrent: () => boolean,
  warn: (message: string) => void
): void {
  // Baileys rc13 handles status@broadcast messages but does not ack the
  // separate top-level status stanza (WhiskeySockets/Baileys#2858).
  socket.ws.on('CB:status', (node: BinaryNode) => {
    if (!isCurrent() || node.tag !== 'status' || !node.attrs.id || !node.attrs.from) return;
    void socket.sendMessageAck(node).catch(() => warn('WhatsApp status acknowledgement failed'));
  });
}

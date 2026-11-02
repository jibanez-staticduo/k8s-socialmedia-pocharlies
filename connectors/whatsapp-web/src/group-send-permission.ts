import type { GroupMetadata } from '@whiskeysockets/baileys';
import { ownParticipant } from './group-management';
import { MessageMutationError } from './message-mutations';

/** Fresh provider permission for creating visible chat messages, excluding votes and responses. */
export interface ChatSendPermission {
  chatId: string;
  isGroup: boolean;
  canSend: boolean;
  reason: 'allowed' | 'admins_only' | 'metadata_unavailable';
  announcementOnly: boolean | null;
  ownRole: 'admin' | 'superadmin' | 'member' | null;
}

/** A preflight refusal: no provider send or idempotency claim has occurred. */
export class GroupSendPermissionError extends MessageMutationError {
  constructor(readonly permission: ChatSendPermission) {
    super(
      permission.reason === 'admins_only'
        ? 'Only group admins can send messages to this group'
        : 'Group sending permission could not be verified; try again when metadata is available',
      permission.reason === 'admins_only' ? 403 : 503,
      permission.reason === 'admins_only'
        ? 'group_send_forbidden'
        : 'group_send_permission_unavailable'
    );
  }
}

export function groupSendPermission(
  chatId: string,
  meta: GroupMetadata | null,
  ownIds: Iterable<string>
): ChatSendPermission {
  const unknown: ChatSendPermission = {
    chatId,
    isGroup: true,
    canSend: false,
    reason: 'metadata_unavailable',
    announcementOnly: null,
    ownRole: null,
  };
  if (!meta || !Array.isArray(meta.participants)) return unknown;
  const own = ownParticipant(meta, ownIds);
  const role =
    own?.admin === 'admin' || own?.admin === 'superadmin' ? own.admin : own ? 'member' : null;
  const announcementOnly = meta.announce === true;
  if (announcementOnly && !own) return { ...unknown, announcementOnly };
  const allowed = !announcementOnly || role === 'admin' || role === 'superadmin';
  return {
    chatId,
    isGroup: true,
    canSend: allowed,
    reason: allowed ? 'allowed' : 'admins_only',
    announcementOnly,
    ownRole: role,
  };
}

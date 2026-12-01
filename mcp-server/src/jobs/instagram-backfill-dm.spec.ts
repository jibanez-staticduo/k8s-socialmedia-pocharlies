import { messageToEvent } from './instagram-backfill-dm';

const ownId = '20';
const ownAliases = new Set([ownId, 'old-own']);
const conversation = {
  id: 'graph-thread',
  participants: {
    data: [
      { id: 'old-own', username: 'self', profile_picture_url: 'https://cdninstagram.com/own.jpg' },
      { id: '10', username: 'peer', profile_picture_url: 'https://cdninstagram.com/peer.jpg' },
    ],
  },
};

it('uses the same canonical peer and photo for inbound and outbound backfill', () => {
  const inbound = messageToEvent('shop', ownId, ownAliases, conversation, {
    id: 'in',
    from: { id: '10' },
    attachments: { data: [{ image_data: {} }] },
  });
  const outbound = messageToEvent('shop', ownId, ownAliases, conversation, {
    id: 'out',
    from: { id: 'old-own' },
    attachments: [{ type: 'ig_reel' }],
  });
  for (const event of [inbound, outbound]) {
    expect(event).toMatchObject({
      conversationId: '10-20',
      providerConversationId: 'graph-thread',
      peerId: '10',
      peerUsername: 'peer',
      peerAvatarUrl: 'https://cdninstagram.com/peer.jpg',
      attachmentPreview: true,
    });
  }
  expect(inbound).toMatchObject({ senderId: '10', direction: 'INBOUND', text: '📷 Foto' });
  expect(outbound).toMatchObject({ senderId: '20', direction: 'OUTBOUND', text: '🎬 Reel' });
});

it('preserves user text and skips messages whose sender cannot be matched to the thread', () => {
  expect(
    messageToEvent('shop', ownId, ownAliases, conversation, {
      id: 'hello',
      from: { id: '10' },
      message: '[image]',
      attachments: [{ type: 'image' }],
    })
  ).toMatchObject({ attachmentPreview: false, text: '[image]' });
  expect(
    messageToEvent('shop', ownId, ownAliases, conversation, {
      id: 'unknown',
      from: { id: '999' },
    })
  ).toBeUndefined();
});

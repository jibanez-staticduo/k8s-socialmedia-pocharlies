import { getBinaryNodeChild, getBinaryNodeChildren, type WASocket } from '@whiskeysockets/baileys';
import {
  decodePatches,
  decodeSyncdSnapshot,
  extractSyncdPatches,
  isMissingKeyError,
  newLTHashState,
} from '@whiskeysockets/baileys/lib/Utils/chat-utils.js';

type ArchiveSocket = Pick<WASocket, 'query' | 'authState'>;
type SnapshotDeps = {
  extract: typeof extractSyncdPatches;
  decode: typeof decodeSyncdSnapshot;
  decodePatches: typeof decodePatches;
};

const defaultDeps: SnapshotDeps = {
  extract: extractSyncdPatches,
  decode: decodeSyncdSnapshot,
  decodePatches,
};

const collectionName = 'regular_low';
const maxPages = 16;

function incomplete(reason: string): Error {
  return new Error(`Complete WhatsApp archive snapshot is unavailable (${reason})`);
}

function readVersion(version: unknown): number {
  const parsed = Number(version);
  if (version == null || !Number.isSafeInteger(parsed) || parsed < 0) {
    throw incomplete('invalid app-state version');
  }
  return parsed;
}

export async function readArchiveSnapshot(
  socket: ArchiveSocket,
  deps: SnapshotDeps = defaultDeps
): Promise<{
  version: number;
  records: number;
  states: Map<string, boolean>;
  pinnedStates: Map<string, boolean>;
}> {
  try {
    return await fetchArchiveSnapshot(socket, deps);
  } catch (error) {
    if (isMissingKeyError(error)) throw incomplete('missing app-state key');
    throw error;
  }
}

async function fetchArchiveSnapshot(socket: ArchiveSocket, deps: SnapshotDeps) {
  // A version-zero snapshot reads the current archive state without changing
  // the linked device's saved app-state versions or replaying its events.
  const getKey = async (id: string) =>
    (await socket.authState.keys.get('app-state-sync-key', [id]))[id];
  let state = newLTHashState();
  const states = new Map<string, boolean>();
  const pinnedStates = new Map<string, boolean>();
  let records = 0;
  let more = true;
  const strictLogger = {
    trace() {},
    debug() {},
    warn() {
      throw incomplete('app-state integrity verification failed');
    },
  };
  for (let page = 0; page < maxPages && more; page++) {
    const response = await socket.query(
      {
        tag: 'iq',
        attrs: { to: 's.whatsapp.net', xmlns: 'w:sync:app:state', type: 'set' },
        content: [
          {
            tag: 'sync',
            attrs: {},
            content: [
              {
                tag: 'collection',
                attrs: {
                  name: collectionName,
                  version: String(state.version),
                  return_snapshot: page === 0 ? 'true' : 'false',
                },
              },
            ],
          },
        ],
      },
      60_000
    );
    const rawCollections = getBinaryNodeChildren(getBinaryNodeChild(response, 'sync'), 'collection')
      .filter(node => node.attrs.name === collectionName);
    if (rawCollections.length > 1) throw incomplete('provider returned duplicate collections');
    const rawCollection = rawCollections[0];
    if (rawCollection?.attrs.type === 'error' || getBinaryNodeChild(rawCollection, 'error')) {
      throw incomplete('provider rejected the collection');
    }
    const rawPatches = getBinaryNodeChildren(
      getBinaryNodeChild(rawCollection, 'patches') ?? rawCollection,
      'patch'
    );
    const collection = (await deps.extract(response, {}))[collectionName];
    if (!collection) throw incomplete('provider omitted the collection');
    if (rawPatches.length && rawPatches.length !== collection.patches.length) {
      throw incomplete('provider patch payload was missing');
    }
    // Providers can return a delta chain in place of a snapshot. Starting at
    // zero is safe only when the response proves continuity from patch one.
    if (page === 0 && !collection.snapshot && !collection.patches.length) {
      throw incomplete('provider omitted the initial snapshot and patches');
    }
    const mutations = [];
    if (collection.snapshot) {
      if (page !== 0) throw incomplete('snapshot arrived after the first page');
      const snapshotRecords = collection.snapshot.records;
      if (!Array.isArray(snapshotRecords)) throw incomplete('snapshot has no record list');
      const snapshotVersion = readVersion(collection.snapshot.version?.version);
      const decoded = await deps.decode(
        collectionName,
        collection.snapshot,
        getKey,
        undefined,
        true,
        strictLogger as any
      );
      const snapshotMutations = Object.values(decoded.mutationMap);
      if (
        snapshotVersion !== decoded.state.version ||
        Object.keys(decoded.state.indexValueMap).length !== snapshotRecords.length ||
        snapshotMutations.length !== snapshotRecords.length
      ) {
        throw incomplete('snapshot records were omitted by the decoder');
      }
      state = decoded.state;
      mutations.push(...snapshotMutations);
    }
    // Validate every advertised patch. The decoder can skip a patch and still
    // return its version, so comparing only the last version misses gaps.
    for (const patch of collection.patches) {
      const version = readVersion(patch.version?.version);
      if (version !== state.version + 1) throw incomplete('non-contiguous patch versions');
      const expectedMutations = patch.mutations?.length ?? 0;
      const decoded = await deps.decodePatches(
        collectionName,
        [patch],
        state,
        getKey,
        {},
        undefined,
        strictLogger as any,
        true
      );
      if (decoded.state.version !== version) {
        throw incomplete('patch decoder did not reach the advertised version');
      }
      const patchMutations = Object.values(decoded.mutationMap);
      if (!patch.externalMutations && patchMutations.length !== expectedMutations) {
        throw incomplete('patch records were omitted by the decoder');
      }
      state = decoded.state;
      mutations.push(...patchMutations);
    }
    if (collection.hasMorePatches && page > 0 && !collection.patches.length) {
      throw incomplete('patch pagination stalled');
    }
    for (const mutation of mutations) {
      const [type, jid] = mutation.index;
      const action = mutation.syncAction.value?.archiveChatAction;
      const pin = mutation.syncAction.value?.pinAction;
      const isArchive = action != null || type === 'archive' || type === 'unarchive';
      if (!isArchive && type !== 'pin_v1') continue;
      if (jid === 'status@broadcast') continue;
      if (typeof jid !== 'string' || !/@(?:g\.us|s\.whatsapp\.net|c\.us|lid)$/.test(jid)) {
        throw incomplete('archive or pin record has an unsupported chat ID');
      }
      if (typeof action?.archived === 'boolean') states.set(jid, action.archived);
      else if (type === 'archive' || type === 'unarchive') states.set(jid, type === 'archive');
      else if (isArchive) throw incomplete('archive record has no state');
      if (type === 'pin_v1') {
        if (typeof pin?.pinned !== 'boolean') throw incomplete('pin record has no state');
        pinnedStates.set(jid, pin.pinned);
      }
    }
    records += mutations.length;
    more = collection.hasMorePatches;
  }
  if (more) throw incomplete('patch page limit exceeded');
  return { version: state.version, records, states, pinnedStates };
}

export async function readCurrentArchiveSnapshot(
  socket: ArchiveSocket,
  currentSocket: () => ArchiveSocket | null,
  deps: SnapshotDeps = defaultDeps
): ReturnType<typeof readArchiveSnapshot> {
  const snapshot = await readArchiveSnapshot(socket, deps);
  if (currentSocket() !== socket) throw new Error('WhatsApp socket changed during archive snapshot');
  return snapshot;
}

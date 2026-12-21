import {
  getBinaryNodeChild,
  getBinaryNodeChildren,
  type WASocket,
} from '@whiskeysockets/baileys';
import { normalizeArchiveChatId } from './archive-jid';
import {
  decodePatches,
  decodeSyncdPatch,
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
  decodePatch: typeof decodeSyncdPatch;
};

const defaultDeps: SnapshotDeps = {
  extract: extractSyncdPatches,
  decode: decodeSyncdSnapshot,
  decodePatches,
  decodePatch: decodeSyncdPatch,
};

const collectionName = 'regular_low';
const maxPages = 16;

class ArchiveSnapshotUnavailable extends Error {
  constructor(readonly reason: string, readonly failedVerificationVersion?: number) {
    super(`Complete WhatsApp archive snapshot is unavailable (${reason})`);
  }
}

function retryFailureReason(error: unknown): string {
  if (error instanceof ArchiveSnapshotUnavailable) return error.reason;
  if (isMissingKeyError(error)) return 'missing app-state key';
  return 'provider request or decoder failed';
}

function incomplete(reason: string): ArchiveSnapshotUnavailable {
  return new ArchiveSnapshotUnavailable(reason);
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
  deps: SnapshotDeps = defaultDeps,
  assertCurrent: () => void = () => {}
): Promise<{
  version: number;
  records: number;
  states: Map<string, boolean>;
  pinnedStates: Map<string, boolean>;
}> {
  try {
    return await fetchArchiveSnapshot(socket, deps, assertCurrent, 0, true);
  } catch (error) {
    if (isMissingKeyError(error)) throw incomplete('missing app-state key');
    if (
      !(error instanceof ArchiveSnapshotUnavailable) ||
      error.failedVerificationVersion === undefined
    ) {
      throw error;
    }

    // Ask for another complete view using Baileys' force-snapshot request
    // from the saved version. The saved version selects the provider request
    // only: its local hash and its contents cannot prove a complete snapshot.
    assertCurrent();
    const saved = await socket.authState.keys.get('app-state-sync-version', [collectionName]);
    const savedVersion = saved[collectionName]?.version;
    const version =
      typeof savedVersion === 'number' && Number.isSafeInteger(savedVersion) && savedVersion > 0
        ? savedVersion
        : 0;
    const minimumVersion = Math.max(version, error.failedVerificationVersion);
    const failures = [error.reason];
    if (version > 0) {
      try {
        return await fetchArchiveSnapshot(socket, deps, assertCurrent, version, true, minimumVersion);
      } catch (retryError) {
        assertCurrent();
        failures.push(`forced snapshot: ${retryFailureReason(retryError)}`);
      }
    }

    // A provider can also supply the full patch chain from zero. It must
    // start at one and reach the end with verification enabled on every patch.
    try {
      return await fetchArchiveSnapshot(socket, deps, assertCurrent, 0, false, minimumVersion);
    } catch (retryError) {
      assertCurrent();
      failures.push(`patches from zero: ${retryFailureReason(retryError)}`);
      throw incomplete(failures.join('; '));
    }
  }
}

async function fetchArchiveSnapshot(
  socket: ArchiveSocket,
  deps: SnapshotDeps,
  assertCurrent: () => void,
  requestVersion: number,
  requestSnapshot: boolean,
  minimumVersion = 0
) {
  // Every attempt builds its state from the provider response without
  // changing saved app-state versions or replaying events.
  const getKey = async (id: string) =>
    (await socket.authState.keys.get('app-state-sync-key', [id]))[id];
  let state = newLTHashState();
  const states = new Map<string, boolean>();
  const pinnedStates = new Map<string, boolean>();
  let records = 0;
  let more = true;
  let decodeWarning = false;
  const strictLogger = {
    trace() {},
    debug() {},
    warn() {
      decodeWarning = true;
    },
  };
  for (let page = 0; page < maxPages && more; page++) {
    assertCurrent();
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
                  version: String(page === 0 ? requestVersion : state.version),
                  return_snapshot: String(page === 0 && requestSnapshot),
                },
              },
            ],
          },
        ],
      },
      60_000
    );
    assertCurrent();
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
    if (page === 0 && requestVersion > 0 && !collection.snapshot) {
      throw incomplete('provider omitted the complete snapshot at the saved version');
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
      if (decodeWarning) {
        throw new ArchiveSnapshotUnavailable(
          `snapshot integrity verification failed at v${snapshotVersion}, decoded ${snapshotMutations.length} of ${snapshotRecords.length} records`,
          snapshotVersion
        );
      }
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
      const inlineMutations = patch.externalMutations ? undefined : (patch.mutations ?? []);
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
      if (decodeWarning) {
        throw new ArchiveSnapshotUnavailable(
          `patch integrity verification failed at v${version}`,
          version
        );
      }
      if (decoded.state.version !== version) {
        throw incomplete('patch decoder did not reach the advertised version');
      }
      const patchMutations = Object.values(decoded.mutationMap);
      if (inlineMutations && patchMutations.length !== inlineMutations.length) {
        // The map overwrites repeated action indices. Count the verified
        // decoder callbacks before deduplication to detect skipped records.
        let decodedRecords = 0;
        await deps.decodePatch(
          { ...patch, mutations: inlineMutations },
          collectionName,
          state,
          getKey,
          () => {
            decodedRecords++;
          },
          true
        );
        if (decodedRecords !== inlineMutations.length) {
          throw incomplete('patch records were omitted by the decoder');
        }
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
      const normalizedJid = normalizeArchiveChatId(jid);
      if (!normalizedJid) {
        throw incomplete('archive or pin record has an unsupported chat ID');
      }
      if (typeof action?.archived === 'boolean') states.set(normalizedJid, action.archived);
      else if (type === 'archive' || type === 'unarchive') states.set(normalizedJid, type === 'archive');
      else if (isArchive) throw incomplete('archive record has no state');
      if (type === 'pin_v1') {
        if (typeof pin?.pinned !== 'boolean') throw incomplete('pin record has no state');
        pinnedStates.set(normalizedJid, pin.pinned);
      }
    }
    records += mutations.length;
    more = collection.hasMorePatches;
  }
  if (more) throw incomplete('patch page limit exceeded');
  if (state.version < minimumVersion) throw incomplete('provider returned an older collection');
  return { version: state.version, records, states, pinnedStates };
}

export async function readCurrentArchiveSnapshot(
  socket: ArchiveSocket,
  currentSocket: () => ArchiveSocket | null,
  deps: SnapshotDeps = defaultDeps
): ReturnType<typeof readArchiveSnapshot> {
  const assertCurrent = () => {
    if (currentSocket() !== socket) throw new Error('WhatsApp socket changed during archive snapshot');
  };
  const snapshot = await readArchiveSnapshot(socket, deps, assertCurrent);
  assertCurrent();
  return snapshot;
}

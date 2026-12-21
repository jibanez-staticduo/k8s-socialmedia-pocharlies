import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readArchiveSnapshot, readCurrentArchiveSnapshot } from './archive-snapshot';

function snapshot(version: number, records = 0) {
  return { version: { version }, records: Array.from({ length: records }, () => ({})) };
}

function state(version: number, records = 0) {
  return { version, indexValueMap: Object.fromEntries(Array.from({ length: records }, (_, i) => [i, {}])) };
}

test('archive bootstrap requests a read-only snapshot and keeps current archive decisions', async () => {
  let request: any;
  let setCalled = false;
  const socket = {
    query: async (node: any) => { request = node; return {} as any; },
    authState: { keys: {
      get: async () => ({}),
      set: async () => { setCalled = true; },
    } },
  } as unknown as Parameters<typeof readArchiveSnapshot>[0];
  const deps = {
    extract: async () => ({ regular_low: { snapshot: snapshot(42, 5), patches: [], hasMorePatches: false } }),
    decode: async () => ({ state: state(42, 5), mutationMap: {
      first: { index: ['archive', '123@g.us'], syncAction: { value: { archiveChatAction: { archived: true } } } },
      second: { index: ['archive', '456@s.whatsapp.net'], syncAction: { value: { archiveChatAction: { archived: false } } } },
      ignored: { index: ['archive', 'status@broadcast'], syncAction: { value: { archiveChatAction: { archived: true } } } },
      pinned: { index: ['pin_v1', '789@s.whatsapp.net'], syncAction: { value: { pinAction: { pinned: true } } } },
      unpinned: { index: ['pin_v1', '987@g.us'], syncAction: { value: { pinAction: { pinned: false } } } },
    } }),
  } as unknown as Parameters<typeof readArchiveSnapshot>[1];

  const result = await readArchiveSnapshot(socket, deps);
  assert.deepEqual(request.content[0].content[0].attrs, {
    name: 'regular_low', version: '0', return_snapshot: 'true',
  });
  assert.deepEqual([...result.states], [
    ['123@g.us', true], ['456@s.whatsapp.net', false],
  ]);
  assert.deepEqual([...result.pinnedStates], [
    ['789@s.whatsapp.net', true], ['987@g.us', false],
  ]);
  assert.equal(result.records, 5);
  assert.equal(setCalled, false);
});

test('archive bootstrap refuses partial snapshots', async () => {
  let requests = 0;
  const socket = {
    query: async () => { requests++; return {} as any; },
    authState: { keys: { get: async () => ({}) } },
  } as unknown as Parameters<typeof readArchiveSnapshot>[0];
  const deps = {
    extract: async () => ({ regular_low: {
      snapshot: requests === 1 ? snapshot(1) : undefined,
      patches: requests === 1 ? [] : [{ version: { version: requests }, mutations: [] }],
      hasMorePatches: true,
    } }),
    decode: async () => ({ state: state(1), mutationMap: {} }),
    decodePatches: async () => ({ state: state(requests), mutationMap: {} }),
  } as unknown as Parameters<typeof readArchiveSnapshot>[1];
  await assert.rejects(readArchiveSnapshot(socket, deps), /Complete WhatsApp archive snapshot is unavailable/);
  assert.equal(requests, 16);
});

test('later archive patch overrides the snapshot state', async () => {
  let requests = 0;
  const socket = {
    query: async () => { requests++; return {} as any; },
    authState: { keys: { get: async () => ({}) } },
  } as unknown as Parameters<typeof readArchiveSnapshot>[0];
  const deps = {
    extract: async () => ({ regular_low: requests === 1
      ? { snapshot: snapshot(10, 1), patches: [], hasMorePatches: true }
      : { patches: [{ version: { version: 11 }, mutations: [{}] }], hasMorePatches: false } }),
    decode: async () => ({ state: state(10, 1), mutationMap: {
      archived: { index: ['archive', '123@g.us'], syncAction: { value: { archiveChatAction: { archived: true } } } },
    } }),
    decodePatches: async () => ({ state: { version: 11 }, mutationMap: {
      unarchived: { index: ['unarchive', '123@g.us'], syncAction: { value: { archiveChatAction: { archived: false } } } },
    } }),
  } as unknown as Parameters<typeof readArchiveSnapshot>[1];
  const result = await readArchiveSnapshot(socket, deps);
  assert.equal(requests, 2);
  assert.equal(result.version, 11);
  assert.equal(result.states.get('123@g.us'), false);
});

test('rejects a snapshot whose decoder skipped records', async () => {
  const socket = {
    query: async () => ({} as any),
    authState: { keys: { get: async () => ({}) } },
  } as unknown as Parameters<typeof readArchiveSnapshot>[0];
  const deps = {
    extract: async () => ({ regular_low: {
      snapshot: snapshot(1, 2), patches: [], hasMorePatches: false,
    } }),
    decode: async () => ({ state: { version: 1, indexValueMap: { one: {} } }, mutationMap: {} }),
  } as unknown as Parameters<typeof readArchiveSnapshot>[1];
  await assert.rejects(readArchiveSnapshot(socket, deps), /Complete WhatsApp archive snapshot is unavailable/);
});

test('rejects a snapshot after decoder reports a MAC warning', async () => {
  const socket = {
    query: async () => ({} as any),
    authState: { keys: { get: async () => ({}) } },
  } as unknown as Parameters<typeof readArchiveSnapshot>[0];
  const deps = {
    extract: async () => ({ regular_low: { snapshot: snapshot(1), patches: [], hasMorePatches: false } }),
    decode: async (_name: unknown, _snapshot: unknown, _key: unknown, _min: unknown,
      _verify: unknown, logger: { warn: () => void }) => {
      logger.warn();
      return { state: { version: 1 }, mutationMap: {} };
    },
  } as unknown as Parameters<typeof readArchiveSnapshot>[1];
  await assert.rejects(readArchiveSnapshot(socket, deps), /Complete WhatsApp archive snapshot is unavailable/);
});

test('refuses to persist a snapshot read from a replaced socket', async () => {
  const replacement = {} as Parameters<typeof readCurrentArchiveSnapshot>[0];
  let current: Parameters<typeof readCurrentArchiveSnapshot>[0] | null = null;
  const original = {
    query: async () => {
      current = replacement;
      return {} as any;
    },
    authState: { keys: { get: async () => ({}) } },
  } as unknown as Parameters<typeof readCurrentArchiveSnapshot>[0];
  current = original;
  const deps = {
    extract: async () => ({ regular_low: { snapshot: snapshot(1), patches: [], hasMorePatches: false } }),
    decode: async () => ({ state: state(1), mutationMap: {} }),
  } as unknown as Parameters<typeof readCurrentArchiveSnapshot>[2];
  await assert.rejects(readCurrentArchiveSnapshot(original, () => current, deps),
    /WhatsApp socket changed during archive snapshot/);
});

test('accepts a complete patch-only response and applies the last archive decision', async () => {
  const socket = {
    query: async () => ({} as any),
    authState: { keys: { get: async () => ({}) } },
  } as unknown as Parameters<typeof readArchiveSnapshot>[0];
  const deps = {
    extract: async () => ({
      regular_low: {
        patches: [1, 2].map(version => ({ version: { version }, mutations: [{}] })),
        hasMorePatches: false,
      },
    }),
    decodePatches: async (_name: unknown, [patch]: { version: { version: number } }[]) => {
      const { version } = patch.version;
      return {
        state: state(version),
        mutationMap: {
          record: {
            index: ['archive', '123@g.us'],
            syncAction: { value: { archiveChatAction: { archived: version === 1 } } },
          },
        },
      };
    },
  } as unknown as Parameters<typeof readArchiveSnapshot>[1];
  const result = await readArchiveSnapshot(socket, deps);
  assert.equal(result.version, 2);
  assert.equal(result.records, 2);
  assert.equal(result.states.get('123@g.us'), false);
});

test('rejects a partial patch chain even when the final version looks valid', async () => {
  const socket = {
    query: async () => ({} as any),
    authState: { keys: { get: async () => ({}) } },
  } as unknown as Parameters<typeof readArchiveSnapshot>[0];
  const deps = {
    extract: async () => ({
      regular_low: { patches: [{ version: { version: 3 } }], hasMorePatches: false },
    }),
    decodePatches: () => assert.fail('the discontinuous patch must not reach the decoder'),
  } as unknown as Parameters<typeof readArchiveSnapshot>[1];
  await assert.rejects(readArchiveSnapshot(socket, deps), /non-contiguous patch versions/);
});

test('does not expose app-state key IDs when a snapshot cannot be read', async () => {
  const socket = {
    query: async () => ({} as any),
    authState: { keys: { get: async () => ({}) } },
  } as unknown as Parameters<typeof readArchiveSnapshot>[0];
  const deps = {
    extract: async () => ({
      regular_low: { snapshot: snapshot(1), patches: [], hasMorePatches: false },
    }),
    decode: async () => {
      throw Object.assign(new Error('failed to find key "example-id"'), {
        data: { isMissingKey: true },
      });
    },
  } as unknown as Parameters<typeof readArchiveSnapshot>[1];
  await assert.rejects(readArchiveSnapshot(socket, deps), {
    message: 'Complete WhatsApp archive snapshot is unavailable (missing app-state key)',
  });
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeArchiveChatId } from './archive-jid';
import { readArchiveSnapshot, readCurrentArchiveSnapshot } from './archive-snapshot';

function snapshot(version: number, records = 0) {
  return { version: { version }, records: Array.from({ length: records }, () => ({})) };
}

function state(version: number, records = 0) {
  return { version, indexValueMap: Object.fromEntries(Array.from({ length: records }, (_, i) => [i, {}])) };
}

test('normalizes Baileys archive and pin JIDs while rejecting unrelated servers', () => {
  assert.equal(normalizeArchiveChatId('12345:2@c.us'), '12345@s.whatsapp.net');
  assert.equal(normalizeArchiveChatId('123456789012345:7@lid'), '123456789012345@lid');
  assert.equal(normalizeArchiveChatId('123-456@g.us'), '123-456@g.us');
  assert.equal(normalizeArchiveChatId('123456@newsletter'), null);
  assert.equal(normalizeArchiveChatId('123456@broadcast'), '123456@broadcast');
  assert.equal(normalizeArchiveChatId('123456@bot'), '123456@bot');
  assert.equal(normalizeArchiveChatId('123456@hosted'), null);
  assert.equal(normalizeArchiveChatId('123456@hosted.lid'), null);
  assert.equal(normalizeArchiveChatId('status@broadcast'), null);
  assert.equal(normalizeArchiveChatId('123456@call'), null);
  assert.equal(normalizeArchiveChatId('personal:123456@lid'), null);
  assert.equal(normalizeArchiveChatId('123456:bogus@lid'), null);
  assert.equal(normalizeArchiveChatId('123456@bot\n'), null);
  assert.equal(normalizeArchiveChatId('not-a-jid'), null);
});

test('normalizes device-qualified archive and pin records without mixing IDs', async () => {
  const socket = {
    query: async () => ({} as any),
    authState: { keys: { get: async () => ({}) } },
  } as unknown as Parameters<typeof readArchiveSnapshot>[0];
  const deps = {
    extract: async () => ({ regular_low: { snapshot: snapshot(1, 4), patches: [], hasMorePatches: false } }),
    decode: async () => ({ state: state(1, 4), mutationMap: {
      pn: { index: ['archive', '12345:2@c.us'], syncAction: { value: { archiveChatAction: { archived: true } } } },
      lid: { index: ['pin_v1', '123456789012345:7@lid'], syncAction: { value: { pinAction: { pinned: true } } } },
      bot: { index: ['pin_v1', '123456@bot'], syncAction: { value: { pinAction: { pinned: true } } } },
      broadcast: { index: ['archive', '123456@broadcast'], syncAction: { value: { archiveChatAction: { archived: false } } } },
    } }),
  } as unknown as Parameters<typeof readArchiveSnapshot>[1];
  const result = await readArchiveSnapshot(socket, deps);
  assert.deepEqual([...result.states], [['12345@s.whatsapp.net', true], ['123456@broadcast', false]]);
  assert.deepEqual([...result.pinnedStates], [
    ['123456789012345@lid', true],
    ['123456@bot', true],
  ]);
});

test('rejects invalid archive and pin JIDs while retaining the integrity gate', async () => {
  const socket = {
    query: async () => ({} as any),
    authState: { keys: { get: async () => ({}) } },
  } as unknown as Parameters<typeof readArchiveSnapshot>[0];
  const deps = {
    extract: async () => ({ regular_low: { snapshot: snapshot(1, 1), patches: [], hasMorePatches: false } }),
    decode: async () => ({ state: state(1, 1), mutationMap: {
      invalid: { index: ['pin_v1', '123456@call'], syncAction: { value: { pinAction: { pinned: true } } } },
    } }),
  } as unknown as Parameters<typeof readArchiveSnapshot>[1];
  await assert.rejects(readArchiveSnapshot(socket, deps), /unsupported chat ID/);
});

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

test('distinguishes duplicate patch indices from omitted records', async () => {
  let decodedRecords = 2;
  const mutation = {
    index: ['archive', '123@g.us'],
    syncAction: { value: { archiveChatAction: { archived: true } } },
  };
  const socket = {
    query: async () => ({} as any),
    authState: { keys: { get: async () => ({}) } },
  } as unknown as Parameters<typeof readArchiveSnapshot>[0];
  const deps = {
    extract: async () => ({
      regular_low: {
        patches: [{ version: { version: 1 }, mutations: [{}, {}] }],
        hasMorePatches: false,
      },
    }),
    decodePatches: async () => ({
      state: state(1),
      mutationMap: { sameIndex: mutation },
    }),
    decodePatch: async (
      patch: { mutations: unknown[] }, _name: unknown, _state: unknown, _key: unknown,
      onMutation: (value: typeof mutation) => void, verify: boolean
    ) => {
      assert.equal(patch.mutations.length, 2);
      assert.equal(verify, true);
      for (let i = 0; i < decodedRecords; i++) onMutation(mutation);
      return { hash: Buffer.alloc(128), indexValueMap: {} };
    },
  } as unknown as Parameters<typeof readArchiveSnapshot>[1];
  const result = await readArchiveSnapshot(socket, deps);
  assert.equal(result.version, 1);
  assert.equal(result.states.get('123@g.us'), true);

  decodedRecords = 1;
  await assert.rejects(readArchiveSnapshot(socket, deps), /patch records were omitted by the decoder/);
});

test('rejects patch decoder warnings even when the advertised version was reached', async () => {
  const socket = {
    query: async () => ({} as any),
    authState: { keys: { get: async () => ({}) } },
  } as unknown as Parameters<typeof readArchiveSnapshot>[0];
  const deps = {
    extract: async () => ({
      regular_low: {
        patches: [{ version: { version: 1 }, mutations: [{}, {}] }],
        hasMorePatches: false,
      },
    }),
    decodePatches: async (_name: unknown, _patches: unknown, _state: unknown,
      _key: unknown, _options: unknown, _minimum: unknown, logger: { warn: () => void },
      verify: boolean) => {
      assert.equal(verify, true);
      logger.warn();
      return { state: state(1), mutationMap: {} };
    },
  } as unknown as Parameters<typeof readArchiveSnapshot>[1];
  await assert.rejects(readArchiveSnapshot(socket, deps), /patch integrity verification failed at v1/);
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

test('recovers with a verified full snapshot requested from the saved version', async () => {
  const requests: any[] = [];
  const socket = {
    query: async (node: any) => {
      requests.push(node);
      return {} as any;
    },
    authState: { keys: {
      get: async (type: string) =>
        type === 'app-state-sync-version'
          ? { regular_low: { version: 42 } }
          : {},
    } },
  } as unknown as Parameters<typeof readArchiveSnapshot>[0];
  let decodeCalls = 0;
  const deps = {
    extract: async () => ({
      regular_low: { snapshot: snapshot(42), patches: [], hasMorePatches: false },
    }),
    decode: async (
      _name: string, _snapshot: unknown, _key: unknown, _minimum: unknown,
      verify: boolean, logger: { warn: () => void }
    ) => {
      assert.equal(verify, true);
      decodeCalls += 1;
      if (decodeCalls === 1) logger.warn();
      return { state: state(42), mutationMap: {} };
    },
  } as unknown as Parameters<typeof readArchiveSnapshot>[1];
  const result = await readArchiveSnapshot(socket, deps);
  assert.equal(result.version, 42);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].content[0].content[0].attrs.return_snapshot, 'true');
  assert.deepEqual(requests[1].content[0].content[0].attrs, {
    name: 'regular_low', version: '42', return_snapshot: 'true',
  });
});

test('refuses retries that omit a full snapshot or end below the rejected version', async () => {
  const requests: { version: string; return_snapshot: string }[] = [];
  const socket = {
    query: async (node: any) => {
      requests.push(node.content[0].content[0].attrs);
      return {};
    },
    authState: { keys: { get: async () => ({ regular_low: { version: 3 } }) } },
  } as unknown as Parameters<typeof readArchiveSnapshot>[0];
  const deps = {
    extract: async () => ({
      regular_low: {
        snapshot: requests.length === 1 ? snapshot(4, 1) : undefined,
        patches: requests.length > 1 ? [{ version: { version: 1 }, mutations: [] }] : [],
        hasMorePatches: false,
      },
    }),
    decode: async (
      _name: string, _snapshot: unknown, _key: unknown, _minimum: unknown,
      verify: boolean, logger: { warn: () => void }
    ) => {
      assert.equal(verify, true);
      logger.warn();
      return { state: state(4), mutationMap: {} };
    },
    decodePatches: async (
      _name: string, _patches: unknown, initial: { version: number },
      _key: unknown, _options: unknown, _minimum: unknown, _logger: unknown, verify: boolean
    ) => {
      assert.equal(verify, true);
      assert.equal(initial.version, 0);
      return { state: state(1), mutationMap: {} };
    },
  } as unknown as Parameters<typeof readArchiveSnapshot>[1];
  await assert.rejects(readArchiveSnapshot(socket, deps), {
    message: 'Complete WhatsApp archive snapshot is unavailable (snapshot integrity verification failed at v4, decoded 0 of 1 records; forced snapshot: provider omitted the complete snapshot at the saved version; patches from zero: provider returned an older collection)',
  });
  assert.deepEqual(requests.map(({ version, return_snapshot }) => [version, return_snapshot]), [
    ['0', 'true'], ['3', 'true'], ['0', 'false'],
  ]);
});

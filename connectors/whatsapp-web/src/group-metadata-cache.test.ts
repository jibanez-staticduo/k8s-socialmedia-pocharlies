import assert from 'node:assert/strict';
import test from 'node:test';
import { GroupMetadataCache } from './group-metadata-cache';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

test('permission/preflight bursts coalesce, reuse bounded data and refresh on expiry', async () => {
  let now = 0;
  const cache = new GroupMetadataCache<string>(30, () => now);
  const provider = deferred<string>();
  let calls = 0;
  const load = () => {
    calls++;
    return provider.promise;
  };
  const reads = Array.from({ length: 20 }, () => cache.get('group', 'socket', load));
  await Promise.resolve();
  assert.equal(calls, 1);
  provider.resolve('member');
  assert.deepEqual(await Promise.all(reads), Array(20).fill('member'));
  assert.equal(await cache.get('group', 'socket', load), 'member');
  now = 30;
  assert.equal(
    await cache.get('group', 'socket', async () => {
      calls++;
      return 'admin';
    }),
    'admin'
  );
  assert.equal(calls, 2);
});

test('participant invalidation rejects old results and cannot overwrite a new role read', async () => {
  const cache = new GroupMetadataCache<string>();
  const old = deferred<string>();
  const before = cache.get('group', 'socket', () => old.promise);
  cache.invalidate('group');
  assert.equal(await cache.get('group', 'socket', async () => 'member'), 'member');
  old.resolve('admin');
  await assert.rejects(before, /invalidated/);
  assert.equal(await cache.get('group', 'socket', async () => 'wrong'), 'member');
});

test('reconnect rejects stale results and clears cached roles and cooldown', async () => {
  const cache = new GroupMetadataCache<string>();
  const old = deferred<string>();
  const before = cache.get('group', 'socket1', () => old.promise);
  assert.equal(await cache.get('group', 'socket2', async () => 'member'), 'member');
  old.resolve('admin');
  await assert.rejects(before, /invalidated/);
  await assert.rejects(
    cache.get('other', 'socket2', async () => {
      throw new Error('rate-overlimit');
    })
  );
  assert.equal(await cache.get('other', 'socket3', async () => 'new'), 'new');
});

test('rate-limit uses account-wide exponential cooldown even for forced or invalidated reads; no automatic retries', async () => {
  let now = 0;
  let calls = 0;
  const cache = new GroupMetadataCache<string>(30, () => now);
  const load = async () => {
    calls++;
    throw new Error('rate-overlimit');
  };
  await assert.rejects(cache.get('group', 'socket', load));
  cache.invalidate('group');
  now = 29_999;
  await assert.rejects(cache.get('group', 'socket', load, true));
  await assert.rejects(cache.get('other', 'socket', load));
  assert.equal(calls, 1);
  now = 30_000;
  await assert.rejects(cache.get('group', 'socket', load));
  now = 89_999;
  await assert.rejects(cache.get('other', 'socket', load));
  assert.equal(calls, 2);
  now = 90_000;
  assert.equal(await cache.get('group', 'socket', async () => 'admin'), 'admin');
});

test('unavailable metadata fails closed briefly without replaying a failed lookup per read', async () => {
  let now = 0;
  let calls = 0;
  const cache = new GroupMetadataCache<string>(30, () => now);
  const load = async () => {
    calls++;
    throw new Error('unavailable');
  };
  for (let i = 0; i < 5; i++) await assert.rejects(cache.get('group', 'socket', load));
  assert.equal(calls, 1);
  now = 2_000;
  assert.equal(await cache.get('group', 'socket', async () => 'member'), 'member');
});

test('metadata entry count is bounded', async () => {
  const cache = new GroupMetadataCache<string>(30_000, Date.now, 2);
  for (const key of ['a', 'b', 'c']) cache.set(key, key, 'socket');
  assert.equal(await cache.get('a', 'socket', async () => 'refetched'), 'refetched');
});

test('rate limits still cool down after invalidation; unrelated pending success cannot reset backoff', async () => {
  let now = 0;
  const cache = new GroupMetadataCache<string>(30_000, () => now);
  const limited = deferred<string>();
  const successful = deferred<string>();
  const a = cache.get('a', 'socket', () => limited.promise);
  const b = cache.get('b', 'socket', () => successful.promise);
  cache.invalidate('a');
  limited.reject(new Error('rate-overlimit'));
  await assert.rejects(a);
  successful.resolve('member');
  await b;
  now = 30_000;
  await assert.rejects(
    cache.get('a', 'socket', async () => {
      throw new Error('rate-overlimit');
    })
  );
  now = 89_999;
  let called = false;
  await assert.rejects(
    cache.get('c', 'socket', async () => {
      called = true;
      return 'x';
    })
  );
  assert.equal(called, false);
});

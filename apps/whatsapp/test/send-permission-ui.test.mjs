import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const permissionSource = source.slice(source.indexOf('let sendPermission = null;'), source.indexOf('setInterval(() => { if (!document.hidden && state.chat)'));

function fixture() {
  const requests = [];
  let now = 1000;
  let controls = 0;
  const state = {account: 'alpha', chat: 'one@g.us', version: 1, sending: true, outgoing: new Map()};
  const sandbox = {
    state, Date: {now: () => now}, URLSearchParams, AbortSignal,
    node: () => ({setAttribute() {}}), $: () => ({before() {}}),
    context: () => ({account: state.account, chat: state.chat, version: state.version}),
    current: ctx => ctx.account === state.account && ctx.chat === state.chat && ctx.version === state.version,
    apiOnce: url => new Promise(resolve => requests.push({url, resolve})),
    outgoingKey: (account, chat) => `${account}:${chat}`, outgoingFor: () => [],
    persistOutbox() {}, cancelRecording() {}, cameraController: null, cancelAttachment() {},
    renderMessages() {}, updateControls: () => controls++, updatePollControls() {}, assistant: null,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${permissionSource}\nglobalThis.permissionUI = {refreshSendPermission, requireSendPermission, invalidateSendPermission, canSendToChat, permission: () => sendPermission, entries: permissionEntries};`, sandbox);
  return {...sandbox.permissionUI, state, requests, advance: ms => { now += ms; }, controls: () => controls,
    navigate(account, chat) { state.account = account; state.chat = chat; state.version++; }};
}
const allowed = {canSend: true, reason: 'allowed'};
const denied = {canSend: false, reason: 'admins_only'};
const unavailable = {canSend: false, reason: 'metadata_unavailable'};

test('permission bursts and repeated UI events share a bounded cache; writes revalidate', async () => {
  const h = fixture();
  const burst = Array.from({length: 50}, () => h.refreshSendPermission());
  assert.equal(h.requests.length, 1);
  h.requests[0].resolve(allowed);
  assert.ok((await Promise.all(burst)).every(result => result.canSend === true));
  h.advance(15000);
  await Promise.all(Array.from({length: 20}, () => h.refreshSendPermission()));
  assert.equal(h.requests.length, 1, 'polling, focus and live updates reuse recent UI data');
  const writes = [h.requireSendPermission('alpha', 'one@g.us'), h.requireSendPermission('alpha', 'one@g.us')];
  assert.equal(h.requests.length, 2, 'writes bypass settled UI data and share the fresh lookup');
  h.requests[1].resolve(denied);
  await Promise.all(writes.map(write => assert.rejects(write, {code: 'group_send_forbidden'})));
  assert.equal(h.canSendToChat(), false);
  h.advance(30000);
  const expired = h.refreshSendPermission();
  assert.equal(h.requests.length, 3);
  h.requests[2].resolve(allowed);
  assert.equal(await expired, allowed);
});

test('late permission results cannot change another chat or account', async () => {
  const h = fixture();
  const old = h.refreshSendPermission();
  h.navigate('beta', 'one@g.us');
  const active = h.refreshSendPermission();
  assert.equal(h.requests.length, 2);
  assert.match(h.requests[1].url, /account=beta/);
  h.requests[1].resolve(denied);
  assert.equal(await active, denied);
  const controls = h.controls();
  h.requests[0].resolve(allowed);
  await old;
  assert.equal(h.controls(), controls);
  assert.equal(h.permission().account, 'beta');
  assert.equal(h.canSendToChat(), false);
  h.navigate('alpha', 'two@g.us');
  assert.equal(h.canSendToChat(), false);
});

test('group mutations invalidate inflight results and the next lookup remains fail closed', async () => {
  const h = fixture();
  const old = h.refreshSendPermission();
  h.invalidateSendPermission('alpha', 'one@g.us');
  const replacement = h.refreshSendPermission();
  assert.equal(h.requests.length, 2);
  h.requests[0].resolve(allowed);
  assert.equal(await old, null);
  assert.equal(h.permission(), null);
  h.requests[1].resolve(denied);
  assert.equal(await replacement, denied);
  assert.equal(h.canSendToChat(), false);
});

test('metadata failures back off briefly without enabling sending', async () => {
  const h = fixture();
  const pending = h.refreshSendPermission();
  h.requests[0].resolve(unavailable);
  assert.equal(await pending, unavailable);
  h.advance(14999);
  assert.equal(await h.refreshSendPermission(), unavailable);
  assert.equal(h.requests.length, 1);
  h.advance(1);
  const retry = h.refreshSendPermission();
  assert.equal(h.requests.length, 2);
  h.requests[1].resolve(allowed);
  assert.equal(await retry, allowed);
});

test('expired permissions do not grant UI sends and fresh results supersede settled values', async () => {
  const h = fixture();
  const initial = h.refreshSendPermission();
  h.requests[0].resolve(allowed);
  await initial;
  assert.equal(h.canSendToChat(), true);
  h.advance(30000);
  assert.equal(h.canSendToChat(), false);
  const fresh = h.refreshSendPermission(undefined, {fresh: true});
  const ui = h.refreshSendPermission();
  assert.equal(h.requests.length, 2);
  h.requests[1].resolve(denied);
  assert.deepEqual(await Promise.all([fresh, ui]), [denied, denied]);
  assert.equal(h.permission().reason, 'admins_only');
});

test('settled cache stays bounded when navigating many groups', async () => {
  const h = fixture();
  for (let index = 0; index < 40; index++) {
    h.navigate('alpha', `${index}@g.us`);
    const pending = h.refreshSendPermission();
    h.requests.at(-1).resolve(allowed);
    await pending;
  }
  assert.equal(h.entries.size, 32);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStorePromise } from '@livestore/livestore';
import { makeAdapter } from '@livestore/adapter-node';
import type { ChatChange } from '@lamplit/contracts/server';
import type { SyncChatBackend } from '../runtime/chat.ts';
import type { ChatMessage, ChatView } from '@lamplit/contracts';
import { chatSchema, chatSource } from '../runtime/chat-events.ts';
import { startChatSyncFeed } from '../runtime/chat-sync-feed.ts';
import type { openChatSyncWriter } from '../runtime/chat-sync-writer.ts';
import { generateNKeysBetween } from 'fractional-indexing';
import { nativeFixture, transientProgress } from './chat-sync-progress-fixture.ts';

test('an active scan retries after a later live change makes its native source available', async () => {
  const store = await createStorePromise({ storeId: 'active-retry', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'active-retry', storage: { type: 'in-memory' } }) });
  const msg = (id: string): ChatMessage => ({ id, role: 'user', text: 'fixture', createdAt: 1, operationId: id, turnId: 'turn' });
  const view = { sessionId: 's', activeTurnId: 'turn', messages: [msg('newer')] } as ChatView;
  let listener: ((change: ChatChange) => void) | undefined, attempts = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const scope = Symbol('fixture');
  const backend = {
    subscribeSync(fn: typeof listener) { listener = fn; return { scope, close() { listener = undefined; } }; },
    async readSync() { return view; },
    nativeSync: nativeFixture([]),
    async *activeSyncPages() { attempts++; if (attempts === 1) { await gate; return false; } yield [msg('older'), msg('newer')]; return true; },
  } as unknown as SyncChatBackend;
  const feed = await startChatSyncFeed(backend, { store } as Awaited<ReturnType<typeof openChatSyncWriter>>, 's', 'g', () => {}, transientProgress('g'));
  try {
    for (let i = 0; i < 100 && attempts < 1; i++) await delay(10);
    assert.equal(attempts, 1);
    listener?.({ type: 'update', scope });
    listener?.({ type: 'update', scope });
    listener?.({ type: 'update', scope });
    await delay(30); assert.equal(attempts, 1);
    release();
    const rows = () => store.query({ query: 'SELECT messageId FROM chat_rows WHERE sessionId=? ORDER BY orderKey', bindValues: ['s'] }) as Array<{ messageId: string }>;
    for (let i = 0; i < 100 && rows().length < 2; i++) await delay(10);
    assert.deepEqual(rows().map(row => row.messageId), ['older', 'newer']);
    assert.equal(attempts, 2);
    listener?.({ type: 'update', scope });
    await delay(30);
    assert.equal(attempts, 2);
  } finally { release(); await feed.close(); await store.shutdownPromise(); }
});

for (const when of ['after completion', 'during scan'] as const) test(`active image catch-up requests a new sync scan ${when}`, async () => {
  const storeId = `image-recovery-${when.replaceAll(' ', '-')}`;
  const store = await createStorePromise({ storeId, schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: storeId, storage: { type: 'in-memory' } }) });
  const msg = (id: string): ChatMessage => ({ id, role: 'user', text: 'synthetic', createdAt: 1, operationId: id, turnId: 'turn' });
  const view = { sessionId: 's', activeTurnId: 'turn', messages: [msg('newer')] } as ChatView;
  let recover: ((turnId: string, pending: boolean, needsOrder: boolean) => void) | undefined, update: ((change: ChatChange) => void) | undefined, attempts = 0, finished = 0, release!: () => void;
  const scope = Symbol('fixture');
  const gate = new Promise<void>(resolve => { release = resolve; });
  const backend = {
    subscribeSync(listener: (change: ChatChange) => void) { update = listener; return { scope, close() { update = undefined; } }; },
    subscribeActiveImageRecovery(listener: (turnId: string, pending: boolean, needsOrder: boolean) => void) { recover = listener; return () => { recover = undefined; }; },
    async readSync() { return view; },
    nativeSync: nativeFixture([]),
    async *activeSyncPages() {
      attempts++;
      if (attempts === 1) { if (when === 'during scan') await gate; yield [msg('newer')]; finished++; return true; }
      yield [msg('older'), msg('newer')]; finished++; return true;
    },
  } as unknown as SyncChatBackend;
  const feed = await startChatSyncFeed(backend, { store } as Awaited<ReturnType<typeof openChatSyncWriter>>, 's', 'g', () => {}, transientProgress('g'));
  try {
    for (let i = 0; i < 100 && (attempts < 1 || (when === 'after completion' && finished < 1)); i++) await delay(10);
    assert.equal(attempts, 1);
    if (when === 'after completion') {
      assert.equal(finished, 1); await new Promise<void>(resolve => setImmediate(resolve));
      update?.({ type: 'update', scope }); await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(attempts, 1, 'ordinary updates do not rerun an already complete active scan');
    }
    recover?.('turn', true, false); recover?.('turn', false, true); release();
    const rows = () => store.query({ query: 'SELECT messageId FROM chat_rows WHERE sessionId=? ORDER BY orderKey', bindValues: ['s'] }) as Array<{ messageId: string }>;
    for (let i = 0; i < 100 && rows().length < 2; i++) await delay(10);
    assert.deepEqual(rows().map(row => row.messageId), ['older', 'newer']); assert.equal(attempts, 2);
  } finally { release(); await feed.close(); assert.equal(recover, undefined); await store.shutdownPromise(); }
});

test('history backfill and live reply use the same producer and identities', async () => {
  const store = await createStorePromise({ storeId: 'feed-fixture', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'feed-fixture', storage: { type: 'in-memory' } }) });
  let listener: ((change: ChatChange) => void) | undefined;
  const scope = Symbol('fixture');
  const msg = (id: string): ChatMessage => ({ id, role: 'user', text: id, createdAt: 1, operationId: id, turnId: 'turn' });
  let view = { sessionId: 's', activeTurnId: 'turn', messages: [msg('C'), { id: 'reply', role: 'agent', text: 'First.\n', textState: 'streaming', createdAt: 2, operationId: null, turnId: 'turn' }] } as ChatView;
  const backend = {
    subscribeSync(fn: typeof listener) { listener = fn; return { scope, close() { listener = undefined; } }; },
    async read() { return view; },
    async readSync() { return view; },
    nativeSync: nativeFixture([[msg('A'), msg('B')], [msg('C')]]),
  } as unknown as SyncChatBackend;
  const rows = () => store.query({ query: 'SELECT messageId, displayText AS text FROM chat_rows ORDER BY orderKey, segmentIndex', bindValues: [] }) as Array<{ messageId: string; text: string }>;
  let invalidated = false;
  const feed = await startChatSyncFeed(backend, { store } as Awaited<ReturnType<typeof openChatSyncWriter>>, 's', 'g', () => { invalidated = true; }, transientProgress('g'));
  try {
    for (let i = 0; i < 50 && rows().length < 4 && !invalidated; i++) await delay(20);
    assert.deepEqual(rows().map(row => row.messageId), ['A', 'B', 'C', 'reply']);
    view = { ...view, messages: [msg('C'), { ...view.messages[1]!, text: 'First.\nSecond.\n', textState: 'complete' }] };
    listener?.({ type: 'update', scope });
    for (let i = 0; i < 50 && rows().length < 5 && !invalidated; i++) await delay(20);
    assert.deepEqual(rows().map(row => row.text), ['A', 'B', 'C', 'First.\n', 'Second.\n']);
    assert.equal(invalidated, false);
  } finally { await feed.close(); await store.shutdownPromise(); }
});

test('a restarted feed uses bounded indexed reads of published identities', async () => {
  const store = await createStorePromise({ storeId: 'bounded-feed-fixture', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'bounded-feed-fixture', storage: { type: 'in-memory' } }) });
  const keys = generateNKeysBetween(null, null, 120);
  const msg = (id: string): ChatMessage => ({ id, role: 'user', text: 'synthetic', createdAt: 1, operationId: id, turnId: 'turn' });
  for (let i = 0; i < keys.length; i++) store.commit(chatSource({ sessionId: 's', messageId: `seed-${i}`, orderKey: keys[i]!, createdAt: 1, turnId: 'turn', operationId: `seed-${i}`, text: 'synthetic', render: {}, role: 'user' }));
  let largestRead = 0;
  const guarded = new Proxy(store, { get(target, property) {
    if (property === 'query') return (...args: Parameters<typeof store.query>) => {
      const rows = target.query(...args);
      if (Array.isArray(rows)) { largestRead = Math.max(largestRead, rows.length); if (rows.length > 8) throw new Error('Unbounded published identity read'); }
      return rows;
    };
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const view = { sessionId: 's', activeTurnId: 'turn', messages: [msg('seed-59'), msg('new-middle'), msg('seed-60'), msg('seed-119'), msg('new-live')] } as ChatView;
  const backend = {
    subscribeSync() { return { scope: Symbol('fixture'), close() {} }; },
    async readSync() { return view; },
    nativeSync: nativeFixture([[msg('seed-118')], [msg('seed-119')]]),
  } as unknown as SyncChatBackend;
  let invalidated = false;
  try {
    const feed = await startChatSyncFeed(backend, { store: guarded } as Awaited<ReturnType<typeof openChatSyncWriter>>, 's', 'g', () => { invalidated = true; }, transientProgress('g'));
    try {
      for (let i = 0; i < 50 && !(store.query({ query: 'SELECT id FROM chat_rows WHERE id=?', bindValues: [JSON.stringify(['s','new-live',-1])] }) as unknown[]).length && !invalidated; i++) await delay(20);
      const rows = store.query({ query: 'SELECT messageId FROM chat_rows WHERE sessionId = ? ORDER BY orderKey DESC LIMIT 3', bindValues: ['s'] }) as Array<{ messageId: string }>;
      assert.deepEqual(rows.map(row => row.messageId), ['new-live', 'seed-119', 'seed-118']);
      const middle = store.query({ query: 'SELECT messageId FROM chat_rows WHERE id IN (?, ?, ?) ORDER BY orderKey', bindValues: ['seed-59', 'new-middle', 'seed-60'].map(id => JSON.stringify(['s', id, -1])) }) as Array<{ messageId: string }>;
      assert.deepEqual(middle.map(row => row.messageId), ['seed-59', 'new-middle', 'seed-60']);
      assert.ok(largestRead <= 8);
      assert.equal(invalidated, false);
    } finally { await feed.close(); }
  } finally { await store.shutdownPromise(); }
});

test('an empty history can checkpoint an empty upstream while live input is optimistic', async () => {
  const store = await createStorePromise({ storeId: 'empty-history-fixture', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'empty-history-fixture', storage: { type: 'in-memory' } }) });
  const backend = {
    subscribeSync() { return { scope: Symbol(), close() {} }; },
    async readSync() { return { sessionId: 's', messages: [{ id: 'live', role: 'user', text: 'synthetic', createdAt: 1, operationId: 'live', turnId: 'turn' }] }; },
    nativeSync: nativeFixture([]),
  } as unknown as SyncChatBackend;
  let saved: unknown;
  const progress = transientProgress('g');
  progress.advance = async (expected, change) => { saved = { ...expected, ...change }; return saved as typeof expected; };
  const feed = await startChatSyncFeed(backend, { store } as Awaited<ReturnType<typeof openChatSyncWriter>>, 's', 'g', () => {}, progress);
  try {
    for (let i = 0; i < 50 && !saved; i++) await delay(20);
    assert.deepEqual(saved, { older: { turnCursor: null, itemCursor: null, done: true, afterMessageId: null }, newer: null, search: null, upstream: 'empty' });
  } finally { await feed.close(); await store.shutdownPromise(); }
});

test('a checkpoint race rereads and verifies the winner before preserving its newer S2 proof', async () => {
  const store = await createStorePromise({ storeId: 'checkpoint-race', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'checkpoint-race', storage: { type: 'in-memory' } }) });
  const message: ChatMessage = { id: 'source', role: 'user', text: 'synthetic', createdAt: 1, operationId: 'source', turnId: 'turn' };
  const backend = { subscribeSync() { return { scope: Symbol(), close() {} }; },
    async readSync() { return { sessionId: 's', activeTurnId: null, messages: [] }; }, nativeSync: nativeFixture([[message]]) } as unknown as SyncChatBackend;
  const progress = transientProgress('g'), first = { position: 1, digest: 'a'.repeat(64) }, winner = { position: 2, digest: 'b'.repeat(64) };
  let state = progress.checkpoint, raced = false, saved = false, failure: string | undefined;
  const verified: number[] = [];
  progress.read = async () => state;
  progress.verify = async boundary => { verified.push(boundary.position); return true; };
  progress.confirm = async ids => ids.length ? first : winner;
  progress.advance = async (expected, change) => {
    if (!raced && change.older) { raced = true; state = { ...expected, upstream: winner }; throw new Error('Chat sync checkpoint changed'); }
    assert.deepEqual(expected, state);
    state = { ...state, ...change }; saved ||= Boolean(change.older); return state;
  };
  const feed = await startChatSyncFeed(backend, { store } as Awaited<ReturnType<typeof openChatSyncWriter>>, 's', 'g', reason => { failure = reason; }, progress);
  try {
    for (let i = 0; i < 100 && !saved && !failure; i++) await delay(10);
    assert.equal(failure, undefined); assert.equal(saved, true);
    assert.deepEqual(state.upstream, winner);
    assert.ok(verified.includes(first.position) && verified.includes(winner.position));
  } finally { await feed.close(); await store.shutdownPromise(); }
});

test('history appended after an empty checkpoint precedes an existing optimistic live row', async () => {
  const store = await createStorePromise({ storeId: 'empty-catchup-fixture', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'empty-catchup-fixture', storage: { type: 'in-memory' } }) });
  const msg = (id: string): ChatMessage => ({ id, role: 'user', text: 'synthetic', createdAt: 1, operationId: id, turnId: 'turn' });
  store.commit(chatSource({ sessionId: 's', messageId: 'live', orderKey: 'a0', createdAt: 1, turnId: 'turn', operationId: 'live', text: 'synthetic', render: {}, role: 'user' }));
  const backend = {
    subscribeSync() { return { scope: Symbol(), close() {} }; },
    async readSync() { return { sessionId: 's', messages: [msg('historical'), msg('live')] }; },
    nativeSync: nativeFixture([[msg('historical')]]),
  } as unknown as SyncChatBackend;
  const progress = transientProgress('g');
  progress.checkpoint = { older: { turnCursor: null, itemCursor: null, done: true, afterMessageId: null }, newer: null, search: null, upstream: 'empty' };
  let saved = false, failure: string | undefined;
  progress.advance = async (expected, change) => { saved = true; return { ...expected, ...change }; };
  const feed = await startChatSyncFeed(backend, { store } as Awaited<ReturnType<typeof openChatSyncWriter>>, 's', 'g', reason => { failure = reason; }, progress);
  try {
    for (let i = 0; i < 50 && !saved && !failure; i++) await delay(20);
    assert.equal(failure, undefined);
    const rows = store.query({ query: 'SELECT messageId FROM chat_rows WHERE sessionId=? ORDER BY orderKey', bindValues: ['s'] }) as Array<{ messageId: string }>;
    assert.deepEqual(rows.map(row => row.messageId), ['historical', 'live']);
  } finally { await feed.close(); await store.shutdownPromise(); }
});

test('an existing installation aligns a disjoint recent page without moving optimistic input', async () => {
  const store = await createStorePromise({ storeId: 'existing-gap-fixture', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'existing-gap-fixture', storage: { type: 'in-memory' } }) });
  const msg = (id: string): ChatMessage => ({ id, role: 'user', text: 'synthetic', createdAt: 1, operationId: id, turnId: 'turn' });
  for (const [messageId, orderKey] of [['old', 'a0'], ['live', 'a1']] as const) {
    store.commit(chatSource({ sessionId: 's', messageId, orderKey, createdAt: 1, turnId: 'turn', operationId: messageId, text: 'synthetic', render: {}, role: 'user' }));
  }
  const backend = {
    subscribeSync() { return { scope: Symbol(), close() {} }; },
    async readSync() { return { sessionId: 's', messages: [msg('recent'), msg('live')] }; },
    nativeSync: nativeFixture([[msg('old'), msg('middle')], [msg('recent')]]),
  } as unknown as SyncChatBackend;
  const progress = transientProgress('g');
  let finished = false;
  progress.advance = async (expected, change) => {
    const next = { ...expected, ...change };
    // Alignment can exhaust older history before the first forward read.
    if (next.older?.done && next.newer?.lastMessageId === 'recent') finished = true;
    return next;
  };
  let failure: string | undefined;
  let feed: Awaited<ReturnType<typeof startChatSyncFeed>> | undefined;
  try {
    feed = await startChatSyncFeed(backend, { store } as Awaited<ReturnType<typeof openChatSyncWriter>>, 's', 'g', reason => { failure = reason; }, progress);
    for (let i = 0; i < 50 && !finished && !failure; i++) await delay(20);
    assert.equal(failure, undefined);
    const rows = store.query({ query: 'SELECT messageId FROM chat_rows WHERE sessionId=? ORDER BY orderKey', bindValues: ['s'] }) as Array<{ messageId: string }>;
    assert.deepEqual(rows.map(row => row.messageId), ['old', 'middle', 'recent', 'live']);
  } finally { await feed?.close(); await store.shutdownPromise(); }
});

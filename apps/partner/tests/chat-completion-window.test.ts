import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { createChatHost } from '@lamplit/contracts/server';
import type { Partner } from '../runtime/partner.ts';

function backendFor(partner: Partner) {
  Object.assign(partner, { historySession: () => 'fixture-session', historyTurns: () => [], historyFence: async () => {}, subscribeHistory: () => () => {}, historyStore: { reconcileHistoryIndex: async () => ({ historyId: 'fixture', head: 0, prefixHash: '0'.repeat(64) }) } });
  return createCodexChatBackend(partner);
}

for (const finishDuringRead of [true, false]) test(`two-message window remains continuous when ${finishDuringRead ? 'completion occurs during' : 'nothing changes during'} receipt lookup`, async () => {
  let complete = false, hold = false, snapshots = 0;
  let entered!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const partner = {
    async sharedImageLimits() { return false; },
    async sharedFileLimits() { return false; },
    async snapshot() {
      snapshots++;
      return structuredClone({ sessionId: 'fixture-session', name: 'Mica', cancellable: ['turn'], context: null,
        lifecycle: { latest: null }, hasMore: false, before: null,
        messages: [{ id: 'a', input: 'A', sequence: 1, created: 1, turnId: 'turn', inputImages: [], delivery: 'submitted' }],
        results: [{ id: 'result', turnId: 'turn', anchorSequence: 1, anchorCreated: 1, sourceIds: ['a'], chatStatus: 'running', timeline: [
          { kind: 'user', sourceIds: ['a'], position: 0 },
          { kind: 'text', itemId: 'b', text: complete ? 'B final' : 'B', textState: complete ? 'complete' : 'streaming', position: 1 },
        ] }],
      });
    },
    async chatVisible() { if (hold) { entered(); await gate; } return true; },
    streamingReply() { return complete ? undefined : { id: 'b', turnId: 'turn', text: 'B' }; },
    replyCompletion() { return undefined; },
  } as unknown as Partner;
  const backend = backendFor(partner);
  const first = await backend.read();
  hold = true;
  const pending = backend.read();
  await reading;
  complete = finishDuringRead;
  hold = false; release();
  const middle = await pending;
  const last = await backend.read();
  assert.deepEqual([first, middle, last].map(view => view.messages.map(message => message.id)), [['a', 'b'], ['a', 'b'], ['a', 'b']]);
  assert.equal(first.messages[1]?.textState, 'streaming');
  assert.equal(middle.messages[1]?.textState, finishDuringRead ? 'complete' : 'streaming');
  assert.equal(middle.messages[1]?.text, finishDuringRead ? 'B final' : 'B');
  assert.equal(last.messages[1]?.textState, finishDuringRead ? 'complete' : 'streaming');
  assert.equal(snapshots, finishDuringRead ? 4 : 3, 'ordinary reads do not rescan history');
});

test('an unsettled projection does not publish a missing message or resurrect an obsolete stream', async () => {
  let snapshots = 0, settled = false;
  const partner = {
    async sharedImageLimits() { return false; }, async sharedFileLimits() { return false; },
    async snapshot() {
      snapshots++;
      return { sessionId: 'fixture-session', name: 'Mica', cancellable: [], context: null, lifecycle: { latest: null }, hasMore: false, before: null,
        messages: [{ id: 'a', input: 'A', sequence: 1, created: 1, turnId: 'turn', inputImages: [], delivery: 'submitted' }],
        results: [{ id: 'result', turnId: 'turn', anchorSequence: 1, anchorCreated: 1, sourceIds: ['a'], chatStatus: 'failed', timeline: [
          { kind: 'user', sourceIds: ['a'], position: 0 }, { kind: 'text', itemId: 'b', text: settled ? 'final' : 'obsolete', textState: settled ? 'complete' : 'streaming', position: 1 },
        ] }] };
    },
    async chatVisible() { return true; },
    streamingReply() { return undefined; }, replyCompletion() { return undefined; },
  } as unknown as Partner;
  const backend = backendFor(partner);
  await assert.rejects(backend.read(), /chat projection.*changed/i);
  assert.equal(snapshots, 3);
  settled = true;
  const view = await backend.read();
  assert.deepEqual(view.messages.map(message => message.id), ['a', 'b', 'result:status']);
  assert.equal(view.messages[1]?.text, 'final');
  assert.equal(view.messages[1]?.textState, 'complete');
  assert.equal(view.streamingReply, undefined);
});

test('repeated completion during receipt lookup exhausts retries without publishing a partial window', async () => {
  let snapshots = 0;
  let streaming: { id: string; turnId: string; text: string } | undefined;
  const partner = {
    async sharedImageLimits() { return false; }, async sharedFileLimits() { return false; },
    async snapshot() {
      const id = `b${++snapshots}`;
      streaming = { id, turnId: 'turn', text: 'B' };
      return { sessionId: 'fixture-session', name: 'Mica', cancellable: ['turn'], context: null, lifecycle: { latest: null }, hasMore: false, before: null,
        messages: [{ id: 'a', input: 'A', sequence: 1, created: 1, turnId: 'turn', inputImages: [], delivery: 'submitted' }],
        results: [{ id: 'result', turnId: 'turn', anchorSequence: 1, anchorCreated: 1, sourceIds: ['a'], chatStatus: 'running', timeline: [
          { kind: 'user', sourceIds: ['a'], position: 0 }, { kind: 'text', itemId: id, text: 'B', textState: 'streaming', position: 1 },
        ] }] };
    },
    async chatVisible() { streaming = undefined; return true; },
    streamingReply() { return streaming; }, replyCompletion() { return undefined; },
  } as unknown as Partner;
  await assert.rejects(backendFor(partner).read(), /chat projection.*changed/i);
  assert.equal(snapshots, 3);
});

test('a session change during receipt lookup cannot return the old session preview', async () => {
  let session = 'old', hold = true;
  let entered!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const partner = {
    async sharedImageLimits() { return false; }, async sharedFileLimits() { return false; },
    async snapshot() {
      const current = session;
      return { sessionId: current, name: 'Mica', cancellable: [current], context: null, lifecycle: { latest: null }, hasMore: false, before: null,
        messages: [{ id: `a-${current}`, input: current, sequence: 1, created: 1, turnId: current, inputImages: [], delivery: 'submitted' }],
        results: [{ id: 'result', turnId: current, anchorSequence: 1, anchorCreated: 1, sourceIds: [`a-${current}`], chatStatus: 'running', timeline: [
          { kind: 'user', sourceIds: [`a-${current}`], position: 0 }, { kind: 'text', itemId: 'b', text: current, textState: 'streaming', position: 1 },
        ] }] };
    },
    async chatVisible() { if (hold) { entered(); await gate; } return true; },
    streamingReply() { return { id: 'b', turnId: session, text: session }; }, replyCompletion() { return undefined; },
  } as unknown as Partner;
  const pending = backendFor(partner).read();
  await reading;
  session = 'new'; hold = false; release();
  const view = await pending;
  assert.equal(view.sessionId, 'new');
  assert.deepEqual(view.messages.map(message => [message.id, message.text]), [['a-new', 'new'], ['b', 'new']]);
});

for (const steer of [false, true]) test(`a ${steer ? 'steer' : 'new turn'} starting during receipt lookup is read with its source`, async () => {
  let started = false, hold = false;
  let entered!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const partner = {
    async sharedImageLimits() { return false; }, async sharedFileLimits() { return false; },
    async snapshot() {
      const turn = steer ? 'old' : 'new';
      return structuredClone({ sessionId: 'session', name: 'Mica', cancellable: [started ? turn : 'old'], context: null, lifecycle: { latest: null }, hasMore: false, before: null,
        messages: [{ id: 'a', input: 'A', sequence: 1, created: 1, turnId: 'old', inputImages: [], delivery: 'submitted' },
          ...(started ? [{ id: 'c', input: 'C', sequence: 2, created: 2, turnId: turn, inputImages: [], delivery: 'submitted' }] : [])],
        results: [{ id: 'old-result', turnId: 'old', anchorSequence: 1, anchorCreated: 1, sourceIds: steer && started ? ['a', 'c'] : ['a'], chatStatus: 'running', timeline: [
          { kind: 'user', sourceIds: ['a'], position: 0 },
          ...(steer && started ? [{ kind: 'user', sourceIds: ['c'], position: 1 }, { kind: 'text', itemId: 'b', text: 'B', textState: 'streaming', position: 2 }] : []),
        ] }, ...(!steer && started ? [{ id: 'new-result', turnId: 'new', anchorSequence: 2, anchorCreated: 2, sourceIds: ['c'], chatStatus: 'running', timeline: [
          { kind: 'user', sourceIds: ['c'], position: 0 }, { kind: 'text', itemId: 'b', text: 'B', textState: 'streaming', position: 1 },
        ] }] : [])] });
    },
    async chatVisible() { if (hold) { entered(); await gate; } return true; },
    streamingReply() { return started ? { id: 'b', turnId: steer ? 'old' : 'new', text: 'B' } : undefined; }, replyCompletion() { return undefined; },
  } as unknown as Partner;
  const backend = backendFor(partner);
  hold = true;
  const pending = backend.read();
  await reading;
  started = true; hold = false; release();
  const view = await pending;
  assert.equal(view.activeTurnId, steer ? 'old' : 'new');
  assert.deepEqual(view.messages.map(message => message.id), ['a', 'c', 'b']);
  assert.equal(view.streamingReply, undefined);
});

test('stream text growth during receipt lookup does not rescan history', async () => {
  let text = 'B', snapshots = 0, entered!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const partner = {
    async sharedImageLimits() { return false; }, async sharedFileLimits() { return false; },
    async snapshot() {
      snapshots++;
      return { sessionId: 'session', name: 'Mica', cancellable: ['turn'], context: null, lifecycle: { latest: null }, hasMore: false, before: null,
        messages: [{ id: 'a', input: 'A', sequence: 1, created: 1, turnId: 'turn', inputImages: [], delivery: 'submitted' }],
        results: [{ id: 'result', turnId: 'turn', anchorSequence: 1, anchorCreated: 1, sourceIds: ['a'], chatStatus: 'running', timeline: [
          { kind: 'user', sourceIds: ['a'], position: 0 }, { kind: 'text', itemId: 'b', text, textState: 'streaming', position: 1 },
        ] }] };
    },
    async chatVisible() { entered(); await gate; return true; },
    streamingReply() { return { id: 'b', turnId: 'turn', text }; }, replyCompletion() { return undefined; },
  } as unknown as Partner;
  const pending = backendFor(partner).read();
  await reading;
  text = 'B extended'; release();
  const view = await pending;
  assert.equal(snapshots, 1);
  assert.equal(view.messages[1]?.text, 'B extended');
});

test('single-view host disconnects after an exhausted inconsistent invalidation', { timeout: 5000 }, async () => {
  let unstable = false;
  let notify!: () => void;
  const partner = {
    async sharedImageLimits() { return false; }, async sharedFileLimits() { return false; },
    async snapshot() {
      return { sessionId: 'session', name: 'Mica', cancellable: [], context: null, lifecycle: { latest: null }, hasMore: false, before: null,
        messages: [{ id: 'a', input: 'A', sequence: 1, created: 1, turnId: 'turn', inputImages: [], delivery: 'submitted' }],
        results: [{ id: 'result', turnId: 'turn', anchorSequence: 1, anchorCreated: 1, sourceIds: ['a'], chatStatus: 'running', timeline: [
          { kind: 'user', sourceIds: ['a'], position: 0 }, ...(unstable ? [{ kind: 'text', itemId: 'b', text: 'obsolete', textState: 'streaming', position: 1 }] : []),
        ] }] };
    },
    async chatVisible() { return true; },
    streamingReply() { return undefined; }, replyCompletion() { return undefined; },
    subscribeChat(listener: (event: { type: 'change' }) => void) { notify = () => listener({ type: 'change' }); return () => {}; },
  } as unknown as Partner;
  const backend = backendFor(partner);
  let observedError!: () => void;
  const error = new Promise<void>(resolve => { observedError = resolve; });
  const host = await createChatHost(backend, () => observedError());
  let closeCode: number | undefined;
  const socket = { send() {}, close(code?: number) { closeCode = code; }, bufferedAmount: 0 };
  host.connect(socket, async () => true);
  try {
    unstable = true;
    notify();
    await error;
    assert.equal(closeCode, 1012);
    await assert.rejects(createChatHost(backendFor(partner), () => {}), /chat projection.*changed/i);
    unstable = false;
    const fresh = backendFor(partner);
    const recovered = await createChatHost(fresh, () => {});
    try { assert.deepEqual((await fresh.read()).messages.map(message => message.id), ['a']); }
    finally { recovered.close(); }
  } finally { host.close(); }
});

test('a history read cannot cross a Store replacement with the same session ID', async () => {
  const { historySeed } = await import('../runtime/store.ts');
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const session = 'same-session';
  const original = { async reconcileHistoryIndex() { entered(); await gate; return { historyId: 'old', head: 0, prefixHash: historySeed(session, 'old') }; } };
  const replacement = { async historyIndexState() { return { historyId: 'new', head: 0, prefixHash: historySeed(session, 'new') }; }, async historyIndexEntries() { return []; } };
  let current = original as unknown;
  const partner = { historySession: () => session, get historyStore() { return current; }, historyTurns: () => [], historyFence: async () => {}, subscribeHistory: () => () => {}, streamingReply: () => undefined, snapshot: async () => ({ sessionId: session, messages: [], results: [], hasMore: false, before: null }) } as unknown as Partner;
  const backend = createCodexChatBackend(partner);
  const pending = backend.historySync({ kind: 'start', sessionId: session });
  try {
    await started; current = replacement; release();
    await assert.rejects(pending, /session changed|Wrong session/);
  } finally { release(); await pending.catch(() => {}); }
});

test('sync subscription retries a raced backend refresh when reply settles during the read', async () => {
  let emit!: (event: { type: 'change' | 'reply-settled' }) => void;
  let armed = false, entered!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const partner = {
    async sharedImageLimits() { return false; }, async sharedFileLimits() { return false; },
    async snapshot() {
      if (armed) { armed = false; entered(); await gate; throw new Error('Chat projection changed during read'); }
      return { sessionId: 'fixture-session', name: 'Mica', cancellable: [], context: null, lifecycle: { latest: null }, hasMore: false, before: null, messages: [], results: [] };
    },
    streamingReply() { return undefined; }, replyCompletion() { return undefined; },
    subscribeChat(listener: typeof emit) { emit = listener; return () => {}; },
  } as unknown as Partner;
  const backend = backendFor(partner); let errors = 0, updates = 0, updated!: () => void;
  const refresh = new Promise<void>(resolve => { updated = resolve; });
  const subscription = backend.subscribeSync(change => {
    if (change.type === 'error') errors++;
    if (change.type === 'update') { updates++; updated(); }
  });
  try {
    await backend.readSync(); armed = true; emit({ type: 'change' }); await reading;
    emit({ type: 'reply-settled' }); release(); await refresh;
    assert.equal(errors, 0); assert.equal(updates, 1);
  } finally { release(); subscription.close(); }
});

test('Web subscription still suppresses reply-settled refreshes', async () => {
  let emit!: (event: { type: 'reply-settled' }) => void, snapshots = 0;
  const partner = {
    async sharedImageLimits() { return false; }, async sharedFileLimits() { return false; },
    async snapshot() { snapshots++; return { sessionId: 'fixture-session', name: 'Mica', cancellable: [], context: null,
      lifecycle: { latest: null }, hasMore: false, before: null, messages: [], results: [] }; },
    streamingReply() { return undefined; }, replyCompletion() { return undefined; },
    subscribeChat(listener: typeof emit) { emit = listener; return () => {}; },
  } as unknown as Partner;
  const backend = backendFor(partner); let updates = 0;
  const subscription = backend.subscribe(change => { if (change.type === 'update') updates++; });
  try {
    await backend.read(); await new Promise(resolve => setTimeout(resolve, 20));
    const before = snapshots, previousUpdates = updates;
    emit({ type: 'reply-settled' }); await new Promise(resolve => setImmediate(resolve));
    assert.equal(snapshots, before); assert.equal(updates, previousUpdates);
  } finally { subscription.close(); }
});

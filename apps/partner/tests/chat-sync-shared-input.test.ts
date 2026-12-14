import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import { makeAdapter } from '@livestore/adapter-node';
import { createStorePromise } from '@livestore/livestore';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { chatSchema } from '../runtime/chat-events.ts';
import { startChatSyncFeed } from '../runtime/chat-sync-feed.ts';
import type { openChatSyncWriter } from '../runtime/chat-sync-writer.ts';
import { transientProgress } from './chat-sync-progress-fixture.ts';
import { eventually, fixture } from './fixture.ts';

function turn(id: string, clientId = 'U') {
  return { id: 'turn-' + id, status: 'completed', startedAt: 1700000000 + id.charCodeAt(0), items: [
    { type: 'userMessage', id: 'input-' + id, clientId, content: [{ type: 'text', text: 'question' }] },
    { type: 'reasoning', id: 'reason-' + id, summary: [] },
    { type: 'agentMessage', id, text: id + '.\nSecond.\n', phase: 'final_answer' },
  ] };
}

async function history(t: TestContext, turns: ReturnType<typeof turn>[]) {
  const f = await fixture();
  t.after(() => f.close());
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100 }));
  // Model old history outside the live window. Finish background indexing before paging.
  await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, JSON.stringify({ historyHideHydrationTurns: true }));
  const partner = await f.createPartner();
  const native = createCodexChatBackend(partner).nativeSync;
  const session = partner.historySession();
  const generation = await partner.historyStore.chatSyncGeneration(session);
  await eventually(async () => (await partner.historyStore.mediaScanState(session, generation)).complete);
  const storeId = 'shared-' + crypto.randomUUID();
  const store = await createStorePromise({ storeId, schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: storeId, storage: { type: 'in-memory' } }) });
  t.after(() => store.shutdownPromise());
  const rows = () => store.query({ query: 'SELECT * FROM chat_rows ORDER BY orderKey, segmentIndex', bindValues: [] }) as Array<{
    messageId: string; turnId: string; operationId: string | null; displayText: string; eventSeq: string; orderKey: string;
  }>;
  const progress = transientProgress(generation);
  const confirmations: string[][] = [];
  progress.confirm = async ids => {
    confirmations.push([...ids]);
    return { position: rows().length, digest: '0'.repeat(64) };
  };
  progress.advance = async (expected, change) => progress.checkpoint = { ...expected, ...change };
  async function run(until = () => progress.checkpoint.older?.done) {
    let failure: string | undefined;
    const feed = await startChatSyncFeed({ ...createCodexChatBackend(partner), nativeSync: native }, { store } as Awaited<ReturnType<typeof openChatSyncWriter>>,
      session, generation, reason => { failure = reason; }, progress);
    try { await eventually(async () => !!failure || !!until()); }
    finally { await feed.close(); }
    return failure;
  }
  return { rows, progress, confirmations, run, native };
}

for (const id of ['U', 'distinct']) test('completed history with input ' + id, async t => {
  const h = await history(t, [turn('A', id), turn('B')]);
  assert.equal(await h.run(), undefined);
  assert.deepEqual(h.rows().map(row => row.messageId), id === 'U' ? ['U', 'A', 'A', 'B', 'B'] : [id, 'A', 'A', 'U', 'B', 'B']);
  assert.deepEqual(h.confirmations, [['U', 'B'], [id, 'A']]);
});

for (const [field, value] of [['text', 'mutated!'], ['operationId', 'another'], ['turnId', 'turn-B']] as const)
test('conflicting ' + field + ' cannot confirm or advance the older page', async t => {
  const h = await history(t, [turn('A'), turn('B')]);
  // Inject at the projection boundary so native admission cannot reject the conflict first.
  const project = h.native.project;
  h.native.project = async (...args) => (await project(...args)).map(message =>
    message.turnId === 'turn-A' && message.role === 'user' ? { ...message, [field]: value } : message);
  assert.equal(await h.run(), 'projection_failed');
  assert.equal(h.progress.checkpoint.older?.done, false);
  assert.deepEqual(h.confirmations, [['U', 'B']]);
  assert.deepEqual(h.rows().map(row => row.messageId), ['U', 'B', 'B']);
});

for (const last of ['B', 'C']) test('backfill resumes before and after committing A with replies through ' + last, async t => {
  const later = last === 'C' ? ['B', 'C'] : ['B'];
  const h = await history(t, [turn('P', 'previous'), turn('A'), ...later.map(id => turn(id))]);
  const project = h.native.project;
  h.native.project = async (...args) => {
    if (args[0].id === 'turn-A') throw new Error('fixture stopped before A');
    return project(...args);
  };
  assert.equal(await h.run(), 'projection_failed');
  const existing = h.rows();
  assert.deepEqual(existing.map(row => row.messageId), ['U', ...later.flatMap(id => [id, id])]);
  assert.equal(existing[0]!.operationId, 'U');
  assert.equal(existing[0]!.turnId, 'turn-' + last);
  const before = structuredClone(h.progress.checkpoint);
  assert.equal(before.older?.afterMessageId, 'U');
  assert.equal(before.older?.done, false);
  assert.equal(before.newer?.turnId, 'turn-' + last);

  h.native.project = project;
  const confirm = h.progress.confirm;
  h.progress.confirm = async (ids, signal) => ids.includes('A') ? null : confirm(ids, signal);
  assert.equal(await h.run(), 'projection_failed');
  assert.deepEqual(h.progress.checkpoint, before);
  const pending = h.rows();
  assert.deepEqual(pending.map(row => row.messageId), ['U', 'A', 'A', ...later.flatMap(id => [id, id])]);
  assert.deepEqual(pending.filter(row => row.messageId !== 'A'), existing);
  assert.deepEqual(pending.slice(1, 3).map(row => row.displayText), ['A.\n', 'Second.\n']);
  assert.ok(pending[0]!.orderKey < pending[1]!.orderKey && pending[2]!.orderKey < pending[3]!.orderKey);

  h.progress.confirm = confirm;
  assert.equal(await h.run(), undefined);
  assert.deepEqual(h.confirmations.slice(-2), [['U', 'A'], ['previous', 'P']]);
  assert.deepEqual(h.rows().slice(3), pending);
  assert.deepEqual(h.progress.checkpoint.upstream, { position: existing.length + 5, digest: '0'.repeat(64) });
  assert.equal(h.progress.checkpoint.older?.done, true);
  const finished = h.rows();
  const count = h.confirmations.length;
  assert.equal(await h.run(() => h.confirmations.length > count), undefined);
  assert.deepEqual(h.rows(), finished);
});

test('an empty intervening turn cannot make a distant input an adjacent overlap', async t => {
  const h = await history(t, [turn('A'), { ...turn('gap'), items: [] }, turn('B')]);
  assert.equal(await h.run(), 'projection_failed');
  assert.equal(h.progress.checkpoint.older?.done, false);
  assert.deepEqual(h.confirmations, [['U', 'B'], []]);
  assert.deepEqual(h.rows().map(row => row.messageId), ['U', 'B', 'B']);
});

test('three completed turns share one input and preserve native reply order', async t => {
  const h = await history(t, [turn('A'), turn('B'), turn('C')]);
  assert.equal(await h.run(), undefined);
  assert.deepEqual(h.confirmations, [['U', 'C'], ['U', 'B'], ['U', 'A']]);
  assert.deepEqual(h.rows().map(row => [row.messageId, row.turnId, row.displayText]), [
    ['U', 'turn-C', 'question'],
    ...['A', 'B', 'C'].flatMap(id => [[id, 'turn-' + id, id + '.\n'], [id, 'turn-' + id, 'Second.\n']]),
  ]);
});

test('A cannot skip the published B when native history claims C follows A', async t => {
  const h = await history(t, [turn('A'), turn('B'), turn('C')]);
  const page = h.native.historyTurnPage;
  let beforeA: typeof h.progress.checkpoint | undefined;
  h.native.historyTurnPage = async (...args) => {
    const result = await page(...args);
    if (args[1] === 'asc' && result.turn?.id === 'turn-B' && h.confirmations.at(-1)?.includes('B')) {
      beforeA = structuredClone(h.progress.checkpoint);
      return { ...result, turn: { ...result.turn, id: 'turn-C' } };
    }
    return result;
  };
  assert.equal(await h.run(), 'projection_failed');
  assert.deepEqual(h.confirmations, [['U', 'C'], ['U', 'B']]);
  assert.deepEqual(h.progress.checkpoint, beforeA);
  assert.deepEqual(h.rows().map(row => row.messageId), ['U', 'B', 'B', 'C', 'C']);
  assert.equal(h.progress.checkpoint.older?.done, false);
});

test('A cannot reuse an input without a published turn association', async t => {
  const h = await history(t, [turn('A'), turn('B')]);
  const project = h.native.project;
  h.native.project = async (...args) => (await project(...args)).map(message =>
    message.turnId === 'turn-B' && message.role === 'user' ? { ...message, turnId: null } : message);
  assert.equal(await h.run(), 'projection_failed');
  assert.equal(h.rows()[0]!.turnId, null);
  assert.deepEqual(h.confirmations, [['U', 'B']]);
  assert.equal(h.progress.checkpoint.older?.done, false);
});

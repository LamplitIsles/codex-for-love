import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { nativeSyncFirstSource, nativeSyncOlderPage } from '../runtime/chat-sync-native.ts';
import { fixture } from './fixture.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';
import { Store } from '../runtime/store.ts';

test('native source discovery resumes across a late source without indexing visible rows', async () => {
  const f = await fixture();
  const turn = { id: 'late-turn', status: 'completed', startedAt: 1700000000, items: [
    ...Array.from({ length: 9 }, (_, index) => ({ type: 'agentMessage', id: `early-${index}`, text: 'synthetic', phase: 'final_answer' })),
    { type: 'userMessage', id: 'late-user', clientId: 'late-source', content: [{ type: 'text', text: 'synthetic' }] },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 100 }));
  await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, JSON.stringify({ historySummaryNoUser: true }));
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  try {
    partner = await f.createPartner();
    const session = partner.historySession(), historyId = await partner.historyStore.chatSyncGeneration(session);
    let progress = await partner.historyStore.nativeChatSyncProgress(session, historyId);
    let native = createCodexChatBackend(partner).nativeSync;
    const shell = await native.historyTurnPage(undefined, 'desc', 'notLoaded');
    assert.equal(shell.turn?.id, turn.id); assert.ok(shell.turn && shell.backwardsCursor);
    await assert.rejects(nativeSyncFirstSource(native, shell.turn, shell.backwardsCursor, progress.search, async search => {
      progress = await partner!.historyStore.advanceNativeChatSync(session, historyId, progress, { search });
      throw new Error('TEST interrupted');
    }, new AbortController().signal), /TEST interrupted/);
    assert.equal(progress.search?.phase, 'discover'); assert.equal(progress.upstream, null);
    await partner.close(); partner = await f.createPartner();
    native = createCodexChatBackend(partner).nativeSync;
    progress = await partner.historyStore.nativeChatSyncProgress(session, historyId);
    const resumed = await native.historyTurnPage(progress.search!.turnCursor, 'asc', 'notLoaded');
    assert.equal(resumed.turn?.id, turn.id); assert.ok(resumed.turn && resumed.backwardsCursor);
    const source = await nativeSyncFirstSource(native, resumed.turn, progress.search!.turnCursor, progress.search, async search => {
      progress = await partner!.historyStore.advanceNativeChatSync(session, historyId, progress, { search });
    }, new AbortController().signal);
    assert.equal(source.source, 'late-source'); assert.equal(progress.search?.phase, 'ready'); assert.equal(progress.upstream, null);
    const old = await nativeSyncOlderPage(native, null, progress.search, async search => {
      progress = await partner!.historyStore.advanceNativeChatSync(session, historyId, progress, { search });
    }, new AbortController().signal);
    assert.deepEqual(old.messages.map(message => message.id), ['early-2', 'early-3', 'early-4', 'early-5', 'early-6', 'early-7', 'early-8', 'late-source']);
    assert.equal(old.older.done, false);
  } finally { await partner?.close(); await f.close(); }
});

test('native page preserves merged source order and its first-source anchor time', async () => {
  const f = await fixture(), paths = partnerPaths(f.workspace), sources = ['merge-a', 'merge-b', 'merge-c'];
  await mkdir(paths.managedRoot, { recursive: true });
  const store = new Store(paths.database);
  try {
    for (const [index, id] of sources.entries()) {
      await store.ensureMessage(id, 123 + index, ['one', 'two', 'three'][index]!);
      await store.markObserved(id, { turn_id: 'merged-turn', item_id: 'merged-user', segment_index: index,
        text_offset: [0, 4, 8][index]!, text_length: [3, 3, 5][index]! });
    }
  } finally { await store.close(); }
  const turn = { id: 'merged-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'merged-user', clientId: `merged:${sources.join(',')}`, content: [{ type: 'text', text: 'one\ntwo\nthree' }] },
    ...Array.from({ length: 4 }, (_, index) => ({ type: 'agentMessage', id: `merged-answer-${index}`, text: 'synthetic', phase: 'final_answer' })),
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 100 }));
  const partner = await f.createPartner();
  try {
    const page = await nativeSyncOlderPage(createCodexChatBackend(partner).nativeSync, null, null,
      async () => { throw new Error('Unexpected source search'); }, new AbortController().signal);
    assert.deepEqual(page.messages.map(message => message.id), [...sources, ...Array.from({ length: 4 }, (_, index) => `merged-answer-${index}`)]);
    assert.deepEqual(page.messages.slice(0, 3).map(message => message.createdAt), [123, 124, 125]);
    assert.ok(page.messages.slice(3).every(message => message.createdAt === 123));
  } finally { await partner.close(); await f.close(); }
});

test('native source discovery verifies the summary and falls back to physical pages when it is unavailable', async () => {
  const f = await fixture();
  const turn = { id: 'summary-turn', status: 'completed', startedAt: 1700000000, items: [
    ...Array.from({ length: 9 }, (_, index) => ({ type: 'agentMessage', id: `summary-answer-${index}`, text: 'synthetic', phase: 'final_answer' })),
    { type: 'userMessage', id: 'summary-user', clientId: 'summary-source', content: [{ type: 'text', text: 'synthetic' }] },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 100 }));
  const partner = await f.createPartner();
  try {
    const native = createCodexChatBackend(partner).nativeSync;
    const shell = await native.historyTurnPage(undefined, 'desc', 'notLoaded');
    assert.ok(shell.turn && shell.backwardsCursor);
    for (const fault of [undefined, 'historySummaryNoUser', 'historySummaryMismatch']) {
      await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, JSON.stringify(fault ? { [fault]: true } : {}));
      const saves: string[] = [];
      const before = (await f.requests()).length;
      const result = await nativeSyncFirstSource(native, shell.turn, shell.backwardsCursor, null,
        async search => { saves.push(search.phase); }, new AbortController().signal);
      assert.equal(result.source, 'summary-source');
      const requests = (await f.requests()).slice(before);
      assert.equal(requests.filter(row => row.method === 'thread/turns/list' && (row.params as { itemsView?: string }).itemsView === 'summary').length, 1);
      if (fault) assert.deepEqual(saves, ['discover', 'ready']);
      else {
        assert.deepEqual(saves, []);
        assert.ok(requests.some(row => row.method === 'thread/items/read' && (row.params as { turnId?: string }).turnId === turn.id));
      }
    }
  } finally { await partner.close(); await f.close(); }
});

test('native single physical page with failed tool output is reused for projection', async () => {
  const f = await fixture(); f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  const turn = { id: 'small-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'small-user', clientId: 'small-source', content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'commandExecution', id: 'small-tool', command: 'synthetic', cwd: f.workspace, processId: null, source: 'agent', status: 'failed', commandActions: [], aggregatedOutput: 'x'.repeat(2 * 1024 * 1024), exitCode: 1, durationMs: 1 },
    { type: 'agentMessage', id: 'small-answer', text: 'synthetic', phase: 'final_answer' },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 100 }));
  const partner = await f.createPartner();
  try {
    await partner.historyIdle();
    const before = (await f.requests()).length;
    const page = await nativeSyncOlderPage(createCodexChatBackend(partner).nativeSync, null, null,
      async () => { throw new Error('Unexpected source search'); }, new AbortController().signal);
    assert.deepEqual(page.messages.map(message => message.id), ['small-source', 'small-answer']);
    const requests = (await f.requests()).slice(before);
    const items = requests.filter(row => row.method === 'thread/items/list');
    const responses = requests.filter(row => row.fixtureResponseMethod === 'thread/items/list');
    assert.equal(items.length, 1); assert.equal(responses.length, 1);
    assert.ok(Number(responses[0]!.fixtureResponseBytes) >= 2 * 1024 * 1024);
    assert.ok(Number(responses[0]!.fixtureResponseBytes) < 2 * 1024 * 1024 + 4096);
  } finally { await partner.close(); await f.close(); }
});

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fixture, eventually } from './fixture.ts';
import { nativeSyncReader } from './native-sync-reader-fixture.ts';
import { Store } from '../runtime/store.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';

test('native item pages advance across tool-only pages without retaining their output', async () => {
  const f = await fixture(); f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  const command = (index: number) => ({ type: 'commandExecution', id: `command-${index}`, command: 'fixture', cwd: f.directory,
    processId: null, source: 'agent', status: 'completed', commandActions: [], aggregatedOutput: 'x'.repeat(64 * 1024), exitCode: 1, durationMs: 1 });
  const items = [...Array.from({ length: 16 }, (_, index) => command(index)),
    { type: 'userMessage', id: 'user', clientId: 'source', content: [{ type: 'text', text: 'fixture' }] },
    { type: 'agentMessage', id: 'answer', text: 'fixture reply', phase: 'final_answer' }];
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: 10,
    turns: [{ id: 'turn', status: 'completed', startedAt: 1700000000, items }] }));
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  try {
    partner = await f.createPartner();
    await partner.historyIdle();
    const before = (await f.requests()).length;
    const first = await partner.historyItemPage('turn');
    assert.equal(first.sourceCount, 8); assert.deepEqual(first.items, []); assert.ok(first.nextCursor);
    assert.equal(first.firstItemId, 'command-0'); assert.equal(first.lastItemId, 'command-7');
    const second = await partner.historyItemPage('turn', first.nextCursor!);
    assert.equal(second.sourceCount, 8); assert.deepEqual(second.items, []); assert.ok(second.nextCursor);
    assert.equal(second.firstItemId, 'command-8'); assert.equal(second.lastItemId, 'command-15');
    const last = await partner.historyItemPage('turn', second.nextCursor!);
    assert.deepEqual(last.items.map(item => item.id), ['user', 'answer']); assert.equal(last.nextCursor, null);
    const events = (await f.requests()).slice(before);
    const calls = events.filter(event => event.method === 'thread/items/list');
    const sizes = events.filter(event => event.fixtureResponseMethod === 'thread/items/list').map(event => event.fixtureResponseBytes as number);
    assert.equal(calls.length, 3); assert.ok(calls.every(call => (call.params as { limit: number }).limit === 8));
    assert.equal(sizes.length, 3); assert.ok(sizes[0]! > 8 * 64 * 1024); assert.ok(sizes[1]! > 8 * 64 * 1024);
  } finally { try { await partner?.close(); } finally { await f.close(); } }
});

test('finalized native item order wins over reversed recorded slot order', async () => {
  const f = await fixture(), paths = partnerPaths(f.workspace);
  await mkdir(paths.managedRoot, { recursive: true });
  const store = new Store(paths.database);
  try {
    await store.admit('source', 'fixture');
    await store.recordTimelineSlot('thread-fake', 'turn', 'later', 'text');
    await store.recordTimelineSlot('thread-fake', 'turn', 'earlier', 'text');
  } finally { await store.close(); }
  const items = [
    { type: 'userMessage', id: 'user', clientId: 'source', content: [{ type: 'text', text: 'fixture' }] },
    { type: 'agentMessage', id: 'earlier', text: 'fixture', phase: 'final_answer' },
    ...Array.from({ length: 6 }, (_, index) => ({ type: 'reasoning', id: `hidden-${index}`, summary: [], content: [] })),
    { type: 'agentMessage', id: 'later', text: 'fixture', phase: 'final_answer' },
  ];
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: 10,
    turns: [{ id: 'turn', status: 'completed', startedAt: 1700000000, items }] }));
  const partner = await f.createPartner();
  try {
    const first = await partner.historyItemPage('turn');
    assert.deepEqual(first.items.map(item => item.id), ['user', 'earlier']); assert.ok(first.nextCursor);
    const second = await partner.historyItemPage('turn', first.nextCursor!);
    assert.deepEqual(second.items.map(item => item.id), ['later']);
    const reader = await nativeSyncReader(partner);
    try {
      await eventually(async () => reader.rows().length === 3);
      assert.deepEqual(reader.rows().map(row => row.messageId), ['source', 'earlier', 'later']);
    } finally { await reader.close(); }
  } finally { await partner.close(); await f.close(); }
});

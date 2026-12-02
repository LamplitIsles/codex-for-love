import assert from 'node:assert/strict';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { openChat } from '@lamplit/contracts/client';
import { fixture, eventually } from './fixture.ts';
import { createWebServer } from './web-server.ts';

for (const evidence of ['hidden', 'valid', 'located', 'tampered', 'valid-image', 'tampered-image', 'merged', 'merged-mismatch', 'read-error'] as const) test(`legacy steer reconciliation bounds a restored long active turn: ${evidence}`, async t => {
  const f = await fixture();
  f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  f.appServer.env.FAKE_RESUME_ACTIVE = 'true';
  f.appServer.env.FAKE_DELAY_STEER_ITEM = 'true';
  f.appServer.env.FAKE_DROP_RESPONSE_METHOD = 'turn/steer';
  f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  f.appServer.requestTimeoutMs = 300;
  const first = crypto.randomUUID(), second = crypto.randomUUID(), turnId = 'long-active-turn';
  const commands = Array.from({ length: 96 }, (_, index) => ({ type: 'commandExecution', id: `tool-${index}`, command: 'synthetic', cwd: f.workspace,
    processId: null, source: 'agent', status: 'completed', commandActions: [], aggregatedOutput: 'x'.repeat(32 * 1024), exitCode: 1, durationMs: 1 }));
  const turn = { id: turnId, status: 'inProgress', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'initial-user', clientId: first, content: [{ type: 'text', text: 'synthetic initial', text_elements: [] }] }, ...commands,
  ] };
  await mkdir(join(f.workspace, '.lamplit'), { recursive: true });
  await writeFile(join(f.workspace, '.lamplit', 'thread.json'), JSON.stringify({ threadId: 'thread-fake', model: 'gpt-6.1-sol' }));
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 200, active: turnId }));
  const control = { hold: true, ...(evidence === 'hidden' ? { hiddenHistoryClientIds: [second] } : {}),
    ...(evidence === 'tampered' ? { historyContentOverrides: { [second]: [{ type: 'text', text: 'synthetic mismatch', text_elements: [] }] } } : {}),
    ...(evidence === 'tampered-image' ? { historyContentOverrides: { [second]: [{ type: 'text', text: 'synthetic steer', text_elements: [] }, { type: 'localImage', path: '/synthetic-wrong-image.png' }] } } : {}) };
  await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, JSON.stringify(control));
  const partner = await f.createPartner();
  try {
    await eventually(async () => partner.historyActiveTurn() === turnId);
    await partner.historyFence(); await partner.historyIdle();
    if (evidence === 'read-error') await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, JSON.stringify({ ...control, historyItemsError: true }));
    const extra = crypto.randomUUID();
    if (evidence.startsWith('merged')) await partner.historyStore.admit(extra, 'synthetic earlier source');
    const before = (await f.requests()).length;
    const images = evidence.endsWith('-image') ? [{ type: 'image' as const, mediaType: 'image/png' as const, name: 'synthetic.png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=' }] : [];
    const send = partner.submit(second, 'synthetic steer', images);
    if (evidence.startsWith('merged')) {
      await eventually(async () => f.consumed(second));
      await f.streamCommand({ action: 'seedItem', item: { type: 'userMessage', id: `user-${second}`, clientId: `merged:${extra},${second}`,
        content: [{ type: 'text', text: `synthetic earlier source\n${evidence === 'merged' ? 'synthetic steer' : 'synthetic mismatch'}`, text_elements: [] }] } });
    }
    if (evidence === 'located') {
      await eventually(async () => f.consumed(second));
      const native = await f.nativeState();
      const item = native.turns.find((value: { id: string }) => value.id === turnId).items.find((value: { clientId?: string }) => value.clientId === second);
      assert.equal(item.id, `user-${second}`);
      await partner.historyStore.markObserved(second, { turn_id: turnId, item_id: item.id, segment_index: 0, text_offset: 0, text_length: 'synthetic steer'.length }, partner.historySession());
    }
    if (evidence === 'valid' || evidence === 'located' || evidence === 'valid-image' || evidence === 'merged') await send;
    else await assert.rejects(send);
    const records = (await f.requests()).slice(before);
    const pages = records.filter(row => row.method === 'thread/items/list' && (row.params as { turnId?: string }).turnId === turnId);
    const keyed = records.filter(row => row.method === 'thread/items/read');
    const responses = records.filter(row => row.fixtureResponseMethod === 'thread/items/list');
    const bytes = responses.reduce((total, row) => total + Number(row.fixtureResponseBytes), 0);
    const keyedBytes = records.filter(row => row.fixtureResponseMethod === 'thread/items/read').reduce((total, row) => total + Number(row.fixtureResponseBytes), 0);
    t.diagnostic(JSON.stringify({ evidence, physicalItemPages: pages.length, bytes, keyedReads: keyed.length, keyedBytes, limits: pages.map(row => (row.params as { limit?: number }).limit) }));
    assert.ok(pages.length <= 1, `steer reconciliation read ${pages.length} native item pages`);
    assert.ok(pages.every(row => (row.params as { limit?: number }).limit! <= 8));
    assert.ok(keyed.length <= 2 && keyed.every(row => (row.params as { itemIds: string[] }).itemIds.length === 1));
    if (evidence === 'located') assert.equal(pages.length, 0);
    assert.equal(records.filter(row => row.method === 'turn/steer').length, 1);
    assert.equal(records.filter(row => row.method === 'turn/start').length, 0);
    if (evidence === 'valid' || evidence === 'located' || evidence === 'valid-image' || evidence === 'merged') assert.equal((await partner.historyStore.inputSegment(second))?.turn_id, turnId);
    else {
      assert.ok(await partner.historyStore.inputPayload(second));
      assert.equal(await partner.historyStore.inputSegment(second), undefined);
    }
    if (evidence === 'merged') {
      assert.equal((await partner.historyStore.inputSegment(extra))?.segment_index, 0);
      assert.equal((await partner.historyStore.inputSegment(second))?.segment_index, 1);
    }
  } finally { await partner.close(); await f.close(); }
});

test('Chord steer response loss remains unknown without another native submission', async () => {
  const f = await fixture();
  f.appServer.env.FAKE_DROP_RESPONSE_METHOD = 'turn/steer';
  f.appServer.env.FAKE_DELAY_STEER_ITEM = 'true';
  f.appServer.requestTimeoutMs = 300;
  await f.holdProvider(true);
  const partner = await f.createPartner();
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const client = await openChat(new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`), () => {}, () => {});
  const second = { operationId: crypto.randomUUID(), text: 'synthetic steer' };
  try {
    await partner.submitNativeDelivery({ operationId: crypto.randomUUID(), text: 'synthetic active' });
    await eventually(async () => (await partner.snapshot()).typing);
    const control = f.appServer.env.FAKE_SERVER_CONTROL!;
    await writeFile(`${control}.next`, JSON.stringify({ hold: true, hiddenHistoryClientIds: [second.operationId] }));
    await rename(`${control}.next`, control);
    await assert.rejects(client.submit(second));
    await eventually(async () => (await f.requests()).some(row => row.method === 'turn/steer'));
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(await client.lookup(second.operationId), null);
    assert.equal((await partner.historyStore.deliveryAttempt(second.operationId, partner.historySession()))?.state, 'unknown');
    await assert.rejects(client.submit(second));
    const requests = await f.requests();
    assert.equal(requests.filter(row => row.method === 'turn/start').length, 1);
    assert.equal(requests.filter(row => row.method === 'turn/steer').length, 1);
  } finally { client.close(); await app.close(); await partner.close(); await f.close(); }
});

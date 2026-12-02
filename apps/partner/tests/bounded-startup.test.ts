import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { formatBootstrapContext } from '../runtime/context-bootstrap.ts';
import { Store } from '../runtime/store.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';
import { fixture, eventually } from './fixture.ts';
import { nativeSyncReader } from './native-sync-reader-fixture.ts';

for (const change of ['missing', 'budget', 'roundLimit'] as const) test(`restart with ${change} compact proof serves chat while preparing a correct excerpt`, async () => {
  const f = await fixture();
  const turns = Array.from({ length: 12 }, (_, i) => ({ id: `proof-turn-${i}`, status: 'completed', startedAt: 1700000000 + i, items: [
    { type: 'userMessage', id: `proof-user-${i}`, clientId: `proof-source-${i}`, content: [{ type: 'text', text: `synthetic ${i}` }] },
    { type: 'agentMessage', id: `proof-answer-${i}`, phase: 'final_answer', text: `synthetic answer ${i}` },
  ] }));
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100 }));
  let partner = await f.createPartner();
  let starting: ReturnType<typeof f.createPartner> | undefined;
  try {
    const sessionId = partner.historySession();
    const path = join(f.workspace, '.lamplit', 'context-bootstrap.json');
    await partner.historyIdle();
    await eventually(async () => !!(JSON.parse(await readFile(path, 'utf8')) as { native?: unknown }).native);
    await partner.close();
    const saved = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    if (change === 'missing') delete saved.native;
    else if (change === 'budget') (saved.native as { budget: number }).budget += 1;
    else f.config.codex.context_round_limit = 3;
    await writeFile(path, JSON.stringify(saved));
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, JSON.stringify({ holdMethods: ['thread/resume'] }));
    starting = f.createPartner();
    await eventually(async () => (await f.requests()).some(row => row.method === 'thread/resume'));
    const pending = JSON.parse(await readFile(path, 'utf8')) as { threadId?: string; compact?: string; native?: unknown };
    assert.equal(pending.threadId, undefined);
    assert.equal(pending.native, undefined);
    assert.equal(pending.compact, saved.compact);
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    partner = await starting;
    const reader = await nativeSyncReader(partner);
    try {
      const operationId = crypto.randomUUID();
      await partner.submitNativeDelivery({ operationId, text: 'synthetic input' });
      await eventually(async () => (await partner.lookupNativeDelivery(operationId))?.state === 'submitted');
      await eventually(async () => reader.rows().some(row => row.messageId === 'proof-answer-11'));
    } finally { await reader.close(); }
    await partner.historyIdle();
    await eventually(async () => {
      const value = JSON.parse(await readFile(path, 'utf8')) as { threadId?: string; native?: { budget?: number; roundLimit?: number }; compact?: string };
      return value.threadId === sessionId && value.native?.budget === 4000 && value.native.roundLimit === (change === 'roundLimit' ? 3 : 10)
        && !!value.compact?.includes('synthetic answer 11');
    });
  } finally {
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    if (starting) partner = await starting.catch(() => partner);
    await partner.close(); await f.close();
  }
});

test('a held initial media scan permits native sync, sends and the previously published album', async () => {
  const f = await fixture(), paths = partnerPaths(f.workspace);
  const turns = Array.from({ length: 4 }, (_, i) => ({ id: `held-turn-${i}`, status: 'completed', startedAt: 1700000000 + i, items: [
    { type: 'userMessage', id: `held-user-${i}`, clientId: `held-source-${i}`, content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'agentMessage', id: `held-answer-${i}`, phase: 'final_answer', text: 'synthetic answer' },
  ] }));
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100 }));
  await mkdir(paths.managedRoot, { recursive: true });
  const photo = { id: 'a'.repeat(64), filename: 'synthetic.png', path: join(f.directory, 'synthetic.png'), mediaType: 'image/png', created: 1, origin: 'historical', available: false };
  await writeFile(paths.conversationImages, JSON.stringify([photo]));
  const advance = Store.prototype.advanceMediaPage;
  let release!: () => void, entered!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  Store.prototype.advanceMediaPage = async function (...args) {
    if (!held) { held = true; entered(); await gate; }
    return advance.apply(this, args);
  };
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  let reader: Awaited<ReturnType<typeof nativeSyncReader>> | undefined;
  try {
    partner = await f.createPartner();
    await waiting;
    reader = await nativeSyncReader(partner);
    await eventually(async () => reader!.rows().some(row => row.messageId === 'held-answer-3'));
    const view = await createCodexChatBackend(partner).read();
    assert.equal(view.before, null);
    assert.deepEqual((await partner.sharedAlbum({ limit: 10 })).images.map(image => image.catalogueId), [photo.id]);
    const operationId = crypto.randomUUID();
    await partner.submitNativeDelivery({ operationId, text: 'synthetic input while scanning' });
    await eventually(async () => (await partner!.lookupNativeDelivery(operationId))?.state === 'submitted');
    await eventually(async () => reader!.rows().some(row => row.messageId === operationId));
    assert.equal(reader.rows().filter(row => row.messageId === operationId).length, 1);
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start'
      && (row.params as { clientUserMessageId?: string }).clientUserMessageId === operationId).length, 1);
    release(); Store.prototype.advanceMediaPage = advance;
    await partner.historyIdle();
  } finally { release(); Store.prototype.advanceMediaPage = advance; await reader?.close(); await partner?.close(); await f.close(); }
});

for (const count of [4, 40, 80]) test(`aligned ${count}-turn restart serves media, compact and send with bounded native pages`, async t => {
  const f = await fixture();
  f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  f.appServer.env.FAKE_HISTORY_COMMAND_OUTPUT_BYTES = String(2 * 1024 * 1024);
  f.appServer.env.FAKE_FAILED_COMMAND_OUTPUT = 'true';
  const turns = Array.from({ length: count }, (_, i) => ({ id: `old-turn-${i}`, status: 'completed', startedAt: 1700000000 + i, items: [
    { type: 'userMessage', id: `old-user-${i}`, clientId: `old-source-${i}`, content: [{ type: 'text', text: `synthetic input ${i}` }] },
    ...(i === count - 1 ? [{ type: 'mcpToolCall', id: 'old-voice', server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: 'a'.repeat(64) }) }] } }] : []),
    { type: 'agentMessage', id: `old-answer-${i}`, phase: 'final_answer', text: `synthetic answer ${i}` },
  ] }));
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 1000 }));
  let partner = await f.createPartner();
  try {
    const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
    await partner.historyIdle();
    assert.equal((await partner.conversationMedia(session, 'voice')).items.length, 1);
    const contextPath = join(f.workspace, '.lamplit', 'context-bootstrap.json');
    const previous = JSON.parse(await readFile(contextPath, 'utf8')) as { context: string; compact: string; threadId: string; native?: { historyId?: string } };
    assert.equal(previous.threadId, session); assert.equal(previous.native?.historyId, generation);
    await partner.close();
    const relationship = { mood: 'bright' as const, affinity: 51, signature: 'synthetic' };
    await writeFile(join(f.workspace, '.lamplit', 'relationship.jsonl'), JSON.stringify({ at: '2026-01-01T00:00:00.000Z', changes: { seed: true }, state: relationship }) + '\n');
    const expectedCompact = formatBootstrapContext(relationship) + previous.compact.slice(previous.context.length);
    const before = (await f.requests()).length, started = performance.now();
    let peak = process.memoryUsage().rss;
    const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
    try {
      partner = await f.createPartner();
      const firstReadStarted = performance.now();
      assert.equal((await partner.conversationMedia(session, 'voice')).items.length, 1);
      const firstReadWaitMs = Math.round(performance.now() - firstReadStarted);
      const afterFirstRead = (await f.requests()).length;
      assert.equal(await partner.historyStore.chatSyncGeneration(session), generation);
      const view = await createCodexChatBackend(partner).read();
      assert.equal(view.before, null);
      await partner.historyIdle();
      const restartEnd = (await f.requests()).length;
      const restarted = JSON.parse(await readFile(contextPath, 'utf8')) as { compact: string };
      assert.equal(restarted.compact, expectedCompact);
      await f.holdCompaction(true, true);
      await partner.compact();
      await f.holdCompaction(false);
      await eventually(async () => (await partner.snapshot()).lifecycle.latest?.status === 'complete');
      const operationId = crypto.randomUUID();
      await partner.submitNativeDelivery({ operationId, text: 'synthetic next input' });
      const afterAdmission = (await f.requests()).length;
      await eventually(async () => (await partner.lookupNativeDelivery(operationId))?.state === 'submitted');
      await eventually(async () => (await f.nativeState()).turns.some((turn: { status: string; items: Array<{ clientId?: string }> }) =>
        turn.status === 'completed' && turn.items.some(item => item.clientId === operationId)));
      await partner.historyFence(); await partner.historyIdle();
      const rows = await f.requests();
      const methods = ['thread/turns/list', 'thread/items/list', 'thread/items/read'];
      const measure = (from: number, to: number) => {
        const slice = rows.slice(from, to), responses = slice.filter(row => methods.includes(String(row.fixtureResponseMethod)));
        return { calls: Object.fromEntries(methods.map(method => [method, slice.filter(row => row.method === method).length])),
          responseBytes: responses.reduce((sum, row) => sum + Number(row.fixtureResponseBytes), 0),
          maxResponseBytes: Math.max(0, ...responses.map(row => Number(row.fixtureResponseBytes))) };
      };
      const restartPages = rows.slice(before, restartEnd).filter(row => row.method === 'thread/items/list'
        && turns.some(turn => turn.id === (row.params as { turnId?: string }).turnId));
      assert.ok(restartPages.length <= 6, `ordinary restart read ${restartPages.length} old physical item pages`);
      assert.ok(rows.slice(before).filter(row => row.method === 'thread/items/list').every(row => (row.params as { limit: number }).limit <= 8));
      assert.equal(rows.filter(row => row.method === 'turn/start'
        && (row.params as { clientUserMessageId?: string }).clientUserMessageId === operationId).length, 1);
      t.diagnostic(JSON.stringify({ turns: count, startupThroughFirstMediaRead: measure(before, afterFirstRead), firstMediaReadWaitMs: firstReadWaitMs,
        restartThroughIdle: measure(before, restartEnd), compactAndAdmission: measure(restartEnd, afterAdmission),
        receiptTerminalAndContext: measure(afterAdmission, rows.length), restartOldItemPages: restartPages.length,
        elapsedMs: Math.round(performance.now() - started), sampledNodeRssBytes: peak, nativeRss: 'not measured' }));
    } finally { clearInterval(timer); await f.holdCompaction(false); }
  } finally { await partner.close(); await f.close(); }
});

test('after aligned restart, a blocked terminal media pass does not block sync or the next send', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const turns = [{ id: 'prior-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'prior-user', clientId: 'prior-source', content: [{ type: 'text', text: 'synthetic prior' }] },
    { type: 'agentMessage', id: 'prior-answer', phase: 'final_answer', text: 'synthetic prior answer' },
  ] }];
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100 }));
  let partner = await f.createPartner();
  const advance = Store.prototype.advanceMediaPage;
  let reader: Awaited<ReturnType<typeof nativeSyncReader>> | undefined;
  let release!: () => void, entered!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  try {
    const session = partner.historySession();
    const path = join(f.workspace, '.lamplit', 'context-bootstrap.json');
    await partner.historyIdle();
    const generation = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => (JSON.parse(await readFile(path, 'utf8')) as { native?: { historyId?: string } }).native?.historyId === generation);
    await partner.close(); partner = await f.createPartner();
    reader = await nativeSyncReader(partner);
    await eventually(async () => reader!.rows().some(row => row.messageId === 'prior-source'));
    Store.prototype.advanceMediaPage = async function (...args) {
      if (!held && args[1].current?.turnId && args[1].current.turnId !== 'prior-turn') { held = true; entered(); await gate; }
      return advance.apply(this, args);
    };
    const first = crypto.randomUUID(); await partner.submitNativeDelivery({ operationId: first, text: 'synthetic first' });
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'complete', text: 'synthetic first answer' });
    await waiting;
    await eventually(async () => reader!.rows().some(row => row.messageId === first));
    assert.ok(reader.rows().some(row => row.messageId === 'prior-source'));
    const second = crypto.randomUUID(); await partner.submitNativeDelivery({ operationId: second, text: 'synthetic second' });
    await eventually(async () => (await partner.lookupNativeDelivery(second))?.state === 'submitted');
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start').length, 2);
    release(); Store.prototype.advanceMediaPage = advance;
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'complete', text: 'synthetic second answer' });
    await partner.historyFence();
    await partner.historyIdle();
    await eventually(async () => (JSON.parse(await readFile(path, 'utf8')) as { compact: string }).compact.includes('synthetic first'));
  } finally { release(); Store.prototype.advanceMediaPage = advance; await reader?.close(); await partner.close(); await f.close(); }
});

test('aligned restart keeps the compact excerpt and current lifecycle', async () => {
  const f = await fixture();
  const turns = [{ id: 'anchor-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'anchor-user', clientId: 'anchor-source', content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'agentMessage', id: 'anchor-answer', phase: 'final_answer', text: 'synthetic' },
  ] }];
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100 }));
  let partner = await f.createPartner();
  try {
    const sessionId = partner.historySession();
    const generation = await partner.historyStore.chatSyncGeneration(sessionId);
    const path = join(f.workspace, '.lamplit', 'context-bootstrap.json');
    await partner.historyIdle();
    await eventually(async () => (JSON.parse(await readFile(path, 'utf8')) as { native?: { historyId?: string } }).native?.historyId === generation);
    await partner.close(); partner = await f.createPartner();
    await partner.compact();
    await eventually(async () => (await partner.snapshot()).lifecycle.latest?.status === 'complete');
    const bootstrap = JSON.parse(await readFile(path, 'utf8')) as { compact: string; threadId?: string };
    assert.equal(bootstrap.threadId, sessionId);
    assert.match(bootstrap.compact, /synthetic/);
  } finally { await partner.close(); await f.close(); }
});

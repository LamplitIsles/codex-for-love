import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { readNativeTextRounds, selectTextRounds } from '../runtime/context-bootstrap.ts';
import { Store } from '../runtime/store.ts';
import { fixture, eventually } from './fixture.ts';
import { once } from 'node:events';
import { join } from 'node:path';
import { openChat } from '@lamplit/contracts/client';
import type { ChatView } from '@lamplit/contracts';
import { createWebServer } from './web-server.ts';
import { CodexAppServerClient } from '@jaminzhou/codex-app-server-client';

test('native compact selection reads newest eligible turns and preserves steer', async () => {
  const f = await fixture(); f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  const turns = Array.from({ length: 12 }, (_, i) => ({ id: `native-context-${i}`, status: i === 10 ? 'failed' : 'completed', startedAt: 1700000000 + i, items: [
    { type: 'userMessage', id: `u-${i}`, content: [{ type: 'text', text: `synthetic ${i}` }] },
    { type: 'agentMessage', id: `a-${i}`, text: `synthetic answer ${i}`, phase: 'final_answer' },
    ...(i === 11 ? [{ type: 'userMessage', id: 'steer', content: [{ type: 'text', text: 'synthetic steer' }] },
      { type: 'agentMessage', id: 'later', text: 'synthetic later', phase: 'final_answer' },
      { type: 'agentMessage', id: 'commentary', text: 'synthetic commentary', phase: 'commentary' }] : []),
  ] }));
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100 }));
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  try {
    partner = await f.createPartner();
    await partner.historyIdle();
    const before = (await f.requests()).length;
    const selected = await readNativeTextRounds(partner, 4000, 2);
    assert.deepEqual(selected, selectTextRounds(turns, 4000, 2));
    assert.equal(selected[1]!.user, 'synthetic 11\n\nsynthetic steer');
    assert.equal(selected[1]!.partner, 'synthetic answer 11\n\nsynthetic later');
    const calls = (await f.requests()).slice(before);
    assert.equal(calls.filter(row => row.method === 'thread/turns/list').length, 3);
    assert.equal(calls.filter(row => row.method === 'thread/items/list').length, 2);
    const oversize = await readNativeTextRounds(partner, 1, 10);
    assert.deepEqual(oversize, selectTextRounds(turns, 1, 10));
    assert.equal(oversize.length, 0);
  } finally { await partner?.close(); await f.close(); }
});

for (const longSide of ['both', 'user', 'partner'] as const) test(`native compact excerpt bounds a multi-page ${longSide} tail and hook output`, async t => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const f = await fixture(); f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  const userText = longSide === 'partner' ? 'short user tail🙂' : `${'旧🙂'.repeat(12_000)} user-tail🙂`;
  const answerText = longSide === 'user' ? 'short partner tail🙂' : `${'答🙂'.repeat(12_000)} partner-tail🙂`;
  const turn = { id: 'oversized-native', status: 'completed', startedAt: 1700000000, items: [
    ...Array.from({ length: 16 }, (_, i) => ({ type: 'userMessage', id: `old-user-${i}`, content: [{ type: 'text', text: `old ${i} ${'文'.repeat(longSide === 'partner' ? 1 : 300)}` }] })),
    { type: 'userMessage', id: 'long-user', content: [{ type: 'text', text: userText }] },
    ...Array.from({ length: 16 }, (_, i) => ({ type: 'agentMessage', id: `old-answer-${i}`, phase: 'final_answer', text: `old answer ${i} ${'答'.repeat(longSide === 'user' ? 1 : 300)}` })),
    { type: 'agentMessage', id: 'long-answer', phase: 'final_answer', text: answerText },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 100 }));
  const partner = await f.createPartner();
  try {
    await partner.historyIdle();
    const before = (await f.requests()).length;
    const [round] = await readNativeTextRounds(partner, 4000, 10);
    const measured = (await f.requests()).slice(before);
    t.diagnostic(JSON.stringify({ case: longSide, itemPages: measured.filter(row => row.method === 'thread/items/list').length,
      responseBytes: measured.filter(row => row.fixtureResponseMethod === 'thread/items/list').reduce((sum, row) => sum + Number(row.fixtureResponseBytes), 0) }));
    assert.ok(round);
    assert.ok(Buffer.byteLength(`User: ${round.user}\nPartner: ${round.partner}`) <= 12_000);
    if (longSide !== 'both') assert.ok(Buffer.byteLength(`User: ${round.user}\nPartner: ${round.partner}`) >= 11_950);
    assert.match(round.user, /user.tail🙂$/u); assert.match(round.partner, /partner.tail🙂$/u);
    assert.match(`${round.user}\n${round.partner}`, /truncated/i);
    assert.equal(round.user.isWellFormed() && round.partner.isWellFormed(), true);
    assert.deepEqual([round], selectTextRounds([turn], 4000, 10));
    await partner.compact();
    const path = join(f.workspace, '.lamplit', 'context-bootstrap.json');
    const hook = spawnSync(process.execPath, [fileURLToPath(new URL('../runtime/session-start-hook.mjs', import.meta.url)), path], {
      input: JSON.stringify({ source: 'compact', session_id: partner.historySession() }), encoding: 'utf8',
    });
    assert.equal(hook.status, 0);
    const value = (JSON.parse(hook.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
    assert.match(value, /truncated/i); assert.match(value, /user.tail🙂/u); assert.match(value, /partner.tail🙂/u);
  } finally { await partner.close(); await f.close(); }
});

test('an oversized one-sided native turn does not displace the previous complete round', async () => {
  const f = await fixture();
  const turns = [{ id: 'previous', status: 'completed', items: [
    { type: 'userMessage', id: 'previous-user', content: [{ type: 'text', text: 'short previous user' }] },
    { type: 'agentMessage', id: 'previous-answer', phase: 'final_answer', text: 'short previous answer' },
  ] }, { id: 'one-sided', status: 'completed', items: Array.from({ length: 48 }, (_, i) => ({
    type: 'userMessage', id: `one-sided-${i}`, content: [{ type: 'text', text: `${i}:${'文'.repeat(8192)}` }],
  })) }];
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100 }));
  const partner = await f.createPartner();
  try {
    const selected = await readNativeTextRounds(partner, 4000, 10);
    assert.deepEqual(selected, selectTextRounds(turns, 4000, 10));
    assert.deepEqual(selected.map(round => [round.user, round.partner]), [['short previous user', 'short previous answer']]);
  } finally { await partner.close(); await f.close(); }
});

test('native compact keeps a bounded excerpt while a long candidate has only one side', async t => {
  let pages = 0, physicalTextBytes = 0, heapPeak = 0;
  global.gc?.(); const heapStart = process.memoryUsage().heapUsed;
  const native = {
    async historyTurnPage() { return { turn: { id: 'one-long-turn', status: 'completed' }, nextCursor: null, backwardsCursor: 'turn' }; },
    async historyItemPage(_turnId: string, cursor?: string) {
      global.gc?.(); heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed);
      const page = cursor === undefined ? 0 : Number(cursor);
      pages++;
      const items: Array<Record<string, unknown>> = Array.from({ length: page === 47 ? 7 : 8 }, (_, i) => ({ type: 'agentMessage', id: `answer-${page}-${i}`,
        phase: 'final_answer', text: `${'文'.repeat(20_000)}:tail-${page}-${i}` }));
      if (page === 47) items.push({ type: 'userMessage', id: 'user', content: [{ type: 'text', text: 'short human tail' }] });
      physicalTextBytes += items.reduce((sum, item) => sum + (typeof item.text === 'string' ? Buffer.byteLength(item.text) : 0), 0);
      return { items, sourceCount: items.length, firstItemId: String(page), lastItemId: String(page),
        nextCursor: page === 47 ? null : String(page + 1), backwardsCursor: String(page) };
    },
  } as unknown as Parameters<typeof readNativeTextRounds>[0];
  const [round] = await readNativeTextRounds(native, 4000, 1);
  assert.ok(round); assert.equal(round.user, 'short human tail');
  assert.match(round.partner, /truncated/i); assert.match(round.partner, /tail-0-0$/);
  assert.ok(Buffer.byteLength(`User: ${round.user}\nPartner: ${round.partner}`) <= 12_000);
  assert.equal(pages, 48);
  t.diagnostic(JSON.stringify({ pages, physicalTextBytes, excerptBytes: Buffer.byteLength(`User: ${round.user}\nPartner: ${round.partner}`),
    forcedGc: typeof global.gc === 'function', sampledHeapGrowth: Math.max(0, heapPeak - heapStart) }));
});

test('a bounded near-limit excerpt remains usable during resume before native verification', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const f = await fixture();
  await mkdir(join(f.workspace, '.lamplit'), { recursive: true });
  await writeFile(join(f.workspace, '.lamplit', 'thread.json'), JSON.stringify({ threadId: 'thread-fake', model: 'gpt-6.1-sol' }));
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [{ id: 'bounded', status: 'completed', items: [
    { type: 'userMessage', id: 'u', content: [{ type: 'text', text: `${'文'.repeat(10_000)} saved-user-tail` }] },
    { type: 'agentMessage', id: 'a', phase: 'final_answer', text: 'saved-partner-tail' },
  ] }], next: 100 }));
  let partner = await f.createPartner();
  let starting: ReturnType<typeof f.createPartner> | undefined;
  try {
    await partner.historyIdle(); await partner.close();
    const path = join(f.workspace, '.lamplit', 'context-bootstrap.json');
    const saved = JSON.parse(await readFile(path, 'utf8')) as { context: string; compact: string };
    assert.match(saved.compact, /truncated/i); assert.match(saved.compact, /saved-user-tail/);
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, JSON.stringify({ holdMethods: ['thread/resume'] }));
    const before = (await f.requests()).length;
    starting = f.createPartner();
    await eventually(async () => (await f.requests()).slice(before).some(row => row.method === 'thread/resume'));
    const hook = spawnSync(process.execPath, [fileURLToPath(new URL('../runtime/session-start-hook.mjs', import.meta.url)), path], {
      input: JSON.stringify({ source: 'compact', session_id: 'thread-fake' }), encoding: 'utf8',
    });
    assert.equal(hook.status, 0); assert.match(hook.stdout, /saved-user-tail/); assert.match(hook.stdout, /truncated/i);
  } finally {
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    if (starting) partner = await starting.catch(() => partner);
    await partner.close(); await f.close();
  }
});

test('a near-limit multi-round excerpt is reused during ordinary resume', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const f = await fixture();
  await mkdir(join(f.workspace, '.lamplit'), { recursive: true });
  await writeFile(join(f.workspace, '.lamplit', 'thread.json'), JSON.stringify({ threadId: 'thread-fake', model: 'gpt-6.1-sol' }));
  const turns = [0, 1].map(i => ({ id: `round-${i}`, status: 'completed', items: [
    { type: 'userMessage', id: `u-${i}`, content: [{ type: 'text', text: `${i}u${'u'.repeat(2983)}` }] },
    { type: 'agentMessage', id: `a-${i}`, phase: 'final_answer', text: `${i}a${'a'.repeat(2983)}` },
  ] }));
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100 }));
  let partner = await f.createPartner();
  let starting: ReturnType<typeof f.createPartner> | undefined;
  const original = CodexAppServerClient.prototype.call;
  const call = original as unknown as (this: InstanceType<typeof CodexAppServerClient>, method: string, ...args: unknown[]) => Promise<unknown>;
  let contextPages = 0;
  try {
    await partner.historyIdle(); await partner.close();
    const path = join(f.workspace, '.lamplit', 'context-bootstrap.json');
    const saved = JSON.parse(await readFile(path, 'utf8')) as { compact: string };
    assert.match(saved.compact, /Round 1:/); assert.match(saved.compact, /Round 2:/); assert.doesNotMatch(saved.compact, /truncated/i);
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, JSON.stringify({ holdMethods: ['thread/resume'] }));
    const before = (await f.requests()).length;
    CodexAppServerClient.prototype.call = async function (this: InstanceType<typeof CodexAppServerClient>, method: unknown, ...args: unknown[]) {
      if (method === 'thread/items/list' && new Error().stack?.includes('readNativeTextRounds')) contextPages++;
      return call.call(this, method as string, ...args);
    } as typeof original;
    starting = f.createPartner();
    await eventually(async () => (await f.requests()).slice(before).some(row => row.method === 'thread/resume'));
    const hook = spawnSync(process.execPath, [fileURLToPath(new URL('../runtime/session-start-hook.mjs', import.meta.url)), path], {
      input: JSON.stringify({ source: 'compact', session_id: 'thread-fake' }), encoding: 'utf8',
    });
    assert.equal(hook.status, 0); assert.match(hook.stdout, /Round 1:/); assert.match(hook.stdout, /Round 2:/);
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    partner = await starting; starting = undefined;
    await partner.historyIdle();
    assert.equal(contextPages, 0, 'the verified multi-round excerpt is not rebuilt after ordinary resume');
  } finally {
    CodexAppServerClient.prototype.call = original;
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    if (starting) partner = await starting.catch(() => partner);
    await partner.close(); await f.close();
  }
});

for (const combined of [false, true]) test(`native excerpt keeps meaningful text before ${combined ? 'combined' : 'individual'} oversized trailing spaces`, async () => {
  const f = await fixture();
  const turn = { id: 'trailing-space', status: 'completed', items: [
    { type: 'userMessage', id: 'u', content: [{ type: 'text', text: `human words${' '.repeat(combined ? 7000 : 20_000)}` }] },
    { type: 'agentMessage', id: 'a', phase: 'final_answer', text: combined ? 'p'.repeat(7000) : `actual answer${' '.repeat(20_000)}` },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 100 }));
  const partner = await f.createPartner();
  try {
    const [round] = await readNativeTextRounds(partner);
    assert.ok(round); assert.match(round.user, /human words/);
    if (combined) assert.equal(round.partner, 'p'.repeat(7000)); else assert.equal(round.partner, 'actual answer');
    assert.match(round.user, /truncated/i);
    assert.ok(Buffer.byteLength(`User: ${round.user}\nPartner: ${round.partner}`) <= 12_000);
    assert.deepEqual([round], selectTextRounds([turn]));
  } finally { await partner.close(); await f.close(); }
});

test('a pre-resume old oversized compact excerpt is not exposed by the hook', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const f = await fixture();
  await mkdir(join(f.workspace, '.lamplit'), { recursive: true });
  await writeFile(join(f.workspace, '.lamplit', 'thread.json'), JSON.stringify({ threadId: 'thread-fake', model: 'gpt-6.1-sol' }));
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [{ id: 'saved', status: 'completed', items: [
    { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'agentMessage', id: 'a', phase: 'final_answer', text: 'answer' },
  ] }], next: 100 }));
  let partner = await f.createPartner();
  let starting: ReturnType<typeof f.createPartner> | undefined;
  try {
    await partner.historyIdle(); await partner.close();
    const path = join(f.workspace, '.lamplit', 'context-bootstrap.json');
    const saved = JSON.parse(await readFile(path, 'utf8')) as { context: string; compact: string };
    saved.compact = `${saved.context}\n<companion-history>\n${'OLD_OVERSIZED '.repeat(2000)}\n</companion-history>`;
    await writeFile(path, JSON.stringify(saved));
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, JSON.stringify({ holdMethods: ['thread/resume'] }));
    const before = (await f.requests()).length;
    starting = f.createPartner();
    await eventually(async () => (await f.requests()).slice(before).some(row => row.method === 'thread/resume'));
    const hook = spawnSync(process.execPath, [fileURLToPath(new URL('../runtime/session-start-hook.mjs', import.meta.url)), path], {
      input: JSON.stringify({ source: 'compact', session_id: 'thread-fake' }), encoding: 'utf8',
    });
    assert.equal(hook.status, 0); assert.doesNotMatch(hook.stdout, /OLD_OVERSIZED/);
    assert.match(hook.stdout, /AGENTS\.md Session Start/);
  } finally {
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    if (starting) partner = await starting.catch(() => partner);
    await partner.close(); await f.close();
  }
});

test('explicit compact reads the native excerpt and hook while initial history scanning is held', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const { readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const f = await fixture();
  const turns = [{ id: 'native-compact-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'user', content: [{ type: 'text', text: 'synthetic input' }] },
    { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'synthetic answer' },
    { type: 'userMessage', id: 'steer', content: [{ type: 'text', text: 'synthetic middle steer' }] },
    { type: 'agentMessage', id: 'after', phase: 'final_answer', text: 'synthetic after' },
  ] }];
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100 }));
  await f.holdCompaction(true, true);
  const original = Store.prototype.advanceMediaPage;
  let release!: () => void, entered!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  Store.prototype.advanceMediaPage = async function (...args) {
    if (!held) { held = true; entered(); await gate; }
    return original.apply(this, args);
  };
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  try {
    partner = await f.createPartner(); await waiting;
    const session = partner.historySession();
    await partner.compact();
    assert.equal((await f.requests()).filter(row => row.method === 'thread/compact/start').length, 1);
    const path = join(f.workspace, '.lamplit', 'context-bootstrap.json');
    const saved = JSON.parse(await readFile(path, 'utf8')) as { threadId?: string; compact?: string; native?: { lastTurnId?: string } };
    assert.equal(saved.threadId, session); assert.equal(saved.native?.lastTurnId, 'native-compact-turn');
    const hook = spawnSync(process.execPath, [fileURLToPath(new URL('../runtime/session-start-hook.mjs', import.meta.url)), path], {
      input: JSON.stringify({ source: 'compact', session_id: session }), encoding: 'utf8',
    });
    assert.equal(hook.status, 0); const result = JSON.parse(hook.stdout) as { hookSpecificOutput: { additionalContext: string } };
    assert.match(result.hookSpecificOutput.additionalContext, /synthetic input/);
    assert.match(result.hookSpecificOutput.additionalContext, /synthetic middle steer/);
    assert.match(result.hookSpecificOutput.additionalContext, /synthetic after/);
  } finally { release(); Store.prototype.advanceMediaPage = original; await f.holdCompaction(false); await partner?.close(); await f.close(); }
});

test('compact rejects a generation change during native excerpt reading', async () => {
  const f = await fixture();
  const turns = [{ id: 'context-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'user', content: [{ type: 'text', text: 'synthetic input' }] },
    ...Array.from({ length: 10 }, (_, i) => ({ type: 'agentMessage', id: `answer-${i}`, phase: 'final_answer', text: 'synthetic answer' })),
    { type: 'userMessage', id: 'steer', content: [{ type: 'text', text: 'synthetic steer' }] },
  ] }];
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100 }));
  const partner = await f.createPartner(), read = partner.historyItemPage;
  let release!: () => void, entered!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  try {
    await partner.historyIdle();
    assert.deepEqual(await readNativeTextRounds(partner, 4000, 10), selectTextRounds(turns, 4000, 10));
    partner.historyItemPage = async (...args) => {
      if (!held) { held = true; entered(); await gate; }
      return read(...args);
    };
    const compact = partner.compact();
    await waiting;
    const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
    await partner.historyStore.replaceChatSyncGeneration(session, generation, () => {});
    release();
    await assert.rejects(compact, /context is not ready|context changed/);
    assert.equal((await f.requests()).filter(row => row.method === 'thread/compact/start').length, 0);
  } finally { release(); partner.historyItemPage = read; await partner.close(); await f.close(); }
});

test('a held native excerpt page does not block a Chord submission or its receipt', async t => {
  const f = await fixture(); f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  const turn = { id: 'context-held-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'context-user', clientId: 'context-source', content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'commandExecution', id: 'context-tool', command: 'synthetic', cwd: f.workspace, processId: null, source: 'agent', status: 'failed', commandActions: [], aggregatedOutput: 'x'.repeat(2 * 1024 * 1024), exitCode: 1, durationMs: 1 },
    ...Array.from({ length: 35 }, (_, index) => ({ type: 'agentMessage', id: `context-answer-${index}`, text: 'synthetic', phase: 'final_answer' })),
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 100 }));
  const partner = await f.createPartner(), app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  let view: ChatView | undefined;
  const client = await openChat(new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`), next => { view = next; }, () => {});
  const read = partner.historyItemPage;
  let release!: () => void, entered!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  let refresh: Promise<void> | undefined;
  try {
    await eventually(async () => !!view); await partner.historyIdle();
    partner.historyItemPage = async (...args) => {
      if (!held && args[0] === turn.id) { held = true; entered(); await gate; }
      return read(...args);
    };
    const before = (await f.requests()).length;
    refresh = partner.historyRefreshContext();
    await waiting;
    const id = crypto.randomUUID();
    await client.submit({ operationId: id, text: 'synthetic next input' }).catch(() => undefined);
    await eventually(async () => (await client.lookup(id))?.state === 'submitted');
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start' && (row.params as { clientUserMessageId?: string }).clientUserMessageId === id).length, 1);
    const calls = (await f.requests()).slice(before);
    t.diagnostic(`through receipt while excerpt page is held: ${calls.filter(row => row.method === 'thread/items/list').length} item pages, ${calls.filter(row => row.fixtureResponseMethod === 'thread/items/list' || row.fixtureResponseMethod === 'thread/items/read').reduce((sum, row) => sum + Number(row.fixtureResponseBytes), 0)} response bytes, including concurrent work`);
  } finally {
    release(); await refresh?.catch(() => {}); partner.historyItemPage = read;
    client.close(); await app.close(); await partner.close(); await f.close();
  }
});

test('native compact includes a merged input once and preserves its later steer', async () => {
  const f = await fixture();
  const turns = [{ id: 'merged-context', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'merged-user', clientId: 'merged:merge-a,merge-b', content: [{ type: 'text', text: 'one\ntwo' }] },
    { type: 'userMessage', id: 'steer', content: [{ type: 'text', text: 'synthetic steer' }] },
    { type: 'agentMessage', id: 'final', phase: 'final_answer', text: 'synthetic final' },
  ] }];
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100 }));
  const partner = await f.createPartner();
  try {
    const selected = await readNativeTextRounds(partner, 4000, 10);
    assert.deepEqual(selected, selectTextRounds(turns, 4000, 10));
    assert.equal(selected[0]?.user, 'one\ntwo\n\nsynthetic steer');
  } finally { await partner.close(); await f.close(); }
});

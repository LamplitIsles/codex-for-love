import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { CodexAppServerClient } from '@jaminzhou/codex-app-server-client';
import { fixture, eventually } from './fixture.ts';
import { event, postService } from './post-fixture.ts';
import { postInputId } from '../runtime/post.ts';
import { createAlarm } from '../runtime/alarms.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';

async function setup(mode: 'hold' | 'fail', active = false, external?: 'keet' | 'post' | 'alarm', clock?: { now: number }) {
  const f = await fixture();
  if (external === 'alarm') f.appServer.env.FAKE_QUIET_COMPACT = 'true';
  const post = external === 'post' ? await postService() : undefined;
  if (external === 'keet') { f.config.keet = { endpoint: 'http://127.0.0.1:8765' }; f.credentials.keet = 'synthetic'; }
  if (post) {
    f.appServer.env.HOME = f.directory;
    f.config.post = { endpoint: post.endpoint, agent_id: 'cfl' };
    f.credentials.post = post.token; f.credentials.post_receiver = post.receiver;
  }
  const prior = { id: 'prior-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'prior-user', clientId: 'prior-source', content: [{ type: 'text', text: 'synthetic earlier' }] },
    { type: 'agentMessage', id: 'prior-answer', phase: 'final_answer', text: 'synthetic answer' },
    { type: 'userMessage', id: 'prior-steer', clientId: 'prior-steer-source', content: [{ type: 'text', text: 'synthetic middle steer' }] },
    { type: 'agentMessage', id: 'prior-final', phase: 'final_answer', text: 'synthetic final' },
  ] };
  const activeTurn = { id: 'active-turn', status: 'inProgress', startedAt: 1700000001, items: [
    { type: 'userMessage', id: 'active-user', clientId: 'active-source', content: [{ type: 'text', text: 'synthetic active' }] },
  ] };
  await mkdir(join(f.workspace, '.lamplit'), { recursive: true });
  await writeFile(join(f.workspace, '.lamplit', 'thread.json'), JSON.stringify({ threadId: 'thread-fake', model: 'gpt-6.1-sol' }));
  await writeFile(join(f.workspace, '.lamplit', 'relationship.jsonl'), JSON.stringify({ at: '2026-01-01T00:00:00.000Z', changes: { seed: true }, state: { mood: 'bright', affinity: 51, signature: 'synthetic' } }) + '\n');
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: active ? [prior, activeTurn] : [prior], next: 100, active: active ? activeTurn.id : null }));
  if (active) { f.appServer.env.FAKE_RESUME_ACTIVE = 'true'; await f.holdProvider(true); }
  const original = CodexAppServerClient.prototype.call;
  const call = original as unknown as (this: InstanceType<typeof CodexAppServerClient>, method: string, ...args: unknown[]) => Promise<unknown>;
  let release!: () => void, entered!: () => void, gated = false, contextReads = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const hooks: string[] = [];
  CodexAppServerClient.prototype.call = async function (this: InstanceType<typeof CodexAppServerClient>, method: unknown, ...args: unknown[]) {
    if (method === 'thread/items/list' && new Error().stack?.includes('readNativeTextRounds')) {
      contextReads++;
      if (!gated) {
        gated = true; entered();
        if (mode === 'fail') throw new Error('synthetic context read failure');
        const signal = (args[1] as { signal?: AbortSignal } | undefined)?.signal;
        if (signal) {
          let abort!: () => void;
          try {
            await Promise.race([gate, new Promise<void>(resolve => { abort = resolve; if (signal.aborted) resolve(); else signal.addEventListener('abort', abort, { once: true }); })]);
          } finally { if (abort) signal.removeEventListener('abort', abort); }
        } else await gate;
      }
    }
    if (method === 'turn/start') {
      const hook = spawnSync(process.execPath, [fileURLToPath(new URL('../runtime/session-start-hook.mjs', import.meta.url)), join(f.workspace, '.lamplit', 'context-bootstrap.json')], {
        input: JSON.stringify({ source: 'compact', session_id: 'thread-fake' }), encoding: 'utf8',
      });
      assert.equal(hook.status, 0);
      hooks.push((JSON.parse(hook.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext);
    }
    return call.call(this, method as string, ...args);
  } as typeof original;
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  try { partner = await f.createPartner(clock ? { now: () => clock.now } : {}); await waiting; }
  catch (error) { release(); CodexAppServerClient.prototype.call = original; await partner?.close(); await f.close(); await post?.close(); throw error; }
  return { f, partner, hooks, release, post, get contextReads() { return contextReads; },
    async close() { release(); CodexAppServerClient.prototype.call = original; await partner!.close(); await f.close(); await post?.close(); } };
}

for (const mode of ['release', 'deadline', 'fail'] as const) test(`first resumed start uses existing excerpt work: ${mode}`, async () => {
  const h = await setup(mode === 'fail' ? 'fail' : 'hold');
  try {
    const id = crypto.randomUUID(), started = performance.now();
    await h.partner.submitNativeDelivery({ operationId: id, text: 'synthetic new input' });
    if (mode === 'release') {
      assert.equal((await h.f.requests()).filter(row => row.method === 'turn/start').length, 0);
      h.release();
    }
    await eventually(async () => h.hooks.length === 1, 3000);
    const elapsed = performance.now() - started;
    if (mode === 'deadline') assert.ok(elapsed >= 850 && elapsed < 2500, `deadline observed after ${elapsed}ms`);
    if (mode === 'fail') assert.ok(elapsed < 900, `failed read delayed start by ${elapsed}ms`);
    assert.match(h.hooks[0]!, /AGENTS\.md Session Start/);
    assert.match(h.hooks[0]!, /bright/);
    if (mode === 'release') {
      assert.match(h.hooks[0]!, /synthetic earlier/);
      assert.match(h.hooks[0]!, /synthetic middle steer/);
      assert.match(h.hooks[0]!, /synthetic final/);
    } else assert.doesNotMatch(h.hooks[0]!, /synthetic earlier|synthetic middle steer/);
    await eventually(async () => (await h.f.requests()).filter(row => row.method === 'turn/start').length === 1);
    assert.equal(h.contextReads, 1);
    if (mode === 'deadline') {
      await eventually(async () => (await h.partner.lookupNativeDelivery(id))?.state === 'submitted');
      await h.partner.submitNativeDelivery({ operationId: id, text: 'synthetic new input' });
      assert.equal((await h.f.requests()).filter(row => row.method === 'turn/start').length, 1);
      const second = crypto.randomUUID(), secondStarted = performance.now();
      await h.partner.submitNativeDelivery({ operationId: second, text: 'synthetic second input' });
      await eventually(async () => h.hooks.length === 2, 1000);
      assert.ok(performance.now() - secondStarted < 900);
      await eventually(async () => (await h.f.requests()).filter(row => row.method === 'turn/start').length === 2);
      assert.equal((await h.f.requests()).filter(row => row.method === 'turn/start').length, 2);
    }
  } finally { await h.close(); }
});

for (const previouslyRejected of [false, true]) test(`alarm retains ${previouslyRejected ? 'rejected' : 'new'} admission when a turn becomes active during the excerpt wait`, async () => {
  const clock = { now: Date.parse('2026-09-30T00:59:59Z') };
  const h = await setup('hold', false, 'alarm', clock);
  try {
    const path = partnerPaths(h.f.workspace).alarms;
    const alarm = createAlarm(path, 'synthetic reminder', { kind: 'once', at: '2026-09-30T09:00:00+08:00' }, clock.now);
    const id = `alarm:${alarm.id}:${alarm.nextAt}`;
    if (previouslyRejected) {
      await h.partner.historyStore.admit(id, alarm.message, [], undefined, undefined, () => {});
      assert.equal(await h.partner.historyStore.recordAlarmRejection(id, 'thread-fake', () => {}), true);
    }
    clock.now += 2000;
    const check = h.partner.checkAlarms();
    await eventually(async () => (await h.partner.models()).busy);
    const version = h.partner.historyEventVersion();
    await h.f.streamCommand({ action: 'busy', enabled: true });
    await eventually(async () => h.partner.historyEventVersion() > version);
    h.release();
    await check;
    assert.equal((await h.f.requests()).filter(row => row.method === 'turn/start').length, 0);
    await h.f.streamCommand({ action: 'busy', enabled: false });
    await h.partner.historyFence();
    await h.partner.checkAlarms();
    await eventually(async () => (await h.f.requests()).filter(row => row.method === 'turn/start').length === 1);
    assert.equal(await h.f.consumed(id), true);
    await h.partner.checkAlarms();
    assert.equal((await h.f.requests()).filter(row => row.method === 'turn/start').length, 1);
  } finally { await h.close(); }
});

test('an active restored turn is steered while the startup excerpt is held', async () => {
  const h = await setup('hold', true);
  try {
    const id = crypto.randomUUID();
    await h.partner.submitNativeDelivery({ operationId: id, text: 'synthetic steer' });
    await eventually(async () => (await h.f.requests()).some(row => row.method === 'turn/steer'), 800);
    assert.equal((await h.f.requests()).filter(row => row.method === 'turn/start').length, 0);
  } finally { await h.close(); }
});

test('authorization revoked during the short wait prevents the native start', async () => {
  const h = await setup('hold'); let allowed = true;
  try {
    await h.partner.submitNativeDelivery({ operationId: crypto.randomUUID(), text: 'synthetic revoked' }, async () => allowed, () => allowed);
    allowed = false; h.release();
    await h.partner.close();
    assert.equal((await h.f.requests()).filter(row => row.method === 'turn/start').length, 0);
  } finally { await h.close(); }
});

test('closing while the first excerpt wait is held cancels it without a native start', async () => {
  const h = await setup('hold');
  try {
    await h.partner.submitNativeDelivery({ operationId: crypto.randomUUID(), text: 'synthetic close' });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([h.partner.close(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('close blocked by excerpt')), 700); })]);
    } finally { if (timer) clearTimeout(timer); }
    assert.equal((await h.f.requests()).filter(row => row.method === 'turn/start').length, 0);
  } finally { await h.close(); }
});

test('a generation change during the held excerpt keeps the first start on the fallback', async () => {
  const h = await setup('hold');
  try {
    await h.partner.submitNativeDelivery({ operationId: crypto.randomUUID(), text: 'synthetic generation change' });
    const session = h.partner.historySession(), generation = await h.partner.historyStore.chatSyncGeneration(session);
    await h.partner.historyStore.replaceChatSyncGeneration(session, generation, () => {});
    h.release();
    await eventually(async () => h.hooks.length === 1, 1500);
    assert.match(h.hooks[0]!, /AGENTS\.md Session Start/);
    assert.doesNotMatch(h.hooks[0]!, /synthetic middle steer/);
    await eventually(async () => (await h.f.requests()).filter(row => row.method === 'turn/start').length === 1);
  } finally { await h.close(); }
});

for (const external of ['keet', 'post'] as const) test(`${external} dispatch stays unclaimed until the first excerpt wait ends`, async () => {
  const h = await setup('hold', false, external);
  try {
    let id: string;
    if (external === 'keet') {
      const message = { type: 'message' as const, eventId: crypto.randomUUID(), sequence: 1,
        messageId: { deviceId: 'owned-peer', seq: 1 }, timestamp: 1,
        destination: { kind: 'dm' as const, groupName: 'Peer' }, senderLabel: 'Peer', text: 'synthetic', addressing: { mentionsIdentity: false } };
      id = `keet:webhook:${message.eventId}`;
      await h.partner.ingestKeet(message);
    } else {
      const message = event('first-start'); message.message.assets = []; message.message.content = [{ type: 'text', text: 'synthetic' }];
      id = postInputId(h.post!.endpoint, message);
      await h.partner.ingestPost(message, JSON.stringify(message));
    }
    await eventually(async () => (await h.partner.historyStore.pendingMessages()).some(row => row.id === id));
    await eventually(async () => (await h.partner.models()).busy, 800);
    if (external === 'keet') assert.equal((await h.partner.historyStore.keetDispatch(id))?.state, 'queued');
    else assert.equal(await h.partner.historyStore.postAdmissionUnknown(id), false);
    assert.equal((await h.f.requests()).filter(row => row.method === 'turn/start').length, 0);
    h.release();
    await eventually(async () => (await h.f.requests()).filter(row => row.method === 'turn/start').length === 1, 2000);
    assert.equal((await h.f.requests()).filter(row => row.method === 'turn/start').length, 1);
  } finally { await h.close(); }
});

test('a verified resumed excerpt is reused without another history read or first-start wait', async () => {
  const f = await fixture();
  await mkdir(join(f.workspace, '.lamplit'), { recursive: true });
  await writeFile(join(f.workspace, '.lamplit', 'thread.json'), JSON.stringify({ threadId: 'thread-fake', model: 'gpt-6.1-sol' }));
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: 20, turns: [{ id: 'saved-turn', status: 'completed', items: [
    { type: 'userMessage', id: 'saved-user', clientId: 'saved-source', content: [{ type: 'text', text: 'synthetic saved input' }] },
    { type: 'agentMessage', id: 'saved-answer', phase: 'final_answer', text: 'synthetic saved reply' },
  ] }] }));
  let partner = await f.createPartner();
  const original = CodexAppServerClient.prototype.call;
  const call = original as unknown as (this: InstanceType<typeof CodexAppServerClient>, method: string, ...args: unknown[]) => Promise<unknown>;
  let release!: () => void, reads = 0, readsAtStart = -1;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await partner.historyIdle(); await partner.close();
    CodexAppServerClient.prototype.call = async function (this: InstanceType<typeof CodexAppServerClient>, method: unknown, ...args: unknown[]) {
      if (method === 'thread/items/list' && new Error().stack?.includes('readNativeTextRounds')) { reads++; await gate; }
      if (method === 'turn/start') readsAtStart = reads;
      return call.call(this, method as string, ...args);
    } as typeof original;
    partner = await f.createPartner();
    const started = performance.now();
    await partner.submitNativeDelivery({ operationId: crypto.randomUUID(), text: 'synthetic next' });
    await eventually(async () => readsAtStart >= 0, 800);
    assert.ok(performance.now() - started < 800);
    assert.equal(readsAtStart, 0);
  } finally { release(); CodexAppServerClient.prototype.call = original; await partner.close(); await f.close(); }
});

test('a new empty session does not wait for the background excerpt task', async () => {
  const f = await fixture();
  const original = CodexAppServerClient.prototype.call;
  const call = original as unknown as (this: InstanceType<typeof CodexAppServerClient>, method: string, ...args: unknown[]) => Promise<unknown>;
  let release!: () => void, entered!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  CodexAppServerClient.prototype.call = async function (this: InstanceType<typeof CodexAppServerClient>, method: unknown, ...args: unknown[]) {
    if (!held && method === 'thread/turns/list' && new Error().stack?.includes('nativeContextFrontier')) { held = true; entered(); await gate; }
    return call.call(this, method as string, ...args);
  } as typeof original;
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  try {
    partner = await f.createPartner(); await waiting;
    const started = performance.now();
    await partner.submitNativeDelivery({ operationId: crypto.randomUUID(), text: 'synthetic first input' });
    await eventually(async () => (await f.requests()).some(row => row.method === 'turn/start'), 800);
    assert.ok(performance.now() - started < 800);
  } finally { release(); CodexAppServerClient.prototype.call = original; await partner?.close(); await f.close(); }
});

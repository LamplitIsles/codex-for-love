import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { join } from 'node:path';
import { openChat } from '@lamplit/contracts/client';
import type { ChatView } from '@lamplit/contracts';
import { createWebServer } from './web-server.ts';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { Store } from '../runtime/store.ts';
import { fixture, eventually } from './fixture.ts';
import { nativeSyncReader } from './native-sync-reader-fixture.ts';

function activePreview(view: ChatView | undefined) {
  const message = view?.messages.find(item => item.textState === 'streaming');
  return message ? { id: message.id, turnId: message.turnId!, createdAt: message.createdAt, text: message.text } : view?.streamingReply;
}

for (const mode of ['read'] as const) test(`${mode}: native completion during the receipt lookup keeps both messages`, async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner(), backend = createCodexChatBackend(partner);
  const reader = await nativeSyncReader(partner);
  const original = partner.chatVisible;
  let entered!: () => void, release!: () => void, armed = false;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let pending: Promise<Pick<ChatView, 'messages'>> | undefined;
  try {
    const operationId = crypto.randomUUID();
    await partner.submit(operationId, 'receipt gate input');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'advance', text: 'partial' });
    await eventually(async () => partner.streamingReply()?.text === 'partial');
    const first = await backend.read();
    const replyId = activePreview(first)!.id;
    partner.chatVisible = async id => {
      if (armed) { armed = false; entered(); await gate; }
      return original(id);
    };
    armed = true;
    const read = () => backend.read();
    pending = read();
    await reading;
    await f.streamCommand({ action: 'complete', text: 'partial and complete' });
    await eventually(async () => partner.streamingReply() === undefined);
    release();
    const middle = await pending;
    const last = await read();
    assert.deepEqual(first.messages.map(message => message.id), [operationId, replyId]);
    assert.equal(middle.messages.some(message => message.textState === 'streaming'), false);
    assert.equal(last.messages.some(message => message.textState === 'streaming'), false);
    await eventually(async () => reader.rows().some(row => row.messageId === replyId));
    assert.equal(reader.rows().filter(row => row.messageId === replyId).map(row => row.text).join(''), 'partial and complete');
  } finally {
    release();
    if (pending) await pending.catch(() => {});
    partner.chatVisible = original;
    await reader.close();
    await f.close();
  }
});

for (const mode of ['read'] as const) test(`${mode}: completion between the snapshot completion ledger and stream sampling preserves the timeline item`, async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner(), backend = createCodexChatBackend(partner);
  const original = Store.prototype.completedChatItems;
  let release!: () => void, entered!: () => void, armed = false, reads = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reading = new Promise<void>(resolve => { entered = resolve; });
  let pending: Promise<Pick<ChatView, 'messages'>> | undefined;
  try {
    const operationId = crypto.randomUUID();
    await partner.submit(operationId, 'Test-owned snapshot race input');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'advance', text: 'Partial answer' });
    await eventually(async () => partner.streamingReply()?.text === 'Partial answer');
    const first = await backend.read();
    const preview = activePreview(first)!;
    assert.deepEqual(first.messages.map(message => message.id), [operationId, preview.id]);
    Store.prototype.completedChatItems = async function (turnId) {
      const completed = await original.call(this, turnId);
      if (armed && turnId === preview.turnId && ++reads === 1) { armed = false; entered(); await gate; }
      return completed;
    };
    armed = true;
    const read = () => backend.read();
    pending = read();
    await reading;
    const native = await f.nativeState();
    await f.streamCommand({ action: 'event', notification: { method: 'item/completed', params: {
      threadId: native.threadId, turnId: preview.turnId, completedAtMs: Date.now(),
      item: { type: 'agentMessage', id: preview.id, text: 'Final answer', phase: 'final_answer', memoryCitation: null, delivery: null, questions: null },
    } } });
    await eventually(async () => partner.streamingReply() === undefined);
    release();
    const middle = await pending;
    const last = await read();
    assert.deepEqual([first, middle, last].map(view => view.messages.map(message => message.id)),
      [[operationId, preview.id], [operationId, preview.id], [operationId, preview.id]]);
    assert.equal(middle.messages[1]?.text, 'Final answer');
    assert.equal(middle.messages[1]?.textState, 'complete');
  } finally {
    release();
    if (pending) await pending.catch(() => {});
    Store.prototype.completedChatItems = original;
    await f.close();
  }
});

test('final native body completes atomically on the shared socket while execution stays cancellable', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner();
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const port = (app.server.address() as { port: number }).port;
  let view: ChatView | undefined;
  const observed: ChatView[] = [];
  const connect = () => openChat(new WebSocket(`ws://127.0.0.1:${port}/api/chat/socket`), v => { view = v; observed.push(v); }, () => {});
  let client = await connect();
  try {
    await client.submit({ operationId: crypto.randomUUID(), text: 'Test-owned final body input' }).catch(() => {});
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'advance', text: 'Final body\nexact tail' });
    await eventually(async () => activePreview(view)?.text === 'Final body\nexact tail');
    const preview = activePreview(view)!;
    const native = await f.nativeState();
    await f.streamCommand({ action: 'event', notification: { method: 'item/completed', params: {
      threadId: native.threadId, turnId: preview.turnId, completedAtMs: Date.now(),
      item: { type: 'agentMessage', id: preview.id, text: preview.text, phase: 'final_answer', memoryCitation: null, delivery: null, questions: null },
    } } });
    await eventually(async () => !!view?.messages.some(m => m.id === preview.id));
    assert.equal(view!.activeTurnId, preview.turnId);
    assert.equal(view!.streamingReply, undefined);
    assert.equal(view!.messages.find(m => m.id === preview.id)?.text, preview.text);
    assert.equal(view!.replyCompletedTurnId, preview.turnId);
    for (const v of observed.filter(v => v.messages.some(m => m.id === preview.id && m.textState !== 'streaming'))) {
      assert.equal(v.replyCompletedTurnId, preview.turnId);
      assert.equal(v.streamingReply, undefined);
    }
    assert.equal((await f.nativeState()).active, preview.turnId);
    const starts = (await f.requests()).filter(r => r.method === 'turn/start').length;
    client.close(); view = undefined;
    await eventually(async () => app.chatSockets.clients.size === 0);
    client = await connect();
    await eventually(async () => view?.replyCompletedTurnId === preview.turnId);
    assert.equal(view!.messages.find(m => m.id === preview.id)?.text, preview.text);
    assert.equal((await f.requests()).filter(r => r.method === 'turn/start').length, starts);
    assert.equal((await client.stop(preview.turnId!)).stopped, true);
    await eventually(async () => view?.activeTurnId === null);
    assert.equal(view!.replyCompletedTurnId, undefined);
  } finally { client.close(); await app.close(); await f.close(); }
});

for (const ending of ['complete', 'stop', 'fail'] as const) test(`held official answer deltas: last observer reconnect, ${ending}, stale events and restart`, async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  let partner = await f.createPartner();
  let reader = await nativeSyncReader(partner);
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const port = (app.server.address() as { port: number }).port;
  let view: ChatView | undefined;
  const connect = () => openChat(new WebSocket(`ws://127.0.0.1:${port}/api/chat/socket`), v => { view = v; }, () => {});
  let client = await connect(); let appClosed = false;
  try {
    const input = { operationId: crypto.randomUUID(), text: 'Test-owned sentence acceptance input' };
    await client.submit(input).catch(() => {});
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'advance', text: '第一行。同行第二句。\r' });
    await eventually(async () => activePreview(view)?.text === '第一行。同行第二句。\r');
    const identity = { ...activePreview(view)! };
    const turnId = identity.turnId!, itemId = identity.id;
    const event = (method: string, params: Record<string, unknown>) => f.streamCommand({ action: 'event', notification: { method, params } });
    const delta = (threadId: string, targetTurn: string, targetItem: string, text: string) => event('item/agentMessage/delta', { threadId, turnId: targetTurn, itemId: targetItem, delta: text });
    await delta('foreign-thread', turnId, itemId, 'secret');
    await delta(view!.sessionId, 'unknown-turn', itemId, 'secret');
    await delta(view!.sessionId, turnId, 'unknown-item', 'secret');
    await delta(view!.sessionId, turnId, itemId, '');
    await event('item/reasoning/textDelta', { threadId: view!.sessionId, turnId, itemId: 'reasoning', delta: 'CFL_REASONING_PRIVATE_SENTINEL', contentIndex: 0 });
    await f.streamCommand({ action: 'advance', text: '第一行。同行第二句。\r\n第二行' });
    await eventually(async () => activePreview(view)?.text === '第一行。同行第二句。\r\n第二行');
    assert.equal(activePreview(view)!.id, identity.id); assert.equal(activePreview(view)!.createdAt, identity.createdAt);
    assert.equal(view!.messages.filter(m => m.role === 'agent' && m.textState !== 'streaming').length, 0);
    assert.equal((await partner.snapshot()).results.some(r => r.completedMessages.length > 0), false);
    assert.equal((await client.lookup(input.operationId))?.state, 'submitted');
    assert.equal(JSON.stringify(await createCodexChatBackend(partner).read()).includes('CFL_REASONING_PRIVATE_SENTINEL'), false);
    assert.equal(JSON.stringify(reader.rows()).includes('CFL_REASONING_PRIVATE_SENTINEL'), false);
    const starts = (await f.requests()).filter(r => r.method === 'turn/start').length;
    client.close(); view = undefined;
    await eventually(async () => app.chatSockets.clients.size === 0);
    await f.streamCommand({ action: 'advance', text: '第一行。同行第二句。\r\n第二行继续' });
    assert.equal(partner.streamingReply()?.text, '第一行。同行第二句。\r\n第二行继续');
    client = await connect();
    await eventually(async () => activePreview(view)?.text === '第一行。同行第二句。\r\n第二行继续');
    assert.equal(activePreview(view)!.id, identity.id);
    assert.equal((await f.requests()).filter(r => r.method === 'turn/start').length, starts);
    assert.equal((await f.requests()).filter(r => r.method === 'turn/interrupt').length, 0);
    if (ending === 'stop') assert.equal((await client.stop(turnId)).stopped, true);
    else await f.streamCommand({ action: ending, text: '第一行。同行第二句。\r\n第二行继续完成' });
    await eventually(async () => view?.activeTurnId === null && !activePreview(view));
    if (ending === 'complete') {
      await eventually(async () => reader.rows().some(row => row.messageId === itemId));
      assert.equal(reader.rows().filter(row => row.messageId === itemId).map(row => row.text).join(''), '第一行。同行第二句。\r\n第二行继续完成');
    } else {
      assert.equal(view!.messages.some(m => m.id === itemId), false);
      await eventually(async () => reader.rows().some(row => row.turnId === turnId && row.role === 'notice'));
    }
    await delta(view!.sessionId, turnId, itemId, 'late secret');
    await event('item/started', { threadId: view!.sessionId, turnId, startedAtMs: Date.now(), item: { type: 'agentMessage', id: itemId, text: 'late secret', phase: 'final_answer', memoryCitation: null, delivery: null, questions: null } });
    await partner.snapshot();
    assert.equal(partner.streamingReply(), undefined);
    assert.equal(JSON.stringify(await createCodexChatBackend(partner).read()).includes('secret'), false);
    await partner.submit(crypto.randomUUID(), 'retry after terminal');
    await eventually(async () => (await f.nativeState()).active !== turnId && !!(await f.nativeState()).active);
    await f.streamCommand({ action: 'advance', text: 'new attempt' });
    await eventually(async () => partner.streamingReply()?.text === 'new attempt');
    const retry = partner.streamingReply()!;
    await delta(view!.sessionId, turnId, itemId, 'old attempt secret');
    await partner.snapshot(); assert.equal(partner.streamingReply()?.id, retry.id); assert.equal(partner.streamingReply()?.text, 'new attempt');
    await partner.chatStop(retry.turnId);
    client.close(); await reader.close(); await app.close(); appClosed = true; partner = await f.createPartner();
    reader = await nativeSyncReader(partner);
    const reopened = await createCodexChatBackend(partner).read();
    assert.equal(reopened.streamingReply, undefined);
    if (ending === 'complete') await eventually(async () => reader.rows().some(row => row.messageId === itemId));
    const restored = reader.rows().filter(row => row.messageId === itemId);
    assert.equal(restored.length > 0, ending === 'complete');
    assert.equal(new Set(restored.map(row => row.segmentIndex)).size, restored.length);
    assert.equal(await partner.chatVisible(input.operationId), true);
  } finally { client.close(); await reader.close(); if (!appClosed) await app.close(); await f.close(); }
});

for (const ending of ['complete', 'stop', 'fail'] as const) test(`native body evidence: commentary, unknown phase, stale items, delayed reads and ${ending}`, async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  let partner = await f.createPartner();
  let reader = await nativeSyncReader(partner);
  const backend = createCodexChatBackend(partner);
  const completion = async () => (await backend.read()).replyCompletedTurnId;
  const event = (method: string, params: Record<string, unknown>) => f.streamCommand({ action: 'event', notification: { method, params } });
  try {
    await partner.submit(crypto.randomUUID(), 'Test-owned body lifecycle input');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'next', phase: 'commentary' });
    await f.streamCommand({ action: 'advance', text: 'interim commentary' });
    assert.equal(await completion(), undefined);
    await f.streamCommand({ action: 'next' }); // Completes commentary, starts unknown phase.
    await f.streamCommand({ action: 'advance', text: 'phase unknown' });
    await eventually(async () => partner.streamingReply()?.text === 'phase unknown');
    const unknown = partner.streamingReply()!;
    const threadId = (await backend.read()).sessionId, turnId = unknown.turnId;
    const item = (id: string, text: string, phase: string | null) => ({ type: 'agentMessage', id, text, phase, memoryCitation: null, delivery: null, questions: null });
    await event('item/completed', { threadId, turnId, completedAtMs: Date.now(), item: item(unknown.id, unknown.text, null) });
    await partner.snapshot();
    assert.equal(await completion(), undefined, 'unknown phase completion does not prove terminal answer');
    await f.streamCommand({ action: 'next', phase: 'final_answer' });
    await f.streamCommand({ action: 'advance', text: 'exact final\r\nlast tail' });
    await eventually(async () => partner.streamingReply()?.text === 'exact final\r\nlast tail');
    const final = partner.streamingReply()!;
    const completed = { threadId, turnId, completedAtMs: Date.now(), item: item(final.id, final.text, 'final_answer') };
    for (const params of [{ ...completed, threadId: 'foreign-thread' }, { ...completed, turnId: 'foreign-turn' },
      { ...completed, item: item('unknown-item', 'unrelated', 'final_answer') }]) {
      await event('item/completed', params); await partner.snapshot();
      assert.equal(await completion(), undefined);
    }
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const reading = new Promise<void>(r => { entered = r; });
    const facade = new Proxy(partner, { get(target, key) {
      if (key === 'snapshot') return async (...args: Parameters<typeof partner.snapshot>) => {
        const snapshot = await target.snapshot(...args); entered(); await gate; return snapshot;
      };
      const value = target[key as keyof typeof target]; return typeof value === 'function' ? value.bind(target) : value;
    } });
    const pending = createCodexChatBackend(facade).read();
    try {
      await reading;
      await event('item/completed', completed);
      await eventually(async () => !!partner.replyCompletion());
      await eventually(async () => await completion() === turnId);
      release();
      const delayed = await pending;
      assert.equal(delayed.replyCompletedTurnId, turnId, 'a resampled completed body can carry matching completion evidence');
      assert.equal(delayed.messages.find(m => m.id === final.id)?.text, final.text);
      assert.notEqual(delayed.messages.find(m => m.id === final.id)?.textState, 'streaming');
    } finally { release(); await pending; }
    const settled = await backend.read();
    assert.equal(settled.replyCompletedTurnId, turnId);
    assert.equal(settled.activeTurnId, turnId); assert.equal(settled.streamingReply, undefined);
    assert.equal(settled.messages.find(m => m.id === final.id)?.text, final.text);
    assert.equal((await f.nativeState()).active, turnId);
    await event('item/completed', completed); // Replay cannot reopen preview or lose body.
    await event('item/started', { threadId, turnId, startedAtMs: Date.now(), item: completed.item });
    await event('item/agentMessage/delta', { threadId, turnId, itemId: final.id, delta: 'late secret' });
    await partner.snapshot(); assert.equal(await completion(), turnId);
    if (ending === 'stop') await partner.chatStop(turnId);
    else await f.streamCommand({ action: ending, text: final.text });
    await eventually(async () => (await backend.read()).activeTurnId === null);
    assert.equal(await completion(), undefined);
    await eventually(async () => reader.rows().some(row => row.messageId === final.id));
    assert.equal(reader.rows().filter(row => row.messageId === final.id).map(row => row.text).join(''), final.text);
    const oldItem = (await f.nativeState()).streamingItem;
    await partner.submit(crypto.randomUUID(), 'next test-owned body');
    await eventually(async () => (await f.nativeState()).streamingItem !== oldItem);
    await f.streamCommand({ action: 'advance', text: 'next reply' });
    await eventually(async () => activePreview(await backend.read())?.text === 'next reply');
    await event('item/completed', completed); await partner.snapshot();
    assert.equal(await completion(), undefined);
    assert.equal(activePreview(await backend.read())?.text, 'next reply');
    await reader.close(); await partner.close(); assert.equal(partner.replyCompletion(), undefined);
    partner = await f.createPartner();
    reader = await nativeSyncReader(partner);
    const restarted = await createCodexChatBackend(partner).read();
    assert.equal(restarted.replyCompletedTurnId, undefined);
    await eventually(async () => reader.rows().some(row => row.messageId === final.id));
    assert.equal(reader.rows().filter(row => row.messageId === final.id).map(row => row.text).join(''), final.text);
  } finally { await reader.close(); await f.close(); }
});

test('new answer ownership clears completion and an independent session never inherits it', async () => {
  const f = await fixture(), other = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner(), backend = createCodexChatBackend(partner);
  try {
    await partner.submit(crypto.randomUUID(), 'Test-owned replacement body');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'advance', text: 'first final body' });
    await eventually(async () => partner.streamingReply()?.text === 'first final body');
    const first = partner.streamingReply()!, threadId = (await backend.read()).sessionId;
    const completed = { threadId, turnId: first.turnId, completedAtMs: Date.now(),
      item: { type: 'agentMessage', id: first.id, text: first.text, phase: 'final_answer', memoryCitation: null, delivery: null, questions: null } };
    await f.streamCommand({ action: 'event', notification: { method: 'item/completed', params: completed } });
    await eventually(async () => (await backend.read()).replyCompletedTurnId === first.turnId);
    const isolated = await createCodexChatBackend(await other.createPartner()).read();
    assert.equal(isolated.replyCompletedTurnId, undefined);
    assert.equal(isolated.messages.some(m => m.id === first.id), false);
    await f.streamCommand({ action: 'next', phase: 'final_answer' });
    await f.streamCommand({ action: 'advance', text: 'replacement body' });
    await eventually(async () => activePreview(await backend.read())?.text === 'replacement body');
    assert.equal((await backend.read()).replyCompletedTurnId, undefined);
    await f.streamCommand({ action: 'event', notification: { method: 'item/completed', params: completed } });
    await partner.snapshot();
    assert.equal((await backend.read()).replyCompletedTurnId, undefined);
    assert.equal(activePreview(await backend.read())?.text, 'replacement body');
    await partner.chatStop(first.turnId);
  } finally { await other.close(); await f.close(); }
});

test('multiple native answer items retain separate durable messages; commentary/tool work never enters preview', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner(), backend = createCodexChatBackend(partner);
  const reader = await nativeSyncReader(partner);
  try {
    await partner.submit(crypto.randomUUID(), 'Test-owned sentence acceptance input');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'advance', text: 'first answer' });
    await eventually(async () => partner.streamingReply()?.text === 'first answer');
    const first = partner.streamingReply()!;
    await f.streamCommand({ action: 'next', phase: 'commentary' });
    await f.streamCommand({ action: 'advance', text: 'private commentary sentinel' });
    await partner.snapshot(); assert.equal(partner.streamingReply(), undefined);
    assert.equal((await backend.read()).messages.filter(m => m.id === first.id).length, 1);
    const state = await f.nativeState();
    await f.streamCommand({ action: 'event', notification: { method: 'item/mcpToolCall/progress', params: { threadId: state.threadId, turnId: first.turnId, itemId: 'tool-only', message: 'CFL_REASONING_PRIVATE_SENTINEL' } } });
    await f.streamCommand({ action: 'next', phase: 'final_answer' });
    await f.streamCommand({ action: 'advance', text: 'second answer' });
    await eventually(async () => partner.streamingReply()?.text === 'second answer');
    const second = partner.streamingReply()!; assert.notEqual(second.id, first.id);
    await f.streamCommand({ action: 'event', notification: { method: 'item/agentMessage/delta', params: { threadId: (await backend.read()).sessionId, turnId: first.turnId, itemId: first.id, delta: 'stale' } } });
    await partner.snapshot(); assert.equal(partner.streamingReply()?.text, 'second answer');
    await f.streamCommand({ action: 'complete', text: 'second answer final' });
    await eventually(async () => (await backend.read()).activeTurnId === null);
    const final = await backend.read();
    assert.equal(final.streamingReply, undefined);
    await eventually(async () => reader.rows().some(row => row.messageId === first.id) && reader.rows().some(row => row.messageId === second.id));
    assert.equal(reader.rows().filter(row => row.messageId === first.id).map(row => row.text).join(''), 'first answer');
    assert.equal(reader.rows().filter(row => row.messageId === second.id).map(row => row.text).join(''), 'second answer final');
    assert.equal(final.messages.some(m => m.thinking), false);
    // Existing completed commentary remains visible; the new preview never discloses it.
    assert.ok(reader.rows().some(row => row.text === 'private commentary sentinel'));
    assert.equal(partner.streamingReply(), undefined);
  } finally { await reader.close(); await f.close(); }
});

test('closing the last socket during initial native read releases its eventual subscription', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner();
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const reading = new Promise<void>(r => { entered = r; });
  let observing = 0;
  const facade = new Proxy(partner, { get(target, key) {
    if (key === 'snapshot') return async (...args: Parameters<typeof partner.snapshot>) => { entered(); await gate; return target.snapshot(...args); };
    if (key === 'subscribeChat') return (listener: Parameters<typeof target.subscribeChat>[0]) => { observing++; const off = target.subscribeChat(listener); let subscribed = true; return () => { if (subscribed) { subscribed = false; observing--; off(); } }; };
    const value = target[key as keyof typeof target]; return typeof value === 'function' ? value.bind(target) : value;
  } });
  const app = createWebServer(facade, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const port = (app.server.address() as { port: number }).port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/chat/socket`);
  try {
    await reading; ws.close();
    await eventually(async () => app.chatSockets.clients.size === 0);
    release();
    await eventually(async () => observing === 0);
    await partner.submit(crypto.randomUUID(), 'Test-owned sentence acceptance input');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'advance', text: 'unobserved active answer' });
    await eventually(async () => partner.streamingReply()?.text === 'unobserved active answer');
    assert.equal(observing, 0);
    assert.equal((await f.requests()).some(r => r.method === 'turn/interrupt'), false);
  } finally { release(); ws.close(); await app.close(); await f.close(); }
});

test('a delayed host history read cannot overwrite newer partials or resurrect a terminal preview', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner();
  try {
    await partner.submit(crypto.randomUUID(), 'Test-owned sentence acceptance input');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'advance', text: 'first' });
    await eventually(async () => partner.streamingReply()?.text === 'first');
    for (const terminal of [false, true]) {
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      const reading = new Promise<void>(r => { entered = r; });
      const facade = new Proxy(partner, { get(target, key) {
        if (key === 'snapshot') return async (...args: Parameters<typeof partner.snapshot>) => {
          const value = await target.snapshot(...args); entered(); await gate; return value;
        };
        const value = target[key as keyof typeof target]; return typeof value === 'function' ? value.bind(target) : value;
      } });
      const pending = createCodexChatBackend(facade).read();
      try {
        await reading;
        await f.streamCommand({ action: terminal ? 'complete' : 'advance', text: terminal ? 'first updated final' : 'first updated' });
        await partner.snapshot(); release();
        const delayed = await pending;
        assert.equal(activePreview(delayed)?.text, terminal ? undefined : 'first updated');
        assert.equal(JSON.stringify(delayed).includes('CFL_REASONING_PRIVATE_SENTINEL'), false);
      } finally { release(); await pending; }
    }
  } finally { await f.close(); }
});

test('same-second native item time orders the preview after its source and stays stable during growth', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner(), backend = createCodexChatBackend(partner);
  try {
    // Select actual source/item timestamps within one second, retrying only if real
    // admission crosses its boundary. Neither the host clock nor native time is mocked.
    let sourceTime = 0, startedAtMs = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      const previousItem = (await f.nativeState()).streamingItem;
      const operationId = crypto.randomUUID(); await partner.submit(operationId, 'Test-owned sentence acceptance input');
      await eventually(async () => { const native = await f.nativeState(); return !!native.streamingItem && native.streamingItem !== previousItem; });
      sourceTime = (await backend.read()).messages.find(m => m.operationId === operationId)!.createdAt;
      startedAtMs = (await f.nativeState()).streamingStartedAtMs;
      if (sourceTime > Math.floor(sourceTime / 1000) * 1000 && Math.floor(sourceTime / 1000) === Math.floor(startedAtMs / 1000)) break;
      await partner.chatStop((await f.nativeState()).active);
    }
    assert.equal(Math.floor(sourceTime / 1000), Math.floor(startedAtMs / 1000), 'exercise real same-second source/item ordering');
    assert.ok(sourceTime > Math.floor(sourceTime / 1000) * 1000, 'second truncation would put the preview before its source');
    assert.ok(startedAtMs >= sourceTime, 'native lifecycle follows source admission');
    await f.streamCommand({ action: 'advance', text: 'test-owned timestamp answer' });
    await eventually(async () => activePreview(await backend.read())?.text === 'test-owned timestamp answer');
    const preview = activePreview(await backend.read())!;
    assert.equal(preview.createdAt, sourceTime, 'the slot uses its stable source timestamp');
    assert.ok(preview.createdAt >= sourceTime, 'public preview follows the current admitted source');
    await f.streamCommand({ action: 'advance', text: 'test-owned timestamp answer\ncontinued' });
    await eventually(async () => activePreview(await backend.read())?.text.endsWith('continued') === true);
    const grown = activePreview(await backend.read())!;
    assert.equal(grown.createdAt, sourceTime); assert.equal(grown.id, preview.id); assert.equal(grown.turnId, preview.turnId);
  } finally { await f.close(); }
});

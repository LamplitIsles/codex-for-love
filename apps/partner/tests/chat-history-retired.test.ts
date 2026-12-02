import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { test } from 'node:test';
import { openChat } from '@lamplit/contracts/client';
import type { ChatView } from '@lamplit/contracts';
import { fixture, eventually } from './fixture.ts';
import { createWebServer } from './web-server.ts';
import { nativeSyncReader } from './native-sync-reader-fixture.ts';

test('retired CFL history returns unsupported without closing the Chord connection', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_TIMELINE_USER_START = 'true';
  const partner = await f.createPartner(); let authorized = true;
  const app = createWebServer(partner, join(f.directory, 'assets'), { authorize: async () => authorized });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  let view: ChatView | undefined; const errors: Array<{ id: string; error: string }> = [], receipts: string[] = [];
  const socket = new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`);
  socket.addEventListener('message', event => { const frame = JSON.parse(String(event.data)); if (frame.type === 'error') errors.push(frame); });
  const client = await openChat(socket, next => { view = next; }, () => {}, receipt => { receipts.push(receipt.operationId); });
  try {
    await eventually(async () => Boolean(view)); assert.equal(view!.before, null);
    await assert.rejects(client.historySync({ kind: 'start', sessionId: view!.sessionId }));
    assert.equal(errors.at(-1)?.error, 'Unsupported operation: historySync');
    socket.send(JSON.stringify({ type: 'call', version: 1, id: 'wrong-session-test', call: {
      serviceId: 'lamplit.chat.v2', member: 'historySync', args: [{ kind: 'start', sessionId: 'wrong-session' }],
    } }));
    await eventually(async () => errors.some(frame => frame.id === 'wrong-session-test'));
    assert.equal(errors.find(frame => frame.id === 'wrong-session-test')?.error, 'Request could not be completed');
    const id = crypto.randomUUID();
    await client.submit({ operationId: id, text: 'synthetic' }).catch(() => undefined);
    let receipt: Awaited<ReturnType<typeof client.lookup>>;
    await eventually(async () => { receipt = await client.lookup(id); return receipt?.state === 'submitted'; });
    assert.equal(receipt!.operationId, id); assert.equal(receipt!.state, 'submitted');
    await eventually(async () => receipts.includes(id) || view!.messages.some(message => message.id === id));
    assert.equal(socket.readyState, WebSocket.OPEN);
    const stopped = await client.stop(receipt!.turnId!); assert.equal(stopped.stopped, true);
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start').length, 1);
    authorized = false;
    socket.send(JSON.stringify({ type: 'call', version: 1, id: 'revoked-test', call: {
      serviceId: 'lamplit.chat.v2', member: 'historySync', args: [{ kind: 'start', sessionId: view!.sessionId }],
    } }));
    await eventually(async () => socket.readyState === WebSocket.CLOSED);
    assert.equal(errors.some(frame => frame.id === 'revoked-test'), false);
  } finally { client.close(); await app.close(); await partner.close(); await f.close(); }
});

test('idle Chord read does not reload already synchronized native history', async () => {
  const { writeFile } = await import('node:fs/promises');
  const f = await fixture(); f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  f.appServer.env.FAKE_HISTORY_COMMAND_OUTPUT_BYTES = String(2 * 1024 * 1024);
  f.appServer.env.FAKE_FAILED_COMMAND_OUTPUT = 'true';
  const turns = Array.from({ length: 20 }, (_, i) => ({ id: `turn-${i}`, status: 'completed', startedAt: 1700000000 + i, items: [
    { type: 'userMessage', id: `user-${i}`, clientId: `source-${i}`, content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'commandExecution', id: `tool-${i}`, status: 'failed', command: 'synthetic', cwd: f.workspace, processId: null,
      source: 'agent', commandActions: [], aggregatedOutput: 'synthetic', exitCode: 1, durationMs: 1 },
    { type: 'agentMessage', id: `answer-${i}`, phase: 'final_answer', text: 'synthetic' },
  ] }));
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100 }));
  const partner = await f.createPartner();
  await partner.historyIdle();
  const before = (await f.requests()).length;
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  let view: ChatView | undefined;
  const socket = new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`);
  const client = await openChat(socket, next => { view = next; }, () => {});
  try {
    await eventually(async () => Boolean(view));
    assert.equal(view!.before, null);
    assert.equal((await f.requests()).slice(before).filter(row => row.method === 'thread/items/list').length, 0);
  } finally { client.close(); await app.close(); await partner.close(); await f.close(); }
});

test('Chord retains streaming and same-reply completion while durable sync catches up', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_TIMELINE_USER_START = 'true';
  const partner = await f.createPartner();
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  let view: ChatView | undefined;
  const socket = new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`);
  const client = await openChat(socket, next => { view = next; }, () => {});
  try {
    await eventually(async () => Boolean(view));
    const operationId = crypto.randomUUID();
    await client.submit({ operationId, text: 'synthetic' }).catch(() => undefined);
    await eventually(async () => (await client.lookup(operationId))?.state === 'submitted');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'advance', text: 'synthetic partial' });
    await eventually(async () => view?.streamingReply?.text === 'synthetic partial'
      || view?.messages.some(message => message.textState === 'streaming' && message.text === 'synthetic partial') === true);
    const native = await f.nativeState(); const itemId = native.streamingItem as string;
    await f.streamCommand({ action: 'complete', text: 'synthetic partial final' });
    await eventually(async () => view?.messages.some(message => message.id === itemId && message.textState === 'complete' && message.text === 'synthetic partial final') === true);
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start').length, 1);
  } finally { client.close(); await app.close().catch(() => {}); await partner.close().catch(() => {}); await f.close().catch(() => {}); }
});

test('Chord completes a streaming-only preview before a delayed refresh and LiveStore catches up', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_TIMELINE_USER_START = 'true';
  const partner = await f.createPartner();
  const original = partner.snapshot.bind(partner);
  let held = false, entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  partner.snapshot = async (...args) => {
    const snapshot = await original(...args);
    if (args[2]) return snapshot;
    if (held) { entered(); await gate; return original(...args); }
    // Model the snapshot race in which the streaming item has not reached the
    // materialized window yet, while the independent streaming preview has.
    return { ...snapshot, results: snapshot.results.map(result => ({ ...result, timeline: result.timeline.filter(item => item.kind !== 'text') })) };
  };
  const reader = await nativeSyncReader(partner);
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  let view: ChatView | undefined;
  const socket = new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`);
  const client = await openChat(socket, next => { view = next; }, () => {});
  try {
    await eventually(async () => Boolean(view));
    const operationId = crypto.randomUUID();
    await client.submit({ operationId, text: 'synthetic' }).catch(() => undefined);
    await eventually(async () => (await client.lookup(operationId))?.state === 'submitted');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'advance', text: 'synthetic partial' });
    await eventually(async () => view?.streamingReply?.text === 'synthetic partial');
    const itemId = view!.streamingReply!.id;
    assert.equal(view!.messages.some(message => message.id === itemId), false);
    const steerId = crypto.randomUUID();
    await client.submit({ operationId: steerId, text: 'synthetic steer' }).catch(() => undefined);
    await eventually(async () => (await client.lookup(steerId))?.state === 'submitted');
    await eventually(async () => view?.messages.some(message => message.id === steerId) === true);
    const native = await f.nativeState();
    const items = (native.turns as Array<{ id: string; items: Array<{ id: string; clientId?: string }> }>).find(turn => turn.id === view!.streamingReply!.turnId)!.items;
    const replyIndex = items.findIndex(item => item.id === itemId), steerIndex = items.findIndex(item => item.clientId === steerId);
    assert.ok(replyIndex >= 0 && steerIndex > replyIndex);
    held = true;
    await f.streamCommand({ action: 'complete', text: 'synthetic partial final' });
    await waiting;
    await eventually(async () => partner.historyActiveTurn() === null);
    await eventually(async () => view?.messages.some(message => message.id === itemId && message.textState === 'complete' && message.text === 'synthetic partial final') === true);
    assert.ok(view!.messages.findIndex(message => message.id === itemId) < view!.messages.findIndex(message => message.id === steerId));
    release(); held = false;
    await eventually(async () => reader.rows().some(row => row.messageId === itemId && row.text === 'synthetic partial final')
      && reader.rows().some(row => row.messageId === steerId));
    assert.equal(reader.rows().filter(row => row.messageId === itemId).length, 1);
    assert.ok(reader.rows().findIndex(row => row.messageId === itemId) < reader.rows().findIndex(row => row.messageId === steerId));
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start').length, 1);
    assert.equal((await f.requests()).filter(row => row.method === 'turn/steer').length, 1);
  } finally { release(); client.close(); await app.close(); await reader.close(); await partner.close(); await f.close(); }
});

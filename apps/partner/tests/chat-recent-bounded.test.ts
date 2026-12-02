import { nativeSyncReader } from './native-sync-reader-fixture.ts';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createChatSyncController } from '../runtime/chat-sync-controller.ts';
import { once } from 'node:events';
import { join } from 'node:path';
import { test } from 'node:test';
import { openChat } from '@lamplit/contracts/client';
import type { ChatView } from '@lamplit/contracts';
import { fixture, eventually } from './fixture.ts';
import { createWebServer } from './web-server.ts';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { Store } from '../runtime/store.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';
import { voiceMessageId } from '../runtime/conversation-media.ts';

test('recent chat reads its visible native window without loading all message metadata', async () => {
  const f = await fixture();
  const turns = Array.from({ length: 40 }, (_, index) => ({ id: `turn-${index}`, status: 'completed', startedAt: 1700000000 + index, items: [
    { type: 'userMessage', id: `native-user-${index}`, clientId: `source-${index}`, content: [{ type: 'text', text: 'fixture' }] },
    { type: 'agentMessage', id: `answer-${index}`, text: 'fixture', phase: 'final_answer' },
  ] }));
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100 }));
  const partner = await f.createPartner();
  const original = partner.historyStore.allMessages;
  partner.historyStore.allMessages = async () => { throw new Error('whole message metadata read'); };
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  let view: ChatView | undefined;
  const client = await openChat(new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`), next => { view = next; }, () => {});
  try {
    await eventually(async () => !!view);
    assert.equal(view!.before, null);
    const reader = await nativeSyncReader(partner);
    try {
      const expected = turns.flatMap((_, index) => [`source-${index}`, `answer-${index}`]);
      await eventually(async () => reader.rows().length === expected.length, 20_000);
      assert.deepEqual(reader.rows().map(row => row.messageId), expected);
    } finally { await reader.close(); }

  } finally { client.close(); await app.close(); partner.historyStore.allMessages = original; await f.close(); }
});

test('recent view and indexed history follow native order despite reversed local registration and slots', async () => {
  const f = await fixture(), paths = partnerPaths(f.workspace), audioId = 'a'.repeat(64);
  await mkdir(paths.managedRoot, { recursive: true });
  const store = new Store(paths.database);
  try {
    await store.ensureMessage('source-1', 20, 'fixture');
    await store.ensureMessage('source-0', 10, 'fixture');
    await store.recordTimelineSlot('thread-fake', 'first', 'answer-0', 'text');
    await store.recordTimelineSlot('thread-fake', 'first', 'voice-0', 'voice');
    await store.recordTimelineSlot('thread-fake', 'first', 'user-0', 'user');
  } finally { await store.close(); }
  const turns = [{ id: 'first', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'user-0', clientId: 'source-0', content: [{ type: 'text', text: 'fixture' }] },
    { type: 'mcpToolCall', id: 'voice-0', server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId }) }] } },
    { type: 'agentMessage', id: 'answer-0', text: 'fixture', phase: 'final_answer' },
  ] }, { id: 'second', status: 'completed', startedAt: 1700000001, items: [
    { type: 'userMessage', id: 'user-1', clientId: 'source-1', content: [{ type: 'text', text: 'fixture' }] },
    { type: 'agentMessage', id: 'answer-1', text: 'fixture', phase: 'final_answer' },
  ] }];
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 10 }));
  const partner = await f.createPartner();
  try {
    const reader = await nativeSyncReader(partner);
    try {
      const voice = voiceMessageId('turn:first', 'voice-0', audioId);
      const expected = ['source-0', voice, 'answer-0', 'source-1', 'answer-1'];
      await eventually(async () => reader.rows().length === expected.length);
      const rows = reader.rows();
      assert.deepEqual(rows.map(row => row.messageId), expected);
      assert.equal(rows.find(row => row.messageId === voice)?.createdAt, 10);
    } finally { await reader.close(); }

  } finally { await f.close(); }
});

test('a confirmed native source change repairs its generation before exposing recent rows', async () => {
  const f = await fixture();
  const turn = { id: 'turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'native-user', clientId: 'source', content: [{ type: 'text', text: 'before' }] },
    { type: 'agentMessage', id: 'answer', text: 'synthetic', phase: 'final_answer' },
  ] };
  const save = () => writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 10 }));
  await save();
  const binary = join(f.directory, 'fake-s2.mjs');
  const script = await readFile(fileURLToPath(new URL('./fake-controller-s2.mjs', import.meta.url)), 'utf8');
  await writeFile(binary, script.replace(/^#![^\n]*/u, `#!${process.execPath}`), { mode: 0o700 });
  let partner = await f.createPartner(), controller = createChatSyncController(partner, f.directory, binary, { verifyBinary: false });
  try {
    const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => !!(await controller.recent!())?.rows.some(row => row.messageId === 'source' && row.text === 'before'), 15_000);
    await eventually(async () => !!(await partner.historyStore.nativeChatSyncProgress(session, generation)).older?.done, 15_000);
    const oldStore = controller.storeId(); assert.ok(oldStore);
    await controller.close!(); await partner.close();
    turn.items[0]!.content![0]!.text = 'after'; await save();
    partner = await f.createPartner(); controller = createChatSyncController(partner, f.directory, binary, { verifyBinary: false });
    let sawOld = false;
    await eventually(async () => {
      const recent = await controller.recent!();
      if (recent?.rows.some(row => row.messageId === 'source' && row.text === 'before')) sawOld = true;
      return !!recent?.rows.some(row => row.messageId === 'source' && row.text === 'after');
    }, 15_000);
    assert.equal(sawOld, false);
    assert.notEqual(controller.storeId(), oldStore);
    assert.notEqual(await partner.historyStore.chatSyncGeneration(session), generation);
  } finally { await controller.close?.(); await partner.close(); await f.close(); }
});

test('a repeated completed merged input preserves its published generation and is not resent', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const paths = partnerPaths(f.workspace), ids = ['source-a', 'source-b'], texts = ['one', 'two'];
  await mkdir(paths.managedRoot, { recursive: true });
  const store = new Store(paths.database);
  try {
    for (const [index, id] of ids.entries()) {
      await store.admit(id, texts[index]!);
      await store.markObserved(id, { turn_id: 'merged-turn', item_id: 'merged-user', segment_index: index,
        text_offset: index * 4, text_length: 3 });
    }
  } finally { await store.close(); }
  const item = { type: 'userMessage', id: 'merged-user', clientId: `merged:${ids.join(',')}`, content: [{ type: 'text', text: 'one\ntwo' }] };
  const turn = { id: 'merged-turn', status: 'completed', startedAt: 1700000000, items: [item,
    { type: 'agentMessage', id: 'merged-answer', text: 'synthetic', phase: 'final_answer' }] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 10, active: null }));
  const binary = join(f.directory, 'fake-s2.mjs');
  const script = await readFile(fileURLToPath(new URL('./fake-controller-s2.mjs', import.meta.url)), 'utf8');
  await writeFile(binary, script.replace(/^#![^\n]*/u, `#!${process.execPath}`), { mode: 0o700 });
  const partner = await f.createPartner(), controller = createChatSyncController(partner, f.directory, binary, { verifyBinary: false });
  try {
    const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => (await controller.recent!())?.rows.filter(row => ids.includes(row.messageId)).length === 2, 15_000);
    await eventually(async () => !!(await partner.historyStore.nativeChatSyncProgress(session, generation)).older?.done, 15_000);
    await partner.historyIdle();
    const oldStore = controller.storeId(); assert.ok(oldStore);
    const before = (await f.requests()).length, version = partner.historyEventVersion();
    await f.streamCommand({ action: 'event', notification: { method: 'item/completed', params: { threadId: session, turnId: turn.id, completedAtMs: Date.now(), item } } });
    await eventually(async () => partner.historyEventVersion() > version); await partner.historyFence(); await partner.historyIdle();
    assert.equal(await partner.historyStore.chatSyncGeneration(session), generation);
    assert.equal(controller.storeId(), oldStore);
    const rows = (await controller.recent!())!.rows.filter(row => ids.includes(row.messageId));
    assert.deepEqual(rows.map(row => [row.messageId, row.text]), [['source-a', 'one'], ['source-b', 'two']]);
    assert.equal((await f.requests()).slice(before).filter(row => row.method === 'turn/start' || row.method === 'turn/steer').length, 0);
  } finally { await controller.close?.(); await partner.close(); await f.close(); }
});

test('live chat remains available while a confirmed changed generation is rebuilt', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const turns = Array.from({ length: 20 }, (_, index) => ({ id: `turn-${index}`, status: 'completed', startedAt: 1700000000 + index, items: [
    { type: 'userMessage', id: `user-${index}`, clientId: `source-${index}`, content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'agentMessage', id: `answer-${index}`, text: 'synthetic', phase: 'final_answer' },
  ] }));
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 50 }));
  const partner = await f.createPartner(), original = Store.prototype.finishMediaTurn;
  let release!: () => void, entered!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  try {
    const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
    await partner.historyIdle();
    Store.prototype.finishMediaTurn = async function (...args) {
      if (!held && args[1].historyId !== generation) { held = true; entered(); await gate; }
      return original.apply(this, args);
    };
    await f.streamCommand({ action: 'removeTurn', turnId: 'turn-19' });
    await waiting;
    assert.notEqual(await partner.historyStore.chatSyncGeneration(session), generation);
    const backend = createCodexChatBackend(partner), view = await backend.read();
    assert.equal(view.before, null);
    const operationId = crypto.randomUUID();
    await partner.submitNativeDelivery({ operationId, text: 'synthetic live input' });
    await eventually(async () => (await partner.lookupNativeDelivery(operationId))?.state === 'submitted');
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start').length, 1);
  } finally { release(); Store.prototype.finishMediaTurn = original; await partner.close(); await f.close(); }
});

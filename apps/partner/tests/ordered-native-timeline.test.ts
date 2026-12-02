import { nativeSyncReader } from './native-sync-reader-fixture.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { openChat } from '@lamplit/contracts/client';
import type { ChatMessage, ChatView } from '@lamplit/contracts';
import { fixtureImage } from './panels-seed.ts';
import { createWebServer } from './web-server.ts';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { startChatSyncFeed } from '../runtime/chat-sync-feed.ts';
import { transientProgress } from './chat-sync-progress-fixture.ts';
import { chatSchema } from '../runtime/chat-events.ts';
import { createStorePromise } from '@livestore/livestore';
import { makeAdapter } from '@livestore/adapter-node';
import type { openChatSyncWriter } from '../runtime/chat-sync-writer.ts';
import { Store } from '../runtime/store.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';
import { fixture, eventually } from './fixture.ts';

test('native sync follows native turns when admission order differs', async () => {
  const f = await fixture();
  const paths = partnerPaths(f.workspace); await mkdir(paths.managedRoot, { recursive: true });
  const metadata = new Store(paths.database);
  try { await metadata.ensureMessage('admitted-first', 1); await metadata.ensureMessage('admitted-second', 2); }
  finally { await metadata.close(); }
  const turn = (id: string, source: string) => ({ id, status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: `${id}-user`, clientId: source, content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'agentMessage', id: `${id}-answer`, text: 'synthetic', phase: 'final_answer' },
  ] });
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: 10, turns: [turn('native-first', 'admitted-second'), turn('native-second', 'admitted-first')] }));
  const partner = await f.createPartner();
  const sync = await createStorePromise({ storeId: 'order-fixture', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'order-fixture', storage: { type: 'in-memory' } }) });
  let feed: Awaited<ReturnType<typeof startChatSyncFeed>> | undefined;
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  let view: ChatView | undefined;
  const client = await openChat(new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`), value => { view = value; }, () => {});
  try {
    const backend = createCodexChatBackend(partner), sessionId = partner.historySession();
    const expected = ['admitted-second', 'native-first-answer', 'admitted-first', 'native-second-answer'];
    await eventually(async () => !!view);
    assert.equal(view!.before, null);
    const generation = await partner.historyStore.chatSyncGeneration(sessionId);
    feed = await startChatSyncFeed(backend, { store: sync } as Awaited<ReturnType<typeof openChatSyncWriter>>, sessionId, generation, () => {}, transientProgress(generation));
    const rows = () => sync.query({ query: 'SELECT messageId FROM chat_rows WHERE sessionId = ? ORDER BY orderKey,segmentIndex', bindValues: [sessionId] }) as Array<{ messageId: string }>;
    await eventually(async () => rows().length === expected.length);
    assert.deepEqual(rows().map(row => row.messageId), expected);
  } finally { client.close(); await app.close(); await feed?.close(); await sync.shutdownPromise(); await partner.close(); await f.close(); }
});
for (const count of [0, 35, 70]) test(`native text/image/voice/steering order survives ${count ? `${count} older rounds` : 'live read'} and restart`, async () => {
  const f = await fixture();
  const savedPath = join(f.directory, 'native-image.png'), audioId = 'b'.repeat(64);
  await writeFile(savedPath, fixtureImage);
  await mkdir(join(f.workspace, '.lamplit', 'audio'), { recursive: true });
  await writeFile(join(f.workspace, '.lamplit', 'audio', `${audioId}.mp3`), 'ID3 test-owned voice');
  const mixed: { id: string; status: string; startedAt: number; items: Array<Record<string, unknown>> } = { id: 'mixed-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'native-human', clientId: 'first-input', content: [{ type: 'text', text: 'first human' }] },
    { type: 'agentMessage', id: 'first-text', text: 'before image', phase: 'commentary' },
    { type: 'imageGeneration', id: 'image-slot', status: 'completed', savedPath, result: '' },
    { type: 'mcpToolCall', id: 'voice-tool', server: 'companion', tool: 'send_voice', status: 'completed', arguments: {}, appContext: null, pluginId: null, readOnlyHint: null, error: null, durationMs: 1, result: { _meta: null, structuredContent: null, content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId }) }] } },
    { type: 'userMessage', id: 'native-steer', clientId: 'steered-input', content: [{ type: 'text', text: 'steered human' }] },
    { type: 'agentMessage', id: 'last-text', text: 'after voice', phase: 'final_answer' },
  ] };
  const turns = [mixed, ...Array.from({ length: count }, (_, i) => ({ id: `later-${i}`, status: 'completed', startedAt: 1700000001 + i, items: [
    { type: 'userMessage', id: `user-${i}`, clientId: `input-${i}`, content: [{ type: 'text', text: `later ${i}` }] },
    { type: 'agentMessage', id: `answer-${i}`, text: `reply ${i}`, phase: 'final_answer' },
  ] }))];
  if (count === 70) {
    mixed.items.splice(3, 0, ...Array.from({ length: 9 }, (_, i) => ({ type: 'reasoning', id: `hidden-${i}`, summary: [], content: [] })));
    mixed.items.push(
      { type: 'userMessage', id: 'native-last-steer', clientId: 'last-steered-input', content: [{ type: 'text', text: 'last steer' }] },
      { type: 'agentMessage', id: 'after-last-steer', text: 'last reply', phase: 'final_answer' },
    );
    // Durable admission order need not keep one native turn contiguous: queued
    // inputs can precede steers consumed by the already active turn.
    const paths = partnerPaths(f.workspace); await mkdir(paths.managedRoot, { recursive: true });
    const store = new Store(paths.database);
    try {
      for (const id of ['first-input', ...Array.from({ length: 35 }, (_, i) => `input-${i}`), 'steered-input', ...Array.from({ length: 35 }, (_, i) => `input-${i + 35}`), 'last-steered-input']) {
        await store.ensureMessage(id, 1700000000000);
      }
      for (const [id, kind] of [['after-last-steer', 'text'], ['native-last-steer', 'user'], ['last-text', 'text'],
        ['native-steer', 'user'], ['voice-tool', 'voice'], ['image-slot', 'image'], ['first-text', 'text'], ['native-human', 'user']] as const) {
        await store.recordTimelineSlot('thread-fake', 'mixed-turn', id, kind);
      }
    } finally { await store.close(); }
  }
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: 100, turns }));
  try {
    for (let restart = 0; restart < 2; restart++) {
      const partner = await f.createPartner(), backend = createCodexChatBackend(partner), reader = await nativeSyncReader(partner);
      try {
      const view = await backend.read(); assert.equal(view.before, null);
      const expectedCount = count * 2 + (count === 70 ? 8 : 6);
      await eventually(async () => reader.rows().length === expectedCount, 20_000);
      const messages = reader.rows().map(row => ({ id: row.messageId, role: row.role, text: row.text,
        createdAt: row.createdAt, turnId: row.turnId, operationId: row.role === 'user' ? row.messageId : null, ...JSON.parse(row.renderJson) } as ChatMessage));
      if (count === 70) {
        const app = createWebServer(partner, join(f.directory, 'assets'));
        app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
        let socketView: ChatView | undefined;
        const connect = () => openChat(new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`), value => { socketView = value; }, () => {});
        let client = await connect();
        try {
          await eventually(async () => !!socketView);
          assert.equal(socketView!.before, null);
          client.close(); socketView = undefined; client = await connect();
          await eventually(async () => !!socketView);
          assert.equal(socketView!.before, null);
        } finally { client.close(); await app.close(); }
      }
      assert.equal(new Set(messages.map(m => m.id)).size, messages.length, 'history must not repeat turn entries');
      assert.equal(messages.length, count * 2 + (count === 70 ? 8 : 6));
      const entries = messages.filter(message => message.turnId === 'mixed-turn');
      assert.deepEqual(entries.map(message => message.id), ['first-input', 'first-text', `image:${createHash('sha256').update(JSON.stringify(['mixed-turn', 'image-slot'])).digest('hex')}`, `voice:${createHash('sha256').update(JSON.stringify(['turn:mixed-turn', 'voice-tool', audioId])).digest('hex')}`, 'steered-input', 'last-text', ...(count === 70 ? ['last-steered-input', 'after-last-steer'] : [])]);
      assert.equal(entries[2]!.imageState, 'ready'); assert.equal(entries[2]!.images?.length, 1);
      assert.deepEqual(entries[3]!.voice, { id: audioId });
      assert.equal(entries[1]!.images, undefined); assert.equal(entries[5]!.images, undefined);
      assert.equal((await f.requests()).some(request => request.method === 'turn/start'), false);
      } finally { await reader.close(); await partner.close(); }
    }
  } finally { await f.close(); }
});

test('shared socket publishes its receipt while native sync records the completed input and reply', async () => {
  const f = await fixture(), partner = await f.createPartner();
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const frames: string[] = []; let view: ChatView | undefined;
  const socket = new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`);
  socket.addEventListener('message', event => frames.push(String(event.data)));
  const client = await openChat(socket, value => { view = value; }, () => {});
  const reader = await nativeSyncReader(partner);
  try {
    const operationId = crypto.randomUUID(); await client.submit({ operationId, text: 'native view update' }).catch(() => {});
    await eventually(async () => (await client.lookup(operationId))?.state === 'submitted');
    await eventually(async () => reader.rows().some(row => row.role === 'agent') && reader.rows().some(row => row.messageId === operationId));
    assert.equal(view?.before, null);
    assert.equal(frames.some(frame => JSON.parse(frame).type === 'timeline'), false);
  } finally { await reader.close(); client.close(); await app.close(); await f.close(); }
});

test('recorded slots do not reorder finalized native items', async () => {
  const f = await fixture();
  const paths = partnerPaths(f.workspace); await mkdir(paths.managedRoot, { recursive: true });
  const store = new Store(paths.database);
  try {
    await store.recordTimelineSlot('thread-fake', 'slot-turn', 'slot-answer', 'text');
    await store.recordTimelineSlot('thread-fake', 'slot-turn', 'slot-user', 'user');
    await store.recordTimelineSlot('thread-fake', 'missed-turn', 'missed-answer', 'text');
  } finally { await store.close(); }
  const turn = (id: string) => ({ id: `${id}-turn`, status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: `${id}-user`, clientId: `${id}-source`, content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'agentMessage', id: `${id}-answer`, text: 'synthetic', phase: 'final_answer' },
  ] });
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: 10, turns: [
    turn('slot'), turn('missed'),
    { id: 'notice-turn', status: 'failed', startedAt: 1700000000, items: [
      { type: 'userMessage', id: 'notice-user', clientId: 'notice-source', content: [{ type: 'text', text: 'synthetic' }] },
    ] },
    { id: 'no-source-turn', status: 'failed', startedAt: 1700000000, items: [] },
  ] }));
  const partner = await f.createPartner();
  try {
    const reader = await nativeSyncReader(partner);
    try {
      await eventually(async () => reader.rows().length === 6);
      assert.deepEqual(reader.rows().map(row => row.messageId), [
      'slot-source', 'slot-answer', 'missed-source', 'missed-answer', 'notice-source', 'turn:notice-turn:status',
      ]);
    } finally { await reader.close(); }
  } finally { await partner.close(); await f.close(); }
});

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fixture, eventually } from './fixture.ts';
import { readIndexedMediaPage } from '../runtime/indexed-conversation-media.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';
import { Store } from '../runtime/store.ts';
import { createWebServer } from './web-server.ts';
import { stageTestFiles } from './file-fixture.ts';
import { historyMediaCollection, readMediaIndexPage, readMediaIndexView } from '../runtime/media-index.ts';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { fixtureImage } from './panels-seed.ts';
import { voiceMessageId } from '../runtime/conversation-media.ts';
import { CodexAppServerClient } from '@jaminzhou/codex-app-server-client';

test('a restarted active turn retains every persisted voice in the media directory', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const paths = partnerPaths(f.workspace);
  await mkdir(paths.managedRoot, { recursive: true });
  const photo = { id: 'f'.repeat(64), filename: 'synthetic.png', path: join(f.directory, 'synthetic.png'), mediaType: 'image/png', created: 1, origin: 'historical', available: false };
  await writeFile(paths.conversationImages, JSON.stringify([photo]));
  const prior = { id: 'prior', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'prior-user', clientId: 'prior-source', content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'agentMessage', id: 'prior-answer', phase: 'final_answer', text: 'synthetic' },
  ] };
  const save = (turns: object[], active: string | null) => writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100, active }));
  await save([prior], null);
  let partner = await f.createPartner();
  const advance = Store.prototype.advanceMediaPage;
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  let app: ReturnType<typeof createWebServer> | undefined;
  const mcp = new Client({ name: 'active-media-restart-test', version: '1' });
  try {
    const session = partner.historySession();
    await partner.historyIdle();
    await partner.close();
    const voices = Array.from({ length: 35 }, (_, i) => ({ type: 'mcpToolCall', id: `active-voice-${i}`, server: 'companion', tool: 'send_voice', arguments: { title: 'never infer' }, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: (i + 1).toString(16).padStart(64, '0'),
        title: i === 0 ? undefined : i === 1 ? 'invalid\nline' : 'restored-' + i }) }] } }));
    await save([prior, { id: 'active', status: 'inProgress', startedAt: 1700000001, items: [
      { type: 'userMessage', id: 'active-user', clientId: 'active-source', content: [{ type: 'text', text: 'synthetic' }] }, ...voices,
    ] }], 'active');
    f.appServer.env.FAKE_RESUME_ACTIVE = 'true';
    let pages = 0;
    Store.prototype.advanceMediaPage = async function (...args) {
      const next = await advance.apply(this, args);
      if (++pages === 2) { entered(); await gate; }
      return next;
    };
    partner = await f.createPartner();
    await waiting;
    app = createWebServer(partner, join(f.directory, 'assets'));
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../runtime/companion-mcp.ts', import.meta.url)), f.workspace], stderr: 'ignore' }));
    const list = (kind: 'voice' | 'file', cursor?: string) => mcp.callTool({ name: 'list_conversation_media', arguments: { kind, ...(cursor ? { cursor } : {}) } });
    for (const kind of ['voice', 'file'] as const) {
      assert.notEqual((await fetch(`${base}/api/conversation-media?sessionId=${session}&kind=${kind}`)).status, 200);
      assert.equal((await list(kind)).isError, true);
    }
    assert.deepEqual((await partner.sharedAlbum({ limit: 10 })).images.map(image => image.catalogueId), [photo.id]);
    release(); Store.prototype.advanceMediaPage = advance;
    await partner.historyIdle();
    const page = await partner.conversationMedia(session, 'voice');
    const all = [...page.items, ...(page.nextCursor ? (await partner.conversationMedia(session, 'voice', page.nextCursor)).items : [])] as Array<{ messageId: string }>;
    assert.equal(all.length, 35);
    assert.equal(new Set(all.map(item => item.messageId)).size, 35);
    const expected = voices.map(voice => voiceMessageId('turn:active', voice.id, JSON.parse(voice.result.content[0]!.text).audioId)).sort().reverse();
    assert.deepEqual(all.map(item => item.messageId), expected);
    const readTitles = (cursor?: string) => partner.conversationMedia(session, 'voice', cursor, true);
    const titled = await readTitles();
    const restored = [...titled.items, ...(await readTitles(titled.nextCursor!)).items] as Array<{ voice: { id: string; title?: string } }>;
    assert.equal(restored.length, 35);
    for (const { voice } of restored) {
      const i = parseInt(voice.id, 16) - 1;
      assert.deepEqual(voice, i < 2 ? { id: voice.id } : { id: voice.id, title: 'restored-' + i });
    }
    const httpOne = await fetch(`${base}/api/conversation-media?sessionId=${session}&kind=voice`);
    assert.equal(httpOne.status, 200);
    const first = await httpOne.json() as { items: Array<{ messageId: string }>; nextCursor: string };
    const second = await (await fetch(`${base}/api/conversation-media?sessionId=${session}&kind=voice&cursor=${encodeURIComponent(first.nextCursor)}`)).json() as typeof first;
    assert.deepEqual([...first.items, ...second.items].map(item => item.messageId), expected);
    const parse = (result: Awaited<ReturnType<typeof list>>) => JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as typeof first;
    const mcpFirst = parse(await list('voice')), mcpSecond = parse(await list('voice', mcpFirst.nextCursor));
    assert.deepEqual([...mcpFirst.items, ...mcpSecond.items].map(item => item.messageId), expected);
  } finally { release(); Store.prototype.advanceMediaPage = advance; await mcp.close().catch(() => {}); await app?.close(); await partner.close(); await f.close(); }
});

test('an evicted voice handles a duplicate and a scoped native failure correction', async t => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  const partner = await f.createPartner(), session = partner.historySession();
  const members = Store.prototype.voiceMembersForItem;
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  let app: ReturnType<typeof createWebServer> | undefined;
  const mcp = new Client({ name: 'indexed-voice-correction-test', version: '1' });
  try {
    const operationId = crypto.randomUUID();
    await partner.submitNativeDelivery({ operationId, text: 'synthetic' });
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    const voices = Array.from({ length: 35 }, (_, i) => ({ type: 'mcpToolCall', id: `indexed-voice-${i}`, server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: (i + 1).toString(16).padStart(64, '0') }) }] } }));
    await f.streamCommand({ action: 'timeline', entries: voices.map(item => ({ method: 'item/completed', item })) });
    await f.streamCommand({ action: 'complete', text: 'synthetic final' });
    const native = await f.nativeState(), turnId = native.turns.at(-1).id;
    const generation = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => { const scan = await partner.historyStore.mediaScanState(session, generation); return scan.complete && scan.latest?.turnId === turnId; });
    await partner.historyIdle();
    assert.equal(partner.historyTurns().includes(turnId), false, 'the indexed turn is released from the live projection');

    const oldId = voiceMessageId(`turn:${turnId}`, voices[0]!.id, '1'.padStart(64, '0'));
    const all = async () => {
      const first = await partner.conversationMedia(session, 'voice');
      return [...first.items, ...(first.nextCursor ? (await partner.conversationMedia(session, 'voice', first.nextCursor)).items : [])] as Array<{ messageId: string }>;
    };
    await eventually(async () => (await all().catch(() => [])).length === 35);
    const initial = await all(); assert.equal(initial.length, 35); assert.ok(initial.some(item => item.messageId === oldId));
    let offset = (await f.requests()).length, version = partner.historyEventVersion();
    await f.streamCommand({ action: 'event', notification: { method: 'item/completed', params: { threadId: session, turnId, completedAtMs: Date.now(), item: voices[0] } } });
    await eventually(async () => partner.historyEventVersion() > version); await partner.historyFence(); await partner.historyIdle();
    const duplicateRows = (await f.requests()).slice(offset);
    t.diagnostic(JSON.stringify(duplicateRows.filter(row => row.method === 'thread/items/list').map(row => ({ method: row.method, params: row.params }))));
    assert.equal(duplicateRows.filter(row => row.method === 'thread/items/list').length, 0);
    assert.equal(await partner.historyStore.chatSyncGeneration(session), generation);
    assert.deepEqual((await all()).map(item => item.messageId), initial.map(item => item.messageId));
    // A failed notification alone is not evidence: the keyed native item is
    // still completed, and a temporarily unavailable keyed read is unknown.
    const failedNotice = { ...voices[0], status: 'failed', result: null };
    const originalCall = CodexAppServerClient.prototype.call;
    try {
      const call = originalCall as unknown as (this: CodexAppServerClient, method: string, ...args: unknown[]) => Promise<unknown>;
      CodexAppServerClient.prototype.call = async function (this: CodexAppServerClient, method: unknown, ...args: unknown[]) {
        if (method === 'thread/items/read' && (args[0] as { itemIds?: string[] }).itemIds?.includes(voices[0]!.id)) throw new Error('synthetic native unavailable');
        return call.call(this, method as string, ...args);
      } as typeof originalCall;
      version = partner.historyEventVersion();
      await f.streamCommand({ action: 'event', notification: { method: 'item/completed', params: { threadId: session, turnId, completedAtMs: Date.now(), item: failedNotice } } });
      await eventually(async () => partner.historyEventVersion() > version); await partner.historyFence(); await partner.historyIdle();
      assert.deepEqual((await all()).map(item => item.messageId), initial.map(item => item.messageId));
    } finally { CodexAppServerClient.prototype.call = originalCall; }
    version = partner.historyEventVersion();
    await f.streamCommand({ action: 'event', notification: { method: 'item/completed', params: { threadId: session, turnId, completedAtMs: Date.now(), item: failedNotice } } });
    await eventually(async () => partner.historyEventVersion() > version); await partner.historyFence(); await partner.historyIdle();
    assert.deepEqual((await all()).map(item => item.messageId), initial.map(item => item.messageId));
    app = createWebServer(partner, join(f.directory, 'assets'));
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}/api/conversation-media?sessionId=${session}&kind=voice`;
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../runtime/companion-mcp.ts', import.meta.url)), f.workspace], stderr: 'ignore' }));
    const list = (cursor?: string) => mcp.callTool({ name: 'list_conversation_media', arguments: { kind: 'voice', ...(cursor ? { cursor } : {}) } });
    Store.prototype.voiceMembersForItem = async function (...args) {
      entered(); await gate; return members.apply(this, args);
    };
    offset = (await f.requests()).length; version = partner.historyEventVersion();
    await f.streamCommand({ action: 'correct', turnId, item: { ...voices[0], status: 'failed', result: null } });
    await eventually(async () => partner.historyEventVersion() > version); await partner.historyFence(); await waiting;
    const detected = (await f.requests()).slice(offset);
    assert.equal(detected.filter(row => row.method === 'thread/items/list').length, 0);
    assert.equal((await list()).isError, undefined);
    // A newer completion arriving while the failed check is held must fence
    // its delayed removal, even before that check reads the native item.
    version = partner.historyEventVersion();
    await f.streamCommand({ action: 'correct', turnId, item: voices[0] });
    await eventually(async () => partner.historyEventVersion() > version); await partner.historyFence();
    release(); Store.prototype.voiceMembersForItem = members; await partner.historyIdle();
    assert.deepEqual((await all()).map(item => item.messageId), initial.map(item => item.messageId));
    version = partner.historyEventVersion();
    await f.streamCommand({ action: 'correct', turnId, item: { ...voices[0], status: 'failed', result: null } });
    await eventually(async () => partner.historyEventVersion() > version); await partner.historyFence();
    await eventually(async () => (await all()).length === 34);
    const after = await all();
    assert.deepEqual(after.map(item => item.messageId), initial.filter(item => item.messageId !== oldId).map(item => item.messageId));
    assert.equal((await partner.lookupNativeDelivery(operationId))?.state, 'submitted');
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start').length, 1);
    assert.equal(await partner.historyStore.chatSyncGeneration(session), generation);
    const response = await fetch(url); assert.equal(response.status, 200);
    const one = await response.json() as { items: Array<{ messageId: string }>; nextCursor: string };
    const two = await (await fetch(`${url}&cursor=${encodeURIComponent(one.nextCursor)}`)).json() as typeof one;
    assert.deepEqual([...one.items, ...two.items].map(item => item.messageId), after.map(item => item.messageId));
    const parse = (result: Awaited<ReturnType<typeof list>>) => JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as typeof one;
    const mcpOne = parse(await list()), mcpTwo = parse(await list(mcpOne.nextCursor));
    assert.deepEqual([...mcpOne.items, ...mcpTwo.items].map(item => item.messageId), after.map(item => item.messageId));
    const methods = ['thread/turns/list', 'thread/items/list', 'thread/items/read'];
    const stats = (rows: Array<Record<string, unknown>>) => ({ calls: Object.fromEntries(methods.map(method => [method, rows.filter(row => row.method === method).length])),
      bytes: rows.filter(row => methods.includes(String(row.fixtureResponseMethod))).reduce((sum, row) => sum + Number(row.fixtureResponseBytes), 0) });
    t.diagnostic(JSON.stringify({ duplicate: stats(duplicateRows), correctionDetection: stats(detected), correctionAndRepair: stats((await f.requests()).slice(offset)) }));
  } finally { release(); Store.prototype.voiceMembersForItem = members; await mcp.close().catch(() => {}); await app?.close(); await partner.close(); await f.close(); }
});

test('a failed voice followed by a distinct successful call publishes only the successful voice', async t => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  const partner = await f.createPartner(), session = partner.historySession();
  let app: ReturnType<typeof createWebServer> | undefined;
  const mcp = new Client({ name: 'indexed-voice-addition-test', version: '1' });
  try {
    const operationId = crypto.randomUUID(); await partner.submitNativeDelivery({ operationId, text: 'synthetic' });
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    const voices = Array.from({ length: 4 }, (_, i) => ({ type: 'mcpToolCall', id: `added-voice-${i}`, server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: (i + 1).toString(16).padStart(64, '0') }) }] } }));
    await f.streamCommand({ action: 'timeline', entries: voices.slice(0, 3).map((item, index) => ({ method: 'item/completed', item: index === 0 ? { ...item, status: 'failed', result: null } : item })) });
    await eventually(async () => (await partner.conversationMedia(session, 'voice').catch(() => undefined))?.items.length === 2);
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: voices[3] }] });
    await f.streamCommand({ action: 'complete', text: 'synthetic final' });
    const native = await f.nativeState(), turnId = native.turns.at(-1).id;
    await eventually(async () => partner.historyActiveTurn() === null);
    await partner.historyFence();
    const oldGeneration = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => { const scan = await partner.historyStore.mediaScanState(session, oldGeneration); return scan.complete && scan.latest?.turnId === turnId; });
    await partner.historyIdle();
    await eventually(async () => !partner.historyTurns().includes(turnId));
    const initial = await partner.conversationMedia(session, 'voice'); assert.equal(initial.items.length, 3);
    const expectedId = voiceMessageId(`turn:${turnId}`, voices[3]!.id, '4'.padStart(64, '0'));
    const failedId = voiceMessageId(`turn:${turnId}`, voices[0]!.id, '1'.padStart(64, '0'));
    assert.equal((initial.items as Array<{ messageId: string }>).filter(item => item.messageId === expectedId).length, 1);
    assert.equal((initial.items as Array<{ messageId: string }>).some(item => item.messageId === failedId), false);
    const offset = (await f.requests()).length, version = partner.historyEventVersion();
    await f.streamCommand({ action: 'event', notification: { method: 'item/completed', params: { threadId: session, turnId, completedAtMs: Date.now(), item: voices[3] } } });
    await eventually(async () => partner.historyEventVersion() > version); await partner.historyFence(); await partner.historyIdle();
    assert.equal((await partner.conversationMedia(session, 'voice')).items.length, 3);
    assert.equal(await partner.historyStore.chatSyncGeneration(session), oldGeneration);
    assert.equal((await f.requests()).slice(offset).filter(row => row.method === 'thread/items/list').length, 0);
    assert.equal((await partner.lookupNativeDelivery(operationId))?.state, 'submitted');
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start').length, 1);
    app = createWebServer(partner, join(f.directory, 'assets')); app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}/api/conversation-media?sessionId=${session}&kind=voice`;
    const response = await fetch(url); assert.equal(response.status, 200);
    const http = await response.json() as { items: Array<{ messageId: string }> };
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../runtime/companion-mcp.ts', import.meta.url)), f.workspace], stderr: 'ignore' }));
    const result = await mcp.callTool({ name: 'list_conversation_media', arguments: { kind: 'voice' } });
    const mcpItems = (JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as typeof http).items;
    assert.equal(http.items.length, 3); assert.ok(http.items.some(item => item.messageId === expectedId));
    assert.deepEqual(mcpItems.map(item => item.messageId), http.items.map(item => item.messageId));
    const rows = (await f.requests()).slice(offset), methods = ['thread/turns/list', 'thread/items/list', 'thread/items/read'];
    t.diagnostic(JSON.stringify({ calls: Object.fromEntries(methods.map(method => [method, rows.filter(row => row.method === method).length])),
      bytes: rows.filter(row => methods.includes(String(row.fixtureResponseMethod))).reduce((sum, row) => sum + Number(row.fixtureResponseBytes), 0) }));
  } finally { await mcp.close().catch(() => {}); await app?.close(); await partner.close(); await f.close(); }
});

for (const change of ['added', 'failed', 'terminal'] as const) test(`active media scan retries after a concurrent ${change} notification`, async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const prior = { id: 'concurrent-prior', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'concurrent-prior-user', clientId: 'concurrent-prior-source', content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'agentMessage', id: 'concurrent-prior-answer', phase: 'final_answer', text: 'synthetic' },
  ] };
  const save = (turns: object[], active: string | null, streamingItem?: string) => writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100, active, streamingItem }));
  await save([prior], null);
  let partner = await f.createPartner();
  const advance = Store.prototype.advanceMediaPage;
  let release!: () => void, entered!: () => void, held = false; const passes = new Set<string>();
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  try {
    const session = partner.historySession();
    await partner.historyIdle();
    await partner.close();
    const voices = Array.from({ length: 12 }, (_, i) => ({ type: 'mcpToolCall', id: `concurrent-voice-${i}`, server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: (i + 1).toString(16).padStart(64, '0') }) }] } }));
    await save([prior, { id: 'concurrent-active', status: 'inProgress', startedAt: 1700000001, items: [
      { type: 'userMessage', id: 'concurrent-user', clientId: 'concurrent-source', content: [{ type: 'text', text: 'synthetic' }] }, ...voices,
      { type: 'agentMessage', id: 'concurrent-stream', phase: 'final_answer', text: '' },
    ] }], 'concurrent-active', 'concurrent-stream');
    f.appServer.env.FAKE_RESUME_ACTIVE = 'true';
    Store.prototype.advanceMediaPage = async function (...args) {
      if (args[1].current) passes.add(args[1].current.pass);
      const next = await advance.apply(this, args);
      if (!held) { held = true; entered(); await gate; }
      return next;
    };
    partner = await f.createPartner();
    await waiting;
    await partner.historyRefreshContext(true);
    const beforeNotifications = (await f.requests()).length;
    const version = partner.historyEventVersion();
    if (change === 'added') {
      const operationId = crypto.randomUUID();
      await partner.submitNativeDelivery({ operationId, text: 'synthetic input during media scan' });
      await eventually(async () => (await f.requests()).filter(row => row.method === 'turn/steer' && (row.params as { clientUserMessageId?: string }).clientUserMessageId === operationId).length === 1);
    }
    if (change === 'terminal') await f.streamCommand({ action: 'complete', text: 'synthetic final' });
    else {
      const item = change === 'added' ? { ...voices[0]!, id: 'concurrent-added', result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: 'f'.repeat(64) }) }] } }
        : { ...voices[0]!, status: 'failed', result: null };
      await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item }] });
    }
    await eventually(async () => partner.historyEventVersion() > version);
    await partner.historyFence();
    if (change !== 'terminal') {
      const reads = (await f.requests()).slice(beforeNotifications).filter(row => row.method === 'thread/items/list' && (row.params as { turnId?: string }).turnId === 'concurrent-active');
      assert.equal(reads.length, 0, `live notifications must not reload the active turn: ${JSON.stringify(reads.map(row => row.params))}`);
    }
    release();
    await partner.historyIdle();
    const page = await partner.conversationMedia(session, 'voice');
    const actual = page.items as Array<{ messageId: string }>;
    const expectedVoices = change === 'failed' ? voices.slice(1) : voices;
    const expected = expectedVoices.map(voice => voiceMessageId('turn:concurrent-active', voice.id, JSON.parse(voice.result.content[0]!.text).audioId));
    if (change === 'added') expected.push(voiceMessageId('turn:concurrent-active', 'concurrent-added', 'f'.repeat(64)));
    assert.deepEqual(actual.map(item => item.messageId), expected.sort().reverse());
    if (change !== 'terminal') assert.ok(passes.size >= 2);
  } finally { release(); Store.prototype.advanceMediaPage = advance; await partner.close(); await f.close(); }
});

test('a confirmed native rollback revokes the old media reader until the new generation is complete', async () => {
  const f = await fixture();
  const voice = { type: 'mcpToolCall', id: 'removed-voice', server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
    result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: 'a'.repeat(64) }) }] } };
  const turn = (id: string, extra: object[] = []) => ({ id, status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: `${id}-user`, clientId: `${id}-source`, content: [{ type: 'text', text: 'synthetic' }] }, ...extra,
  ] });
  const save = (turns: object[]) => writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 10 }));
  await save([turn('kept'), turn('removed', [voice])]);
  let partner = await f.createPartner();
  const paths = partnerPaths(f.workspace), read = () => readIndexedMediaPage(paths.database, join(paths.managedRoot, 'thread.json'), 'thread-fake', 'voice');
  const original = Store.prototype.finishMediaTurn;
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const mcp = new Client({ name: 'media-generation-test', version: '1' });
  await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../runtime/companion-mcp.ts', import.meta.url)), f.workspace], stderr: 'ignore' }));
  const list = () => mcp.callTool({ name: 'list_conversation_media', arguments: { kind: 'voice' } });
  let app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  let url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}/api/conversation-media?sessionId=thread-fake&kind=voice`;
  try {
    await eventually(async () => (await read().catch(() => undefined))?.items.length === 1);
    const first = await read(); assert.equal(first.items.length, 1);
    const oldGeneration = await partner.historyStore.chatSyncGeneration('thread-fake');
    assert.equal((await list()).isError, undefined);
    assert.equal((await fetch(url)).status, 200);
    await app.close(); await partner.close();
    await save([turn('kept')]);
    Store.prototype.finishMediaTurn = async function (...args) {
      entered(); await gate; return original.apply(this, args);
    };
    partner = await f.createPartner();
    app = createWebServer(partner, join(f.directory, 'assets'));
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}/api/conversation-media?sessionId=thread-fake&kind=voice`;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([waiting, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Media rebuild did not begin')), 3000); })]); }
    finally { if (timeout) clearTimeout(timeout); }
    assert.notEqual(await partner.historyStore.chatSyncGeneration('thread-fake'), oldGeneration);
    await assert.rejects(read(), /unavailable/);
    assert.equal((await list()).isError, true);
    assert.notEqual((await fetch(url)).status, 200);
    release();
    await eventually(async () => (await read().catch(() => undefined))?.items.length === 0);
    assert.deepEqual((await read()).items, []);
    const after = await list(); assert.notEqual(after.isError, true);
    assert.deepEqual(JSON.parse((after.content as Array<{ text: string }>)[0]!.text).items, []);
    const response = await fetch(url); assert.equal(response.status, 200); assert.deepEqual((await response.json() as { items: unknown[] }).items, []);
  } finally { release(); Store.prototype.finishMediaTurn = original; await mcp.close(); await app.close(); await partner.close(); await f.close(); }
});

test('a burst of voice items does not repeatedly rewrite the growing media turn', async t => {
  const f = await fixture(); f.appServer.env.FAKE_VOICE_COUNT = '35';
  const partner = await f.createPartner(), original = Store.prototype.replaceMediaIndexTurn, originalWrite = Store.prototype.writeMediaIndex, originalUpdate = Store.prototype.updateLiveMediaMembers, originalAdvance = Store.prototype.advanceMediaPage;
  await partner.historyIdle();
  let written = 0, replaced = 0, incremental = 0, direct = 0, replacementCalls = 0, updateCalls = 0, scanWrites = 0;
  Store.prototype.replaceMediaIndexTurn = async function (...args) {
    const count = args[3].filter(entry => entry.kind === 'voice').length; written += count; replaced += count; if (count) replacementCalls++;
    return original.apply(this, args);
  };
  Store.prototype.writeMediaIndex = async function (...args) {
    const count = args[1].filter(entry => entry.kind === 'voice').length; written += count; direct += count;
    return originalWrite.apply(this, args);
  };
  Store.prototype.updateLiveMediaMembers = async function (...args) {
    const count = args[3].upsert.filter(entry => entry.kind === 'voice').length + args[3].remove.filter(entry => entry.kind === 'voice').length;
    written += count; incremental += count; if (count) updateCalls++;
    return originalUpdate.apply(this, args);
  };
  Store.prototype.advanceMediaPage = async function (...args) {
    scanWrites += args[3].filter(entry => entry.kind === 'voice').length;
    return originalAdvance.apply(this, args);
  };
  try {
    await partner.submit(crypto.randomUUID(), 'send voice');
    await eventually(async () => (await f.nativeState()).turns.some((turn: { status: string; items: Array<{ tool?: string }> }) => turn.status === 'completed' && turn.items.filter(item => item.tool === 'send_voice').length === 35));
    await partner.historyFence(); await partner.historyIdle();
    t.diagnostic(`35 completed native voice items caused ${written} live membership writes: ${incremental} in ${updateCalls} item updates, ${replaced} in ${replacementCalls} whole-turn replacements, ${direct} direct upserts; history backfill wrote ${scanWrites} voice entries`);
    assert.equal(incremental, 35);
    assert.equal(replaced, 0);
    assert.equal(direct, 0);
    assert.equal(scanWrites, 35);
    const result = await partner.conversationMedia(partner.historySession(), 'voice');
    assert.equal(result.items.length, 30); assert.ok(result.nextCursor);
    assert.equal((await partner.conversationMedia(partner.historySession(), 'voice', result.nextCursor)).items.length, 5);
  } finally { Store.prototype.replaceMediaIndexTurn = original; Store.prototype.writeMediaIndex = originalWrite; Store.prototype.updateLiveMediaMembers = originalUpdate; Store.prototype.advanceMediaPage = originalAdvance; await partner.close(); await f.close(); }
});

test('a corrected completed voice item is removed from the live directory', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner();
  const voice = { type: 'mcpToolCall', id: 'corrected-voice', server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
    result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: 'a'.repeat(64) }) }] } };
  try {
    await partner.submit(crypto.randomUUID(), 'synthetic');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    const neighbors = Array.from({ length: 35 }, (_, i) => ({ ...voice, id: `other-voice-${i}`,
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: (i + 1).toString(16).padStart(64, '0') }) }] } }));
    await f.streamCommand({ action: 'timeline', entries: [...neighbors, voice].map(item => ({ method: 'item/completed', item })) });
    const all = async () => {
      const page = await partner.conversationMedia(partner.historySession(), 'voice');
      return [...page.items, ...(page.nextCursor ? (await partner.conversationMedia(partner.historySession(), 'voice', page.nextCursor)).items : [])] as Array<{ messageId: string }>;
    };
    await eventually(async () => (await all().catch(() => undefined))?.length === 36);
    const before = await all();
    const originalUpdate = Store.prototype.updateLiveMediaMembers;
    let repeatedWrites = 0;
    Store.prototype.updateLiveMediaMembers = async function (...args) {
      repeatedWrites += args[3].remove.length + args[3].upsert.length;
      return originalUpdate.apply(this, args);
    };
    try {
      await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: voice }] });
      await partner.historyFence();
      assert.equal(repeatedWrites, 0);
    } finally { Store.prototype.updateLiveMediaMembers = originalUpdate; }
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: { ...voice, status: 'failed', result: null } }] });
    await partner.historyFence();
    await partner.historyIdle();
    const after = await all();
    assert.equal(after.length, 35);
    const removed = before.filter(entry => !after.some(current => current.messageId === entry.messageId));
    assert.equal(removed.length, 1);
    assert.deepEqual(after.map(entry => entry.messageId), before.filter(entry => entry.messageId !== removed[0]!.messageId).map(entry => entry.messageId));
  } finally { await partner.close(); await f.close(); }
});

test('one active voice item reconciles multiple paged members without rewriting unchanged members', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner();
  const audio = (n: number) => n.toString(16).padStart(64, '0');
  let firstTitle = 'original';
  const item = (ids: number[]) => ({ type: 'mcpToolCall', id: 'multi-voice', server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
    result: { content: ids.map(n => ({ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: audio(n), title: n === 1 ? firstTitle : 'title-' + n }) })) } });
  const originalRead = Store.prototype.voiceMembersForItem, originalWrite = Store.prototype.updateLiveMediaMembers;
  let reads = 0, removed = 0, upserted = 0;
  try {
    await partner.submit(crypto.randomUUID(), 'synthetic');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    const send = async (ids: number[]) => { await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: item(ids) }] }); await partner.historyFence(); };
    await send(Array.from({ length: 12 }, (_, i) => i + 1));
    const all = async () => {
      const first = await partner.conversationMedia(partner.historySession(), 'voice');
      return [...first.items, ...(first.nextCursor ? (await partner.conversationMedia(partner.historySession(), 'voice', first.nextCursor)).items : [])] as Array<{ messageId: string }>;
    };
    await eventually(async () => (await all().catch(() => undefined))?.length === 12);
    Store.prototype.voiceMembersForItem = async function (...args) { reads++; return originalRead.apply(this, args); };
    Store.prototype.updateLiveMediaMembers = async function (...args) { removed += args[3].remove.length; upserted += args[3].upsert.length; return originalWrite.apply(this, args); };
    await send(Array.from({ length: 12 }, (_, i) => i + 1));
    assert.equal(reads, 2); assert.equal(removed, 0); assert.equal(upserted, 0);
    firstTitle = 'corrected';
    await send(Array.from({ length: 12 }, (_, i) => i + 1));
    assert.equal(upserted, 1);
    const page = await partner.conversationMedia(partner.historySession(), 'voice', undefined, true);
    const voices = page.items as Array<{ voice: { id: string; title: string } }>;
    for (const { voice } of voices) {
      const n = parseInt(voice.id, 16);
      assert.equal(voice.title, n === 1 ? 'corrected' : 'title-' + n);
    }
    upserted = 0;
    reads = 0;
    await send(Array.from({ length: 12 }, (_, i) => i + 2));
    assert.equal(reads, 2); assert.equal(removed, 1); assert.equal(upserted, 1);
    await partner.historyIdle();
    assert.equal((await all()).length, 12);
  } finally {
    Store.prototype.voiceMembersForItem = originalRead; Store.prototype.updateLiveMediaMembers = originalWrite;
    await partner.close(); await f.close();
  }
});

test('a long active turn retains a bounded window and corrects an evicted voice', async t => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  let partner = await f.createPartner();
  let app: ReturnType<typeof createWebServer> | undefined;
  const mcp = new Client({ name: 'active-window-restart-test', version: '1' });
  const slots = Store.prototype.timelineSlots, completed = Store.prototype.completedChatItems;
  let maxSlotIds = 0, maxCompletedIds = 0;
  Store.prototype.timelineSlots = async function (...args) { maxSlotIds = Math.max(maxSlotIds, args[2]?.length ?? 0); return slots.apply(this, args); };
  Store.prototype.completedChatItems = async function (...args) { maxCompletedIds = Math.max(maxCompletedIds, args[1]?.length ?? 0); return completed.apply(this, args); };
  try {
    await partner.submit(crypto.randomUUID(), 'synthetic');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    const turnId = (await f.nativeState()).active;
    const voices = Array.from({ length: 80 }, (_, i) => ({ type: 'mcpToolCall', id: `window-voice-${i}`, server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: (i + 1).toString(16).padStart(64, '0') }) }] } }));
    let sent = 0;
    for (const count of [4, 40, 80]) {
      await f.streamCommand({ action: 'timeline', entries: voices.slice(sent, count).flatMap(item => [
        { method: 'item/started', item: { ...item, status: 'inProgress', result: null } }, { method: 'item/completed', item },
      ]) });
      await partner.historyFence(); sent = count;
      const result = (await partner.snapshot()).results.find(value => value.turnId === turnId);
      assert.ok(result); assert.ok(result.voices.length <= 64);
      t.diagnostic(JSON.stringify({ sent: count, visibleVoices: result.voices.length, maxSlotIds, maxCompletedIds }));
    }
    const oldId = voiceMessageId(`turn:${turnId}`, voices[0]!.id, '1'.padStart(64, '0'));
    const all = async () => {
      const items: Array<{ messageId: string }> = []; let cursor: string | undefined;
      do { const page = await partner.conversationMedia(partner.historySession(), 'voice', cursor); items.push(...page.items as Array<{ messageId: string }>); cursor = page.nextCursor ?? undefined; } while (cursor);
      return items;
    };
    await eventually(async () => (await all().catch(() => undefined))?.length === 80);
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: voices[0] }] }); await partner.historyFence();
    await partner.historyIdle();
    assert.equal((await all()).length, 80);
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: { ...voices[0], status: 'failed', result: null } }] }); await partner.historyFence();
    await partner.historyIdle();
    const after = await all(); assert.equal(after.length, 79); assert.equal(after.some(value => value.messageId === oldId), false);
    assert.ok(maxSlotIds <= 100); assert.ok(maxCompletedIds <= 100);
    await partner.close(); f.appServer.env.FAKE_RESUME_ACTIVE = 'true'; partner = await f.createPartner();
    await eventually(async () => (await all().catch(() => [])).length === after.length);
    const restarted = await all();
    assert.deepEqual(restarted.map(value => value.messageId), after.map(value => value.messageId));
    app = createWebServer(partner, join(f.directory, 'assets'));
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}/api/conversation-media?sessionId=${partner.historySession()}&kind=voice`;
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../runtime/companion-mcp.ts', import.meta.url)), f.workspace], stderr: 'ignore' }));
    const http: string[] = [], remote: string[] = [];
    let httpCursor: string | undefined, mcpCursor: string | undefined;
    do {
      const response = await fetch(`${base}${httpCursor ? `&cursor=${encodeURIComponent(httpCursor)}` : ''}`); assert.equal(response.status, 200);
      const page = await response.json() as { items: Array<{ messageId: string }>; nextCursor?: string }; http.push(...page.items.map(value => value.messageId)); httpCursor = page.nextCursor ?? undefined;
    } while (httpCursor);
    do {
      const response = await mcp.callTool({ name: 'list_conversation_media', arguments: { kind: 'voice', ...(mcpCursor ? { cursor: mcpCursor } : {}) } });
      assert.notEqual(response.isError, true);
      const page = JSON.parse((response.content as Array<{ text: string }>)[0]!.text) as { items: Array<{ messageId: string }>; nextCursor?: string };
      remote.push(...page.items.map(value => value.messageId)); mcpCursor = page.nextCursor ?? undefined;
    } while (mcpCursor);
    assert.deepEqual(http, after.map(value => value.messageId)); assert.deepEqual(remote, http);
  } finally { Store.prototype.timelineSlots = slots; Store.prototype.completedChatItems = completed; await mcp.close().catch(() => {}); await app?.close(); await partner.close(); await f.close(); }
});

test('a newer voice notification fences an older multi-page media correction', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const originalOn = CodexAppServerClient.prototype.onNotification;
  const originalRead = Store.prototype.voiceMembersForItem;
  const originalWrite = Store.prototype.updateLiveMediaMembers;
  let received!: () => void, entered!: () => void, release!: () => void;
  const arrived = new Promise<void>(resolve => { received = resolve; });
  const held = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let watch = false, armed = false, staleWrites = 0;
  const on = originalOn as unknown as (this: CodexAppServerClient, method: string, handler: (params: unknown, notification: unknown) => void) => () => void;
  CodexAppServerClient.prototype.onNotification = function (this: CodexAppServerClient, method: unknown, handler?: unknown) {
    if (method === 'item/completed' && typeof handler === 'function') return on.call(this, method, (params, notification) => {
      handler(params, notification);
      const item = (params as { item?: { id?: string; status?: string } }).item;
      if (watch && item?.id === 'fenced-voice' && item.status === 'failed') received();
    });
    return (originalOn as unknown as (...args: unknown[]) => () => void).call(this, method, handler);
  } as typeof originalOn;
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  const makeItem = (ids: number[]) => ({ type: 'mcpToolCall', id: 'fenced-voice', server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
    result: { content: ids.map(n => ({ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: n.toString(16).padStart(64, '0') }) })) } });
  try {
    partner = await f.createPartner();
    await partner.submit(crypto.randomUUID(), 'synthetic'); await eventually(async () => !!(await f.nativeState()).streamingItem);
    const initial = makeItem(Array.from({ length: 12 }, (_, i) => i + 1));
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: initial }] }); await partner.historyFence();
    await partner.historyIdle();
    assert.equal((await partner.conversationMedia(partner.historySession(), 'voice')).items.length, 12);
    Store.prototype.voiceMembersForItem = async function (...args) {
      const page = await originalRead.apply(this, args);
      if (armed && args[3] === 'fenced-voice' && args[4] === 0) { armed = false; entered(); await gate; }
      return page;
    };
    Store.prototype.updateLiveMediaMembers = async function (...args) {
      staleWrites += args[3].upsert.filter(entry => entry.kind === 'voice' && entry.audioId === (13).toString(16).padStart(64, '0')).length;
      return originalWrite.apply(this, args);
    };
    armed = true;
    const old = makeItem(Array.from({ length: 12 }, (_, i) => i + 2));
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: old }] });
    await held; watch = true;
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: { ...old, status: 'failed', result: null } }] });
    await arrived; release(); await partner.historyFence();
    assert.equal(staleWrites, 0, 'the superseded page must never publish its stale addition');
    await partner.historyIdle();
    const page = await partner.conversationMedia(partner.historySession(), 'voice');
    assert.equal(page.items.length, 0);
  } finally {
    release(); Store.prototype.voiceMembersForItem = originalRead; Store.prototype.updateLiveMediaMembers = originalWrite; CodexAppServerClient.prototype.onNotification = originalOn;
    await partner?.close(); await f.close();
  }
});

test('voice updates do not rewrite an unchanged photo while preserving both media lists', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner();
  const original = Store.prototype.writeMediaIndex;
  let photoWrites = 0;
  try {
    await partner.submit(crypto.randomUUID(), 'synthetic', [{ type: 'image', mediaType: 'image/png', name: 'synthetic.png', data: fixtureImage.toString('base64') }]);
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    // The fake can start streaming before the photo catalogue is published.
    await partner.historyFence();
    await partner.historyIdle();
    await eventually(async () => (await partner.conversationImages()).images.length === 1);
    const photoBefore = await partner.conversationImages();
    const albumBefore = await partner.sharedAlbum();
    assert.equal(albumBefore.images.length, 1);
    Store.prototype.writeMediaIndex = async function (...args) {
      photoWrites += args[1].filter(entry => entry.kind === 'photo').length;
      return original.apply(this, args);
    };
    const voices = Array.from({ length: 35 }, (_, i) => ({ type: 'mcpToolCall', id: `photo-neighbor-voice-${i}`, server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: (i + 1).toString(16).padStart(64, '0') }) }] } }));
    await f.streamCommand({ action: 'timeline', entries: voices.map(item => ({ method: 'item/completed', item })) });
    await partner.historyFence();
    assert.equal(photoWrites, 0);
    assert.deepEqual(await partner.conversationImages(), photoBefore);
    assert.deepEqual(await partner.sharedAlbum(), albumBefore);
    const page = await partner.conversationMedia(partner.historySession(), 'voice');
    assert.equal(page.items.length, 30); assert.ok(page.nextCursor);
    assert.equal((await partner.conversationMedia(partner.historySession(), 'voice', page.nextCursor)).items.length, 5);
  } finally { Store.prototype.writeMediaIndex = original; await partner.close(); await f.close(); }
});

test('a repeated user item without file fields preserves its accepted file members', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner(), session = partner.historySession(), operationId = crypto.randomUUID();
  const original = Store.prototype.updateLiveMediaMembers;
  let removedFiles = 0;
  try {
    const staged = await stageTestFiles(partner, session, operationId, [
      { id: 'first', name: 'first.txt', mediaType: 'text/plain', bytes: Buffer.from('first') },
      { id: 'second', name: 'second.txt', mediaType: 'text/plain', bytes: Buffer.from('second') },
    ]);
    await partner.submitNativeDelivery({ operationId, text: 'synthetic', files: staged.files.map(value => value.ref) });
    await eventually(async () => (await partner.lookupNativeDelivery(operationId))?.state === 'submitted');
    await eventually(async () => (await partner.conversationMedia(session, 'file')).items.length === 2);
    const before = await partner.conversationMedia(session, 'file');
    const native = await f.nativeState();
    const item = native.turns.flatMap((turn: { items: Array<Record<string, unknown>> }) => turn.items)
      .find((candidate: Record<string, unknown>) => candidate.type === 'userMessage' && candidate.clientId === operationId);
    assert.ok(item); assert.equal(Object.hasOwn(item, 'files'), false);
    Store.prototype.updateLiveMediaMembers = async function (...args) {
      removedFiles += args[3].remove.filter(value => value.kind === 'file').length;
      return original.apply(this, args);
    };
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item }] });
    await partner.historyFence();
    assert.equal(removedFiles, 0);
    assert.deepEqual(await partner.conversationMedia(session, 'file'), before);
  } finally { Store.prototype.updateLiveMediaMembers = original; await partner.close(); await f.close(); }
});

test('a delayed voice write cannot commit after its media owner is revoked', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner(), session = partner.historySession(), paths = partnerPaths(f.workspace);
  const original = Store.prototype.updateLiveMediaMembers;
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  try {
    await partner.historyIdle();
    await partner.submit(crypto.randomUUID(), 'synthetic');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    const reader = new DatabaseSync(paths.database, { readOnly: true });
    let collection: string;
    try { collection = readMediaIndexView(reader, 'live')!.collectionId; } finally { reader.close(); }
    Store.prototype.updateLiveMediaMembers = async function (...args) { entered(); await gate; return original.apply(this, args); };
    const item = { type: 'mcpToolCall', id: 'late-voice', server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: 'a'.repeat(64) }) }] } };
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item }] });
    await waiting;
    const invalidated = partner.historyMediaInvalidate();
    await eventually(async () => { try { await readIndexedMediaPage(paths.database, join(paths.managedRoot, 'thread.json'), session, 'voice'); return false; } catch { return true; } });
    await assert.rejects(readIndexedMediaPage(paths.database, join(paths.managedRoot, 'thread.json'), session, 'voice'));
    release(); await invalidated; await partner.historyFence();
    const db = new DatabaseSync(paths.database, { readOnly: true });
    try { assert.deepEqual(readMediaIndexPage(db, collection, 'voice', 10), []); } finally { db.close(); }
  } finally { release(); Store.prototype.updateLiveMediaMembers = original; await partner.close(); await f.close(); }
});

test('a delayed old-generation item notification cannot write to the new media collection', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner(), session = partner.historySession(), paths = partnerPaths(f.workspace);
  const original = Store.prototype.timelineSlots;
  let release!: () => void, entered!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  try {
    await partner.submit(crypto.randomUUID(), 'synthetic');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    const previous = await partner.historyStore.chatSyncGeneration(session);
    Store.prototype.timelineSlots = async function (...args) {
      if (!held) { held = true; entered(); await gate; }
      return original.apply(this, args);
    };
    const item = { type: 'mcpToolCall', id: 'old-generation-voice', server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: 'a'.repeat(64) }) }] } };
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item }] });
    await waiting;
    await partner.historyMediaInvalidate();
    const next = await partner.historyStore.replaceChatSyncGeneration(session, previous, () => {});
    await partner.historyMediaPrepare(next);
    release(); await partner.historyFence();
    const db = new DatabaseSync(paths.database, { readOnly: true });
    try { assert.deepEqual(readMediaIndexPage(db, historyMediaCollection(session, next), 'voice', 10), []); }
    finally { db.close(); }
  } finally { release(); Store.prototype.timelineSlots = original; await partner.close(); await f.close(); }
});

test('a running media rescan hides partial live membership from HTTP and standalone MCP', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_TIMELINE_USER_START = 'true';
  const paths = partnerPaths(f.workspace), photoPath = join(paths.managedRoot, 'historical-media', 'published.png');
  await mkdir(join(paths.managedRoot, 'historical-media'), { recursive: true });
  await writeFile(photoPath, fixtureImage);
  const photo = { id: 'f'.repeat(64), filename: 'published.png', path: photoPath, mediaType: 'image/png', created: 1, origin: 'historical', available: true };
  await writeFile(paths.conversationImages, JSON.stringify([photo]));
  const partner = await f.createPartner(), session = partner.historySession();
  const app = createWebServer(partner, join(f.directory, 'assets'));
  const mcp = new Client({ name: 'running-media-pass-test', version: '1' });
  const advance = Store.prototype.advanceMediaPage, begin = Store.prototype.beginMediaTurn;
  const passes = new Set<string>();
  let release!: () => void, entered!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  try {
    await partner.historyIdle();
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../runtime/companion-mcp.ts', import.meta.url)), f.workspace], stderr: 'ignore' }));
    const list = (cursor?: string) => mcp.callTool({ name: 'list_conversation_media', arguments: { kind: 'voice', ...(cursor ? { cursor } : {}) } });
    const operationId = crypto.randomUUID(); await partner.submitNativeDelivery({ operationId, text: 'synthetic' });
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    const turnId = (await f.nativeState()).active as string;
    const voices = Array.from({ length: 35 }, (_, i) => ({ type: 'mcpToolCall', id: `running-voice-${i}`, server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: (i + 1).toString(16).padStart(64, '0') }) }] } }));
    await f.streamCommand({ action: 'timeline', entries: voices.map(item => ({ method: 'item/completed', item })) });
    const readAll = async () => {
      const first = await partner.conversationMedia(session, 'voice');
      return [...first.items, ...(first.nextCursor ? (await partner.conversationMedia(session, 'voice', first.nextCursor)).items : [])] as Array<{ messageId: string }>;
    };
    await eventually(async () => (await readAll().catch(() => [])).length === 35);
    const expected = (await readAll()).map(item => item.messageId);
    const before = new DatabaseSync(paths.database, { readOnly: true });
    let publishedOwner: string;
    try { const view = readMediaIndexView(before, 'live'); assert.equal(view?.kind, 'live'); publishedOwner = view!.generation; }
    finally { before.close(); }
    assert.equal((await list()).isError, undefined);
    Store.prototype.advanceMediaPage = async function (...args) {
      if (args[1].current?.turnId === turnId) passes.add(args[1].current.pass);
      const result = await advance.apply(this, args);
      if (!held && args[1].current?.turnId === turnId) { held = true; entered(); await gate; }
      return result;
    };
    await f.streamCommand({ action: 'complete', text: 'synthetic final' });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([waiting, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Media page was not written')), 5_000); })]); }
    finally { if (timeout) clearTimeout(timeout); }
    const during = new DatabaseSync(paths.database, { readOnly: true });
    try { const view = readMediaIndexView(during, 'live'); assert.equal(view?.kind, 'live'); assert.equal(view!.generation, publishedOwner); }
    finally { during.close(); }
    assert.equal((await list()).isError, true);
    assert.notEqual((await fetch(`${base}/api/conversation-media?sessionId=${session}&kind=voice`)).status, 200);
    assert.deepEqual((await partner.sharedAlbum({ limit: 10 })).images.map(image => image.catalogueId), [photo.id]);
    const photos = await mcp.callTool({ name: 'list_photos', arguments: { limit: 10 } });
    assert.equal(photos.isError, undefined);
    assert.ok(JSON.parse((photos.content as Array<{ text: string }>)[0]!.text).images.some((image: { id: string }) => image.id === photo.id));
    const version = partner.historyEventVersion();
    await f.streamCommand({ action: 'correct', turnId, item: voices[0] });
    await eventually(async () => partner.historyEventVersion() > version); await partner.historyFence();
    assert.equal((await list()).isError, true);
    release();
    await eventually(async () => (await readAll().catch(() => [])).length === 35);
    assert.deepEqual((await readAll()).map(item => item.messageId), expected);
    assert.ok(passes.size >= 2, 'the intervening event invalidated the first pass');
    const httpFirst = await fetch(`${base}/api/conversation-media?sessionId=${session}&kind=voice`); assert.equal(httpFirst.status, 200);
    const one = await httpFirst.json() as { items: Array<{ messageId: string }>; nextCursor: string };
    const two = await (await fetch(`${base}/api/conversation-media?sessionId=${session}&kind=voice&cursor=${encodeURIComponent(one.nextCursor)}`)).json() as typeof one;
    assert.deepEqual([...one.items, ...two.items].map(item => item.messageId), expected);
    const parse = (result: Awaited<ReturnType<typeof list>>) => JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as typeof one;
    const first = parse(await list()), second = parse(await list(first.nextCursor));
    assert.deepEqual([...first.items, ...second.items].map(item => item.messageId), expected);
  } finally { release(); Store.prototype.advanceMediaPage = advance; Store.prototype.beginMediaTurn = begin; await mcp.close().catch(() => {}); await app.close(); await partner.close(); await f.close(); }
});

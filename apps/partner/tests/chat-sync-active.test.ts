import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { rename, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createStorePromise } from '@livestore/livestore';
import { makeAdapter } from '@livestore/adapter-node';
import { CodexAppServerClient } from '@jaminzhou/codex-app-server-client';
import sharp from 'sharp';
import { fixture, eventually } from './fixture.ts';
import { transientProgress } from './chat-sync-progress-fixture.ts';
import { chatSchema } from '../runtime/chat-events.ts';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { startChatSyncFeed } from '../runtime/chat-sync-feed.ts';
import { voiceMessageId } from '../runtime/conversation-media.ts';
import type { openChatSyncWriter } from '../runtime/chat-sync-writer.ts';

for (const count of [35, 80]) test(`a late sync writer recovers ${count} completed active items while live updates continue`, async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_TIMELINE_USER_START = 'true';
  const partner = await f.createPartner();
  const store = await createStorePromise({ storeId: 'active-recovery', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'active-recovery', storage: { type: 'in-memory' } }) });
  const voice = (index: number) => ({ type: 'mcpToolCall', id: `voice-${index}`, server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
    result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: index.toString(16).padStart(64, '0') }) }] } });
  const events = (index: number) => [{ method: 'item/started', item: { ...voice(index), status: 'inProgress', result: null } }, { method: 'item/completed', item: voice(index) }];
  let release!: () => void, entered = false, releaseConfirmation!: () => void, confirming = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const confirmationGate = new Promise<void>(resolve => { releaseConfirmation = resolve; });
  const readPage = partner.historyItemPage;
  partner.historyItemPage = async (...args) => {
    if (args[2] === 'desc' && !entered) { entered = true; await gate; }
    return readPage(...args);
  };
  let feed: Awaited<ReturnType<typeof startChatSyncFeed>> | undefined;
  try {
    await partner.submit(crypto.randomUUID(), 'fixture');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'timeline', entries: Array.from({ length: count }, (_, index) => events(index)).flat() });
    await partner.historyFence();
    const projected = (await partner.snapshot()).results.find(result => result.voices.length >= 30);
    assert.ok(projected); if (count === 35) assert.equal(projected.voices.length, 35);
    else assert.ok(projected.voices.length <= 64);
    await f.streamCommand({ action: 'advance', text: 'unfinished' });
    await eventually(async () => partner.streamingReply()?.text === 'unfinished');
    const streamingId = partner.streamingReply()!.id;
    const native = await f.nativeState(), turnId = native.active as string;
    const id = (index: number) => voiceMessageId(`turn:${turnId}`, `voice-${index}`, index.toString(16).padStart(64, '0'));
    const backend = createCodexChatBackend(partner), session = partner.historySession();
    const initial = { historyId: await partner.historyStore.chatSyncGeneration(session) };
    const failures: string[] = [];
    const progress = transientProgress(initial.historyId);
    progress.confirm = async ids => { if (!confirming && ids.includes(id(count - 31))) { confirming = true; await confirmationGate; } return null; };
    feed = await startChatSyncFeed(backend, { store } as Awaited<ReturnType<typeof openChatSyncWriter>>, session, initial.historyId,
      reason => failures.push(reason), progress);
    const rows = () => (store.query({ query: 'SELECT messageId,renderJson FROM chat_rows WHERE sessionId=? ORDER BY orderKey,segmentIndex', bindValues: [session] }) as Array<{ messageId: string; renderJson: string }>)
      .filter(row => JSON.parse(row.renderJson).voice).map(row => row.messageId);
    await eventually(async () => entered && rows().length === 30);
    assert.deepEqual(rows(), Array.from({ length: 30 }, (_, index) => id(index + count - 30)));
    await f.streamCommand({ action: 'timeline', entries: events(count) });
    await eventually(async () => rows().includes(id(count)), 20_000);
    release();
    await eventually(async () => confirming || failures.length > 0, 20_000);
    await f.streamCommand({ action: 'timeline', entries: events(count + 1) });
    await eventually(async () => rows().includes(id(count + 1)), 20_000);
    releaseConfirmation();
    await eventually(async () => rows().length === count + 2 || failures.length > 0, 20_000);
    assert.deepEqual(failures, []);
    assert.deepEqual(rows(), Array.from({ length: count + 2 }, (_, index) => id(index)));
    assert.equal((store.query({ query: 'SELECT messageId FROM chat_rows WHERE sessionId=? AND messageId=?', bindValues: [session, streamingId] }) as unknown[]).length, 0);
    assert.equal((await f.nativeState()).active, turnId);
  } finally {
    release(); releaseConfirmation(); partner.historyItemPage = readPage;
    await feed?.close(); await store.shutdownPromise(); await f.close();
  }
});

for (const burstCount of [1, 12]) test(`a delayed image burst of ${burstCount} preserves native order around a steer`, async t => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_TIMELINE_USER_START = 'true';
  const store = await createStorePromise({ storeId: 'image-overflow-active', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'image-overflow-active', storage: { type: 'in-memory' } }) });
  const originalCall = CodexAppServerClient.prototype.call, originalOn = CodexAppServerClient.prototype.onNotification;
  let entered!: () => void, release!: () => void, arrived!: () => void, watch = false, scans = 0, signals = 0;
  let released = false, targetReadBeforeRelease = false, targetSeenInPage = false;
  const held = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const received = new Promise<void>(resolve => { arrived = resolve; });
  const lastBurst = `burst-image-${burstCount - 1}`;
  const on = originalOn as unknown as (this: CodexAppServerClient, method: string, handler: (params: unknown, notification: unknown) => void) => () => void;
  CodexAppServerClient.prototype.onNotification = function (this: CodexAppServerClient, method: unknown, handler?: unknown) {
    if (method === 'item/completed' && typeof handler === 'function') return on.call(this, method, (params, notification) => {
      handler(params, notification);
      const item = (params as { item?: { id?: string } }).item;
      if (watch && item?.id === lastBurst) arrived();
    });
    return (originalOn as unknown as (...args: unknown[]) => () => void).call(this, method, handler);
  } as typeof originalOn;
  const partner = await f.createPartner();
  let feed: Awaited<ReturnType<typeof startChatSyncFeed>> | undefined;
  try {
    await partner.submit(crypto.randomUUID(), 'synthetic'); await eventually(async () => !!(await f.nativeState()).streamingItem);
    const session = partner.historySession(), turnId = (await f.nativeState()).active as string;
    const backend = createCodexChatBackend(partner), originalPages = backend.activeSyncPages!.bind(backend), originalRecovery = backend.subscribeActiveImageRecovery!.bind(backend);
    backend.activeSyncPages = async function* (id, signal) {
      const iterator = originalPages(id, signal);
      try { for (;;) { const next = await iterator.next(); if (next.done) { scans++; return next.value; } yield next.value; } }
      finally { await iterator.return(false); }
    };
    backend.subscribeActiveImageRecovery = listener => originalRecovery((id, pending, needsOrder) => { if (!pending) signals++; listener(id, pending, needsOrder); });
    const initial = { historyId: await partner.historyStore.chatSyncGeneration(session) };
    const failures: string[] = [];
    feed = await startChatSyncFeed(backend, { store } as Awaited<ReturnType<typeof openChatSyncWriter>>, session, initial.historyId, reason => failures.push(reason), transientProgress(initial.historyId));
    await eventually(async () => scans >= 1 || failures.length > 0); assert.deepEqual(failures, []);
    const png = await Promise.all(Array.from({ length: burstCount + 2 }, (_, i) => sharp({ create: { width: 2, height: 2, channels: 3, background: { r: i * 10, g: 30, b: 40 } } }).png().toBuffer()));
    const image = (id: string, i: number) => ({ type: 'imageGeneration', id, status: 'completed', revisedPrompt: 'synthetic', result: png[i]!.toString('base64'), failure: null, savedPath: null });
    const early = image('early-image', 0);
    const messageId = (itemId: string) => `image:${createHash('sha256').update(JSON.stringify([turnId, itemId])).digest('hex')}`;
    const imageId = (i: number) => createHash('sha256').update(png[i]!).digest('hex');
    const rows = (itemId: string) => store.query({ query: 'SELECT renderJson FROM chat_rows WHERE sessionId=? AND messageId=?', bindValues: [session, messageId(itemId)] }) as Array<{ renderJson: string }>;
    await new Promise<void>(resolve => setImmediate(resolve)); const beforeFirstImage = scans;
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: early }] });
    await eventually(async () => { const value = rows(early.id)[0]; return signals > 0 && !!value && JSON.parse(value.renderJson).images?.[0]?.attachmentId === imageId(0); });
    assert.equal(scans, beforeFirstImage, 'an ordinary completed image does not rescan the active turn');
    const beforeRepeatSignal = signals;
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: early }] });
    await eventually(async () => signals > beforeRepeatSignal);
    assert.equal(scans, beforeFirstImage, 'a repeated completion does not rescan the active turn');
    const beforeOverflow = scans;
    const call = originalCall as unknown as (this: CodexAppServerClient, method: string, ...args: unknown[]) => Promise<unknown>;
    CodexAppServerClient.prototype.call = async function (this: CodexAppServerClient, method: string, ...args: unknown[]) {
      const params = args[0] as { itemIds?: string[]; turnId?: string } | undefined;
      if (method === 'thread/items/read' && params?.itemIds?.includes('held-image')) { entered(); await gate; }
      if (method === 'thread/items/read' && params?.itemIds?.includes(lastBurst) && !released) targetReadBeforeRelease = true;
      const result = await call.call(this, method, ...args);
      if (method === 'thread/items/list' && params?.turnId === turnId) {
        const page = result as { data: Array<{ item?: { id?: string } }> };
        if (page.data.some(entry => entry.item?.id === lastBurst)) targetSeenInPage = true;
      }
      return result;
    } as typeof originalCall;
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: image('held-image', 1) }] }); await held;
    watch = true;
    await f.streamCommand({ action: 'timeline', entries: Array.from({ length: burstCount }, (_, i) => ({ method: 'item/completed', item: image(`burst-image-${i}`, i + 2) })) });
    await received;
    assert.equal(targetReadBeforeRelease, false);
    assert.equal(rows(lastBurst).length, 0, 'the delayed image has not yet been published');
    const steer = crypto.randomUUID();
    await partner.submitNativeDelivery({ operationId: steer, text: 'synthetic steer' });
    await eventually(async () => (await f.requests()).filter(request => request.method === 'turn/steer' && (request.params as { clientUserMessageId?: string } | undefined)?.clientUserMessageId === steer).length === 1);
    await eventually(async () => (store.query({ query: 'SELECT messageId FROM chat_rows WHERE sessionId=? AND messageId=?', bindValues: [session, steer] }) as unknown[]).length === 1);
    const nativeIds: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await partner.historyItemPage(turnId, cursor, 'asc');
      nativeIds.push(...page.items.map(item => item.type === 'userMessage' && item.clientId === steer ? steer : String(item.id)));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    const nativeExpected = ['early-image', 'held-image', ...Array.from({ length: burstCount }, (_, i) => `burst-image-${i}`), steer];
    assert.deepEqual(nativeIds.filter(id => nativeExpected.includes(id)), nativeExpected);
    released = true; release();
    try {
      await eventually(async () => {
        const value = rows(lastBurst)[0];
        return signals > 0 && scans > beforeOverflow && targetSeenInPage && !!value && JSON.parse(value.renderJson).images?.[0]?.attachmentId === imageId(burstCount + 1);
      }, 15000);
    } catch (error) {
      t.diagnostic(JSON.stringify({ signals, scans, beforeOverflow, targetSeenInPage, targetReadBeforeRelease, targetRows: rows(lastBurst).length, failures }));
      throw error;
    }
    await eventually(async () => ['early-image', 'held-image', ...Array.from({ length: burstCount }, (_, i) => `burst-image-${i}`)].every(id => rows(id).length === 1) || failures.length > 0, 15_000);
    assert.deepEqual(failures, []);
    for (const [id, index] of [['early-image', 0], ['held-image', 1], ...Array.from({ length: burstCount }, (_, i) => [`burst-image-${i}`, i + 2])] as Array<[string, number]>) {
      const entries = rows(id); assert.equal(entries.length, 1, `expected one row for ${id}`);
      assert.equal(JSON.parse(entries[0]!.renderJson).images?.[0]?.attachmentId, imageId(index));
    }
    const later = crypto.randomUUID();
    await partner.submitNativeDelivery({ operationId: later, text: 'later synthetic' });
    await eventually(async () => (store.query({ query: 'SELECT messageId FROM chat_rows WHERE sessionId=? AND messageId=?', bindValues: [session, later] }) as unknown[]).length === 1 || failures.length > 0);
    assert.deepEqual(failures, []);
    const expected = ['early-image', 'held-image', ...Array.from({ length: burstCount }, (_, i) => `burst-image-${i}`)].map(messageId).concat(steer, later);
    const ordered = store.query({ query: 'SELECT DISTINCT messageId,orderKey FROM chat_rows WHERE sessionId=? ORDER BY orderKey', bindValues: [session] }) as Array<{ messageId: string }>;
    assert.deepEqual(ordered.filter(row => expected.includes(row.messageId)).map(row => row.messageId), expected);
    assert.equal((await f.requests()).filter(request => request.method === 'turn/steer' && (request.params as { clientUserMessageId?: string } | undefined)?.clientUserMessageId === later).length, 1);
  } finally {
    release(); CodexAppServerClient.prototype.call = originalCall; CodexAppServerClient.prototype.onNotification = originalOn;
    await feed?.close(); await store.shutdownPromise(); await partner.close(); await f.close();
  }
});

for (const method of ['thread/items/list', 'thread/items/read'] as const) test(`closing the feed cancels a held active ${method} request`, async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_TIMELINE_USER_START = 'true';
  const partner = await f.createPartner();
  const store = await createStorePromise({ storeId: 'active-cancel', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'active-cancel', storage: { type: 'in-memory' } }) });
  const control = f.appServer.env.FAKE_SERVER_CONTROL!;
  let feed: Awaited<ReturnType<typeof startChatSyncFeed>> | undefined;
  try {
    await partner.submit(crypto.randomUUID(), 'fixture');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    const items = Array.from({ length: 9 }, (_, index) => ({ type: 'mcpToolCall', id: `voice-${index}`, server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: index.toString(16).padStart(64, '0') }) }] } }));
    await f.streamCommand({ action: 'timeline', entries: items.map(item => ({ method: 'item/completed', item })) });
    await eventually(async () => (await partner.snapshot()).results.some(result => result.voices.length === 9));
    await partner.historyFence();
    const session = partner.historySession(), backend = createCodexChatBackend(partner);
    const initial = { historyId: await partner.historyStore.chatSyncGeneration(session) };
    const before = (await f.requests()).length;
    await writeFile(`${control}.next`, JSON.stringify({ hold: true, holdMethods: [method] }));
    await rename(`${control}.next`, control);
    const failures: string[] = [];
    feed = await startChatSyncFeed(backend, { store } as Awaited<ReturnType<typeof openChatSyncWriter>>, session, initial.historyId,
      reason => failures.push(reason), transientProgress(initial.historyId));
    await eventually(async () => (await f.requests()).slice(before).some(request => request.method === method));
    await Promise.race([feed.close(), delay(2_000).then(() => { throw new Error('Active page did not cancel'); })]);
    feed = undefined;
    assert.deepEqual(failures, []);
  } finally {
    await writeFile(`${control}.next`, JSON.stringify({ hold: true })); await rename(`${control}.next`, control);
    await feed?.close(); await store.shutdownPromise(); await f.close();
  }
});

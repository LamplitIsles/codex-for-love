import { nativeSyncReader } from './native-sync-reader-fixture.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CodexAppServerClient } from '@jaminzhou/codex-app-server-client';
import { test } from 'node:test';
import { once } from 'node:events';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { openChat } from '@lamplit/contracts/client';
import type { ChatView } from '@lamplit/contracts';
import { createWebServer } from './web-server.ts';
import { fixture, eventually } from './fixture.ts';
import { fixtureImage } from './panels-seed.ts';
import { readThumbnailSource, thumbnailIdentity } from '../runtime/image-thumbnails.ts';
import { Store } from '../runtime/store.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';

async function completeWhileItemPagesHeld(f: Awaited<ReturnType<typeof fixture>>, item: object) {
  const id = crypto.randomUUID(), path = f.appServer.env.FAKE_SERVER_CONTROL!;
  await writeFile(`${path}.next`, JSON.stringify({ holdMethods: ['thread/items/list'], command: {
    id, action: 'timeline', entries: [{ method: 'item/completed', item }],
  } }));
  await rename(`${path}.next`, path);
  await eventually(async () => { try { return await readFile(join(f.directory, 'command-done'), 'utf8') === id; } catch { return false; } });
}

test('a reused turn and item does not bind a different session image into native history', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner();
  try {
    await partner.submit(crypto.randomUUID(), 'synthetic');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    const sessionId = partner.historySession(), turnId = (await f.nativeState()).active as string, itemId = 'scoped-image-item';
    const otherBytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toBuffer();
    const otherId = createHash('sha256').update(otherBytes).digest('hex'), otherPath = join(f.directory, 'other.png');
    await writeFile(otherPath, otherBytes);
    await partner.historyStore.saveGeneratedImage({ id: otherId, operation_id: `turn:${turnId}`, name: 'other.png', media_type: 'image/png', path: otherPath }, itemId,
      { sessionId: 'other-test-session', sticker: { id: 'foreign-sticker', version: 'a'.repeat(64) } });
    const native = { type: 'imageGeneration', id: itemId, status: 'completed', revisedPrompt: 'synthetic', result: fixtureImage.toString('base64'), failure: null, savedPath: null };
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: native }] });
    await partner.historyFence();
    const actualId = createHash('sha256').update(fixtureImage).digest('hex');
    await eventually(async () => !!await partner.historyStore.scopedGeneratedImage(sessionId, actualId));
    assert.notEqual(actualId, otherId);
    const actual = await partner.historyStore.scopedGeneratedImage(sessionId, actualId);
    assert.equal(actual?.sticker, null); assert.equal(actual?.image.id, actualId);
    assert.equal(await partner.historyStore.scopedGeneratedImage(sessionId, otherId), undefined);
    assert.equal((await partner.historyStore.scopedGeneratedImage('other-test-session', otherId))?.image.id, otherId);
    assert.equal((await partner.historyStore.scopedGeneratedImage('other-test-session', otherId))?.sticker?.id, 'foreign-sticker');
    // The owner-facing media endpoint resolves known attachment IDs using
    // stored metadata, as it did before scoped sticker identity records.
    assert.equal((await partner.sharedImageRef(otherId))?.sticker, undefined);
    assert.deepEqual((await partner.sharedMedia(otherId, 'original'))?.bytes, otherBytes);
    const view = await partner.snapshot();
    assert.ok(view.results.some(result => result.timeline.some(slot => slot.imageId === actualId)));
    assert.ok(view.results.every(result => result.timeline.every(slot => slot.imageId !== otherId)));
  } finally { await partner.close(); await f.close(); }
});

test('a stale image completion cannot bind bytes absent from the native item', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner();
  try {
    await partner.submit(crypto.randomUUID(), 'synthetic');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    const sessionId = partner.historySession(), turnId = (await f.nativeState()).active as string;
    const native = { type: 'imageGeneration', id: 'stale-image-item', status: 'completed', revisedPrompt: 'synthetic', result: fixtureImage.toString('base64'), failure: null, savedPath: null };
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: native }] }); await partner.historyFence();
    await eventually(async () => !!await partner.historyStore.scopedGeneratedImage(sessionId, createHash('sha256').update(fixtureImage).digest('hex')));
    const other = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
    const otherId = createHash('sha256').update(other).digest('hex');
    // This sends only a notification; the fake native item remains unchanged.
    const version = partner.historyEventVersion();
    await f.streamCommand({ action: 'event', notification: { method: 'item/completed', params: { threadId: sessionId, turnId, completedAtMs: Date.now(), item: { ...native, result: other.toString('base64') } } } });
    await eventually(async () => partner.historyEventVersion() > version); await partner.historyFence();
    assert.equal(await partner.historyStore.scopedGeneratedImage(sessionId, otherId), undefined);
    assert.equal((await partner.historyStore.scopedGeneratedImage(sessionId, createHash('sha256').update(fixtureImage).digest('hex')))?.sticker, null);
  } finally { await partner.close(); await f.close(); }
});

test('a duplicate native image completion does not compare saved chat bytes against its source', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner();
  try {
    await partner.submit(crypto.randomUUID(), 'synthetic'); await eventually(async () => !!(await f.nativeState()).streamingItem);
    const session = partner.historySession(), turnId = (await f.nativeState()).active as string;
    const item = { type: 'imageGeneration', id: 'unchanged-native-image', status: 'completed', revisedPrompt: 'synthetic', result: fixtureImage.toString('base64'), failure: null, savedPath: null };
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item }] }); await partner.historyFence();
    const operationId = `turn:${turnId}`;
    await eventually(async () => !!await partner.historyStore.scopedGeneratedImageForItem(session, operationId, item.id));
    const image = (await partner.historyStore.scopedGeneratedImageForItem(session, operationId, item.id))!.image;
    const replacement = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toBuffer();
    await writeFile(image.path, replacement);
    const version = partner.historyEventVersion();
    await f.streamCommand({ action: 'event', notification: { method: 'item/completed', params: { threadId: session, turnId, completedAtMs: Date.now(), item } } });
    await eventually(async () => partner.historyEventVersion() > version); await partner.historyFence(); await partner.historyIdle();
    assert.equal((await partner.snapshot()).storageError, false);
    assert.deepEqual((await partner.sharedMedia(image.id, 'original'))?.bytes, replacement);
  } finally { await partner.close(); await f.close(); }
});

test('a verified ordinary generated image reads locally when native history is unavailable', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner(), originalCall = CodexAppServerClient.prototype.call;
  let calls = 0;
  try {
    await partner.submit(crypto.randomUUID(), 'synthetic'); await eventually(async () => !!(await f.nativeState()).streamingItem);
    const sessionId = partner.historySession(), turnId = (await f.nativeState()).active as string;
    const item = { type: 'imageGeneration', id: 'offline-image-item', status: 'completed', revisedPrompt: 'synthetic', result: fixtureImage.toString('base64'), failure: null, savedPath: null };
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item }] }); await partner.historyFence(); await partner.historyIdle();
    const id = createHash('sha256').update(fixtureImage).digest('hex');
    assert.equal((await partner.historyStore.scopedGeneratedImage(sessionId, id))?.sticker, null);
    const call = originalCall as unknown as (this: CodexAppServerClient, method: string, ...args: unknown[]) => Promise<unknown>;
    CodexAppServerClient.prototype.call = function (this: CodexAppServerClient, method: string, ...args: unknown[]) {
      if (['thread/items/read', 'thread/items/list', 'thread/turns/list'].includes(method)) { calls++; return Promise.reject(new Error('fixture native history unavailable')); }
      return call.call(this, method, ...args);
    } as typeof originalCall;
    await assert.rejects(partner.historyItems(turnId, [item.id]), /fixture native history unavailable/); calls = 0;
    const ref = await partner.sharedImageRef(id); assert.equal(ref?.availability, 'available'); assert.equal(ref?.sticker, undefined);
    assert.deepEqual((await partner.sharedMedia(id, 'original'))?.bytes, fixtureImage);
    const source = await partner.thumbnailSource('chat', id); assert.ok(source);
    const identity = await thumbnailIdentity(source); assert.ok(identity);
    assert.deepEqual(await readThumbnailSource(source, identity), fixtureImage); assert.equal(calls, 0);
  } finally { CodexAppServerClient.prototype.call = originalCall; await partner.close(); await f.close(); }
});

test('a newer image correction fences an older verified projection before commit', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const originalOn = CodexAppServerClient.prototype.onNotification, originalSave = Store.prototype.saveGeneratedImage;
  let entered!: () => void, release!: () => void, received!: () => void, watch = false, armed = false;
  const held = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const arrived = new Promise<void>(resolve => { received = resolve; });
  const on = originalOn as unknown as (this: CodexAppServerClient, method: string, handler: (params: unknown, notification: unknown) => void) => () => void;
  CodexAppServerClient.prototype.onNotification = function (this: CodexAppServerClient, method: unknown, handler?: unknown) {
    if (method === 'item/completed' && typeof handler === 'function') return on.call(this, method, (params, notification) => {
      handler(params, notification);
      const item = (params as { item?: { id?: string; revisedPrompt?: string } }).item;
      if (watch && item?.id === 'racing-image' && item.revisedPrompt === 'new') received();
    });
    return (originalOn as unknown as (...args: unknown[]) => () => void).call(this, method, handler);
  } as typeof originalOn;
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  try {
    partner = await f.createPartner(); await partner.submit(crypto.randomUUID(), 'synthetic'); await eventually(async () => !!(await f.nativeState()).streamingItem);
    const session = partner.historySession(), nextBytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
    const first = { type: 'imageGeneration', id: 'racing-image', status: 'completed', revisedPrompt: 'old', result: fixtureImage.toString('base64'), failure: null, savedPath: null };
    const second = { ...first, revisedPrompt: 'new', result: nextBytes.toString('base64') };
    Store.prototype.saveGeneratedImage = async function (...args) {
      if (armed && args[1] === first.id) { armed = false; entered(); await gate; }
      return originalSave.apply(this, args);
    };
    armed = true; await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: first }] }); await held;
    watch = true; await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: second }] }); await arrived;
    release();
    const oldId = createHash('sha256').update(fixtureImage).digest('hex'), nextId = createHash('sha256').update(nextBytes).digest('hex');
    await eventually(async () => !!await partner!.historyStore.scopedGeneratedImage(session, nextId)); await partner.historyFence();
    assert.equal(await partner.historyStore.scopedGeneratedImage(session, oldId), undefined);
    assert.equal((await partner.historyStore.scopedGeneratedImage(session, nextId))?.sticker, null);
    assert.equal((await partner.snapshot()).storageError, false);
    assert.deepEqual((await partner.sharedMedia(nextId, 'original'))?.bytes, nextBytes);
  } finally {
    release(); Store.prototype.saveGeneratedImage = originalSave; CodexAppServerClient.prototype.onNotification = originalOn;
    await partner?.close(); await f.close();
  }
});

test('a held image verification does not block a live steer', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner(), originalCall = CodexAppServerClient.prototype.call;
  let entered!: () => void, release!: () => void;
  const held = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await partner.submit(crypto.randomUUID(), 'synthetic'); await eventually(async () => !!(await f.nativeState()).streamingItem);
    const call = originalCall as unknown as (this: CodexAppServerClient, method: string, ...args: unknown[]) => Promise<unknown>;
    CodexAppServerClient.prototype.call = function (this: CodexAppServerClient, method: string, ...args: unknown[]) {
      const params = args[0] as { itemIds?: string[] } | undefined;
      if (method === 'thread/items/read' && params?.itemIds?.includes('held-image')) {
        entered(); return gate.then(() => call.call(this, method, ...args));
      }
      return call.call(this, method, ...args);
    } as typeof originalCall;
    const item = { type: 'imageGeneration', id: 'held-image', status: 'completed', revisedPrompt: 'synthetic', result: fixtureImage.toString('base64'), failure: null, savedPath: null };
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item }] }); await held;
    const id = crypto.randomUUID(); await partner.submitNativeDelivery({ operationId: id, text: 'synthetic steer' });
    await eventually(async () => (await f.requests()).some(request => request.method === 'turn/steer' && (request.params as { clientUserMessageId?: string }).clientUserMessageId === id), 3000);
    release(); CodexAppServerClient.prototype.call = originalCall;
    const imageId = createHash('sha256').update(fixtureImage).digest('hex');
    await eventually(async () => !!await partner.historyStore.scopedGeneratedImage(partner.historySession(), imageId));
    assert.deepEqual((await partner.sharedMedia(imageId, 'original'))?.bytes, fixtureImage);
    assert.equal((await f.requests()).filter(request => request.method === 'turn/steer' && (request.params as { clientUserMessageId?: string }).clientUserMessageId === id).length, 1);
  } finally { release(); CodexAppServerClient.prototype.call = originalCall; await partner.close(); await f.close(); }
});

test('image verification overflow catches up an earlier unseen item without an S2 writer', async t => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  const originalCall = CodexAppServerClient.prototype.call, originalSet = Map.prototype.set;
  let entered!: () => void, release!: () => void, observedEarlier = false, maxPending = 0, inFlight = 0, maxInFlight = 0;
  const held = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  Map.prototype.set = function (key, value) {
    if ((new Error().stack ?? '').includes('at queueImageVerification ')) maxPending = Math.max(maxPending, this.size + (this.has(key) ? 0 : 1));
    return originalSet.call(this, key, value);
  };
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  try {
    partner = await f.createPartner(); await partner.submit(crypto.randomUUID(), 'synthetic'); await eventually(async () => !!(await f.nativeState()).streamingItem);
    await partner.historyIdle();
    const session = partner.historySession(), turnId = (await f.nativeState()).active as string;
    const bytes = await Promise.all(Array.from({ length: 15 }, (_, i) => sharp({ create: { width: 2, height: 2, channels: 3, background: { r: i * 10, g: 30, b: 40 } } }).png().toBuffer()));
    const image = (id: string, i: number, revisedPrompt = 'synthetic') => ({ type: 'imageGeneration', id, status: 'completed', revisedPrompt, result: bytes[i]!.toString('base64'), failure: null, savedPath: null });
    const earlier = image('earlier-image', 0);
    const scopedId = (i: number) => createHash('sha256').update(bytes[i]!).digest('hex');
    await f.streamCommand({ action: 'seedItem', item: earlier });
    assert.equal(await partner.historyStore.scopedGeneratedImage(session, scopedId(0)), undefined);
    const call = originalCall as unknown as (this: CodexAppServerClient, method: string, ...args: unknown[]) => Promise<unknown>;
    CodexAppServerClient.prototype.call = async function (this: CodexAppServerClient, method: string, ...args: unknown[]) {
      const params = args[0] as { itemIds?: string[]; turnId?: string } | undefined;
      const tracked = method === 'thread/items/read' && !!params?.itemIds?.some(id => id === 'held-image' || id === 'earlier-image' || id.startsWith('burst-image-'));
      if (tracked) { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); }
      try {
        if (tracked && params?.itemIds?.includes('held-image') && inFlight === 1) { entered(); await gate; }
        const result = await call.call(this, method, ...args);
        if (method === 'thread/items/list' && params?.turnId === turnId) {
          const page = result as { data: Array<{ item?: { id?: string; revisedPrompt?: string } }> };
          if (page.data.some(entry => entry.item?.id === 'earlier-image')) observedEarlier = true;
        }
        return result;
      } finally { if (tracked) inFlight--; }
    } as typeof originalCall;
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: image('held-image', 1) }] }); await held;
    await f.streamCommand({ action: 'timeline', entries: Array.from({ length: 12 }, (_, i) => ({ method: 'item/completed', item: image(`burst-image-${i}`, i + 2) })) });
    const steer = crypto.randomUUID(); await partner.submitNativeDelivery({ operationId: steer, text: 'synthetic steer' });
    await eventually(async () => (await f.requests()).some(request => request.method === 'turn/steer' && (request.params as { clientUserMessageId?: string }).clientUserMessageId === steer), 3000);
    release();
    await eventually(async () => observedEarlier && !!await partner!.historyStore.scopedGeneratedImage(session, scopedId(0)), 15000);
    await partner.historyIdle();
    for (let i = 0; i <= 13; i++) assert.ok(await partner.historyStore.scopedGeneratedImage(session, scopedId(i)), `missing verified image ${i}`);
    assert.deepEqual((await partner.sharedMedia(scopedId(0), 'original'))?.bytes, bytes[0]);
    const album = await partner.sharedAlbum({ limit: 50 });
    assert.ok(album.images.some(entry => entry.id === scopedId(0)));
    assert.ok(album.images.some(entry => entry.id === scopedId(13)));
    assert.ok(maxPending <= 8); assert.ok(maxInFlight <= 4);
    assert.equal((await f.requests()).filter(request => request.method === 'turn/steer' && (request.params as { clientUserMessageId?: string }).clientUserMessageId === steer).length, 1);
    t.diagnostic(JSON.stringify({ maxPending, maxInFlight, observedEarlier, albumCount: album.images.length }));
  } finally {
    release(); Map.prototype.set = originalSet; CodexAppServerClient.prototype.call = originalCall;
    await partner?.close(); await f.close();
  }
});

test('closing a Partner cancels a held image read and does not publish its late result', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_HOLD_METHOD = 'thread/items/read';
  const partner = await f.createPartner();
  try {
    await partner.submit(crypto.randomUUID(), 'synthetic'); await eventually(async () => !!(await f.nativeState()).streamingItem);
    const session = partner.historySession(), item = { type: 'imageGeneration', id: 'cancelled-image', status: 'completed', revisedPrompt: 'synthetic', result: fixtureImage.toString('base64'), failure: null, savedPath: null };
    await completeWhileItemPagesHeld(f, item);
    await eventually(async () => (await f.requests()).some(request => request.method === 'thread/items/read' && (request.params as { itemIds?: string[] }).itemIds?.includes(item.id)));
    await Promise.race([partner.close(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Held native image read did not cancel')), 3000))]);
    const db = new Store(partnerPaths(f.workspace).database);
    try { assert.equal(await db.scopedGeneratedImage(session, createHash('sha256').update(fixtureImage).digest('hex')), undefined); }
    finally { await db.close(); }
  } finally { await partner.close(); await f.close(); }
});

test('a held image verification does not block terminal processing or lose the finalized image', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner(), originalCall = CodexAppServerClient.prototype.call;
  let entered!: () => void, release!: () => void;
  const held = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await partner.submit(crypto.randomUUID(), 'synthetic'); await eventually(async () => !!(await f.nativeState()).streamingItem);
    const session = partner.historySession(), turnId = (await f.nativeState()).active as string;
    const call = originalCall as unknown as (this: CodexAppServerClient, method: string, ...args: unknown[]) => Promise<unknown>;
    CodexAppServerClient.prototype.call = function (this: CodexAppServerClient, method: string, ...args: unknown[]) {
      if (method === 'thread/items/read' && (args[0] as { itemIds?: string[] })?.itemIds?.includes('terminal-held-image')) {
        entered(); return gate.then(() => call.call(this, method, ...args));
      }
      return call.call(this, method, ...args);
    } as typeof originalCall;
    const item = { type: 'imageGeneration', id: 'terminal-held-image', status: 'completed', revisedPrompt: 'synthetic', result: fixtureImage.toString('base64'), failure: null, savedPath: null };
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item }] }); await held;
    let terminal!: () => void;
    const terminalSeen = new Promise<void>(resolve => { terminal = resolve; });
    const unsubscribe = partner.subscribeHistory(id => { if (id === turnId) terminal(); });
    await f.streamCommand({ action: 'complete', text: 'fixture reply' });
    await Promise.race([terminalSeen, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Terminal event was not observed')), 3000))]);
    unsubscribe();
    await Promise.race([partner.historyFence(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Terminal event blocked by image verification')), 3000))]);
    assert.equal((await f.nativeState()).active, null);
    release(); CodexAppServerClient.prototype.call = originalCall;
    const imageId = createHash('sha256').update(fixtureImage).digest('hex');
    const generation = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => !!await partner.historyStore.scopedGeneratedImage(session, imageId)
      && (await partner.historyStore.mediaScanState(session, generation)).complete, 15_000);
    assert.deepEqual((await partner.sharedMedia(imageId, 'original'))?.bytes, fixtureImage);
    const reader = await nativeSyncReader(partner);
    try {
      const messageId = `image:${createHash('sha256').update(JSON.stringify([turnId, item.id])).digest('hex')}`;
      await eventually(async () => reader.rows().some(row => row.messageId === messageId), 15_000);
      assert.equal(reader.rows().find(row => row.messageId === messageId)?.turnId, turnId);
    } finally { await reader.close(); }
  } finally { release(); CodexAppServerClient.prototype.call = originalCall; await partner.close(); await f.close(); }
});

test('a held image read cannot publish into a replacement session after close', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_HOLD_METHOD = 'thread/items/read';
  const previous = await f.createPartner(); let replacement: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  try {
    await previous.submit(crypto.randomUUID(), 'synthetic'); await eventually(async () => !!(await f.nativeState()).streamingItem);
    const oldSession = previous.historySession(), item = { type: 'imageGeneration', id: 'old-scope-image', status: 'completed', revisedPrompt: 'synthetic', result: fixtureImage.toString('base64'), failure: null, savedPath: null };
    await completeWhileItemPagesHeld(f, item);
    await eventually(async () => (await f.requests()).some(request => request.method === 'thread/items/read' && (request.params as { itemIds?: string[] }).itemIds?.includes(item.id)));
    await previous.close();
    const newSession = 'replacement-test-thread';
    await writeFile(join(partnerPaths(f.workspace).managedRoot, 'thread.json'), JSON.stringify({ threadId: newSession, model: 'gpt-6.1-sol' }));
    await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: newSession, next: 1, turns: [] }));
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    delete f.appServer.env.FAKE_HOLD_METHOD;
    replacement = await f.createPartner();
    assert.equal(replacement.historySession(), newSession);
    const imageId = createHash('sha256').update(fixtureImage).digest('hex');
    assert.equal(await replacement.historyStore.scopedGeneratedImage(oldSession, imageId), undefined);
    assert.equal(await replacement.historyStore.scopedGeneratedImage(newSession, imageId), undefined);
    assert.equal(await replacement.sharedMedia(imageId, 'original'), null);
  } finally { await previous.close(); await replacement?.close(); await f.close(); }
});

test('a verified generated image remains readable after its native artifact is removed and Partner restarts', async () => {
  const f = await fixture(); f.appServer.env.FAKE_HISTORY_METRICS = 'true'; let partner = await f.createPartner();
  try {
    const operationId = crypto.randomUUID(); await partner.submit(operationId, 'generate image of a quiet room');
    let native: { turns: Array<{ id: string; status: string; items: Array<{ id: string; type: string; savedPath?: string }> }> };
    await eventually(async () => {
      native = await f.nativeState();
      return native.turns.some(turn => turn.status === 'completed' && turn.items.some(item => item.type === 'imageGeneration' && !!item.savedPath));
    });
    native = await f.nativeState();
    const turn = native.turns.find(value => value.items.some(item => item.type === 'imageGeneration'))!;
    const imageItem = turn.items.find(item => item.type === 'imageGeneration')!, source = imageItem.savedPath!;
    const bytes = await readFile(source), id = createHash('sha256').update(bytes).digest('hex'), session = partner.historySession();
    const generation = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => (await partner.historyStore.mediaScanState(session, generation)).latest?.turnId === turn.id);
    await partner.historyIdle();
    assert.equal((await partner.historyStore.scopedGeneratedImage(session, id))?.sticker, null);
    await unlink(source); const requestOffset = (await f.requests()).length; await partner.close(); partner = await f.createPartner();
    assert.equal((await partner.sharedImageRef(id))?.availability, 'available');
    assert.deepEqual((await partner.sharedMedia(id, 'original'))?.bytes, bytes);
    const reader = await nativeSyncReader(partner);
    try {
      await eventually(async () => reader.rows().some(row => JSON.parse(row.renderJson).images?.some((image: { attachmentId: string }) => image.attachmentId === id)));
    } finally { await reader.close(); }
    const requests = (await f.requests()).slice(requestOffset);
    assert.ok(requests.filter(request => request.method === 'thread/items/list').every(request => Number((request.params as { limit?: number }).limit) <= 8));
    assert.equal((await partner.snapshot()).storageError, false);
  } finally { await partner.close(); await f.close(); }
});

test('same native turn and item in two sessions retain their own saved PNG after native artifacts disappear', async () => {
  const f = await fixture(), paths = partnerPaths(f.workspace);
  const bytesA = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
  const bytesB = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toBuffer();
  const pathA = join(f.directory, 'native-a.png'), pathB = join(f.directory, 'native-b.png');
  await writeFile(pathA, bytesA); await writeFile(pathB, bytesB);
  const idA = createHash('sha256').update(bytesA).digest('hex'), idB = createHash('sha256').update(bytesB).digest('hex');
  const turnId = 'reused-turn', itemId = 'reused-image-item';
  const image = (id: string, path: string) => ({ type: 'imageGeneration', id, status: 'completed', revisedPrompt: 'synthetic', result: '', failure: null, savedPath: path });
  const save = async (session: string, items: object[]) => {
    await writeFile(join(paths.managedRoot, 'thread.json'), JSON.stringify({ threadId: session, model: 'gpt-6.1-sol' }));
    await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: session, next: 10, turns: [{ id: turnId, status: 'completed', startedAt: 1700000000,
      items: [{ type: 'userMessage', id: `user-${session}`, clientId: `source-${session}`, content: [{ type: 'text', text: 'synthetic' }] }, ...items] }] }));
  };
  await mkdir(paths.managedRoot, { recursive: true });
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  const imageMessage = (item: string) => `image:${createHash('sha256').update(JSON.stringify([turnId, item])).digest('hex')}`;
  async function projected(expected: Record<string, string>) {
    const reader = await nativeSyncReader(partner!);
    try {
      await eventually(async () => Object.keys(expected).every(item => reader.rows().some(row => row.messageId === imageMessage(item))), 15_000);
      for (const [item, id] of Object.entries(expected)) {
        const row = reader.rows().find(value => value.messageId === imageMessage(item))!;
        assert.equal(JSON.parse(row.renderJson).images?.[0]?.attachmentId, id);
      }
    } finally { await reader.close(); }
  }
  try {
    await save('session-a', [image(itemId, pathA), image('other-image-item', pathB)]);
    partner = await f.createPartner();
    await projected({ [itemId]: idA, 'other-image-item': idB });
    await partner.historyIdle(); await partner.close();
    await save('session-b', [image(itemId, pathB)]);
    partner = await f.createPartner();
    await projected({ [itemId]: idB });
    assert.equal((await partner.historyStore.generatedImageForItem(`turn:${turnId}`, itemId))?.id, idB);
    assert.equal((await partner.historyStore.scopedGeneratedImageForItem('session-a', `turn:${turnId}`, itemId))?.image.id, idA);
    assert.equal((await partner.historyStore.scopedGeneratedImageForItem('session-a', `turn:${turnId}`, 'other-image-item'))?.image.id, idB);
    await partner.historyIdle(); await partner.close();
    await unlink(pathA); await unlink(pathB);
    await save('session-a', [image(itemId, pathA), image('other-image-item', pathB)]);
    partner = await f.createPartner();
    await projected({ [itemId]: idA, 'other-image-item': idB });
    assert.deepEqual((await partner.sharedMedia(idA, 'original'))?.bytes, bytesA);
    assert.deepEqual((await partner.sharedMedia(idB, 'original'))?.bytes, bytesB);
    assert.equal((await partner.snapshot()).storageError, false);
  } finally { await partner?.close(); await f.close(); }
});

test('legacy generated attachment remains readable without guessing its native item scope or blocking sync', async () => {
  const f = await fixture(), paths = partnerPaths(f.workspace), session = 'thread-fake';
  const turnId = 'legacy-turn', itemId = 'legacy-image-item';
  const imageId = createHash('sha256').update(fixtureImage).digest('hex');
  const attachment = join(paths.attachments, `${imageId}.png`), missingNative = join(f.directory, 'removed-native.png');
  await mkdir(paths.attachments, { recursive: true }); await writeFile(attachment, fixtureImage);
  const store = new Store(paths.database);
  try {
    await store.saveGeneratedImage({ id: imageId, operation_id: `turn:${turnId}`, name: 'legacy.png', media_type: 'image/png', path: attachment }, itemId);
    assert.equal(await store.scopedGeneratedImageForItem(session, `turn:${turnId}`, itemId), undefined);
  } finally { await store.close(); }
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: session, next: 10, turns: [
    { id: turnId, status: 'completed', startedAt: 1700000000, items: [
      { type: 'userMessage', id: 'legacy-user', clientId: 'legacy-source', content: [{ type: 'text', text: 'synthetic' }] },
      { type: 'imageGeneration', id: itemId, status: 'completed', result: '', savedPath: missingNative },
      { type: 'agentMessage', id: 'legacy-answer', text: 'synthetic reply', phase: 'final_answer' },
    ] },
  ] }));
  const partner = await f.createPartner();
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  let reader: Awaited<ReturnType<typeof nativeSyncReader>> | undefined;
  try {
    reader = await nativeSyncReader(partner);
    await eventually(async () => reader!.rows().some(row => row.messageId === 'legacy-answer') && reader!.rows().some(row => row.messageId === 'legacy-source'));
    const imageMessageId = `image:${createHash('sha256').update(JSON.stringify([turnId, itemId])).digest('hex')}`;
    assert.equal(reader.rows().some(row => row.messageId === imageMessageId), false);
    assert.equal(await partner.historyStore.scopedGeneratedImageForItem(session, `turn:${turnId}`, itemId), undefined);
    assert.deepEqual((await partner.sharedMedia(imageId, 'original'))?.bytes, fixtureImage);
    const response = await fetch(`http://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/media/${imageId}/original`);
    assert.equal(response.status, 200); assert.deepEqual(Buffer.from(await response.arrayBuffer()), fixtureImage);
    await partner.historyIdle();
    assert.equal((await partner.snapshot()).storageError, false);
    const operationId = crypto.randomUUID(); await partner.submitNativeDelivery({ operationId, text: 'synthetic next input' });
    await eventually(async () => (await partner.lookupNativeDelivery(operationId))?.state === 'submitted');
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start' && (row.params as { clientUserMessageId?: string }).clientUserMessageId === operationId).length, 1);
  } finally { await reader?.close(); await app.close(); await partner.close(); await f.close(); }
});

for (const [rounds, count] of [[1, 7], [1, 11], [31, 11]] as const) {
  test(`${count} native generated images survive ${rounds === 1 ? 'initial subscription' : 'older history'} and reconnect`, { timeout: 15_000 }, async () => {
    const f = await fixture();
    let app: ReturnType<typeof createWebServer> | undefined;
    let client: Awaited<ReturnType<typeof openChat>> | undefined;
    let socket: WebSocket | undefined;
    let reader: Awaited<ReturnType<typeof nativeSyncReader>> | undefined;
    try {
      const images: Record<string, unknown>[] = [];
      for (let i = 0; i < count; i++) {
        const savedPath = join(f.directory, `native-output-${i}.png`);
        await sharp({ create: { width: 1, height: 1, channels: 4,
          background: { r: i * 20, g: 0, b: 0, alpha: 1 } } }).png().toFile(savedPath);
        images.push({ type: 'imageGeneration', id: `generated-${i}`, status: 'completed',
          revisedPrompt: 'synthetic native output', result: '', failure: null, savedPath });
      }
      const turns = Array.from({ length: rounds }, (_, i) => ({
        id: `history-turn-${i}`, status: 'completed', startedAt: 1700000000 + i,
        completedAt: 1700000000 + i, error: null, items: [
          { type: 'userMessage', id: `history-user-${i}`, clientId: `history-input-${i}`,
            content: [{ type: 'text', text: `human ${i}` }] },
          { type: 'agentMessage', id: `history-agent-${i}`, text: `partner ${i}`, phase: 'final_answer' },
          ...(i === 0 ? images : []),
        ],
      }));
      await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: rounds + 1, turns }));
      const partner = await f.createPartner();
      const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
      await eventually(async () => (await partner.historyStore.mediaScanState(session, generation)).complete);
      const expectedIds = await Promise.all(images.map(async image => createHash('sha256').update(await readFile(image.savedPath as string)).digest('hex')));
      for (const id of expectedIds) assert.equal((await partner.historyStore.scopedGeneratedImage(partner.historySession(), id))?.sticker, null);
      reader = await nativeSyncReader(partner);
      await eventually(async () => reader!.rows().filter(row => JSON.parse(row.renderJson).images?.length).length === expectedIds.length);
      app = createWebServer(partner, join(f.directory, 'assets'));
      app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
      const origin = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
      let view: ChatView | undefined;
      const connect = () => {
        socket = new WebSocket(origin.replace('http:', 'ws:') + '/api/chat/socket');
        return openChat(socket, value => { view = value; }, () => {});
      };
      for (let connection = 0; connection < 2; connection++) {
        client = await connect();
        assert.ok(view, 'initial subscription produces a view');
        assert.equal(view.before, null);
        const messages: Array<{ id: string; text: string; imageState?: string; images?: Array<{ attachmentId: string }> }> = reader.rows().map(row => ({ id: row.messageId, text: row.text, ...JSON.parse(row.renderJson) }));
        const reply = messages.find(message => message.id === 'history-agent-0')!;
        assert.equal(reply.text, 'partner 0');
        assert.deepEqual(messages.filter(message => message.imageState === 'ready').flatMap(message => message.images?.map(image => image.attachmentId) ?? []), expectedIds);
        assert.equal(messages.filter(message => message.id === reply.id).length, 1);
        const albumIds = [];
        let cursor: string | null = null;
        do {
          const album = await client.album({ sessionId: view.sessionId, cursor });
          albumIds.push(...album.images.map(image => image.id)); cursor = album.nextCursor;
        } while (cursor);
        assert.deepEqual(new Set(albumIds), new Set(expectedIds));
        client.close(); client = undefined; view = undefined;
      }
      await reader.close(); reader = undefined;
    } finally {
      await reader?.close(); client?.close(); socket?.close(); await app?.close(); await f.close();
    }
  });
}

test('native sync retains a generated image identity while its bytes are missing', async () => {
  const f = await fixture();
  const nativePath = join(f.directory, 'native-image.png');
  await sharp({ create: { width: 1, height: 1, channels: 4, background: '#112233' } }).png().toFile(nativePath);
  const turns = [{ id: 'image-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'user', clientId: 'input', content: [{ type: 'text', text: 'make image' }] },
    { type: 'imageGeneration', id: 'image-item', status: 'completed', savedPath: nativePath, result: '' },
  ] }];
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: 10, turns }));
  const partner = await f.createPartner();
  let app: ReturnType<typeof createWebServer> | undefined, client: Awaited<ReturnType<typeof openChat>> | undefined;
  try {
    const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => (await partner.historyStore.mediaScanState(session, generation)).complete);
    const image = { id: createHash('sha256').update(await readFile(nativePath)).digest('hex') };
    const stored = (await partner.historyStore.scopedGeneratedImage(partner.historySession(), image.id))?.image;
    assert.ok(stored); const bytes = await readFile(stored.path);
    await unlink(stored.path);
    app = createWebServer(partner, join(f.directory, 'assets'));
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    let view: ChatView | undefined;
    client = await openChat(new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`), next => { view = next; }, () => {});
    await eventually(async () => !!view);
    assert.equal(view!.before, null);
    const reader = await nativeSyncReader(partner);
    try {
      await eventually(async () => reader.rows().some(row => row.messageId.startsWith('image:')));
      const row = reader.rows().find(value => value.messageId.startsWith('image:'))!;
      const missing = JSON.parse(row.renderJson);
      assert.equal(missing.images?.[0]?.attachmentId, image.id);
      assert.equal(missing.images?.[0]?.availability, 'missing');
      await writeFile(stored.path, bytes);
      assert.equal((await partner.sharedImageRef(image.id))?.availability, 'available');
      assert.equal(reader.rows().filter(value => value.messageId === row.messageId).length, 1);
    } finally { await reader.close(); }
  } finally { client?.close(); await app?.close(); await f.close(); }
});

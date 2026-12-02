import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CodexAppServerClient } from '@jaminzhou/codex-app-server-client';
import sharp from 'sharp';
import { fixture, eventually } from './fixture.ts';
import { StickerCatalog, packStickerId } from '../runtime/sticker-catalog.ts';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';
import { readThumbnailSource, thumbnailIdentity } from '../runtime/image-thumbnails.ts';
import { Store } from '../runtime/store.ts';
import { createWebServer } from './web-server.ts';
import { conversationImageId } from '../runtime/conversation-images.ts';
import { nativeSyncReader } from './native-sync-reader-fixture.ts';
import type { ImageRef } from '@lamplit/contracts';

for (const missingIdentity of [false, true]) test(`a previously projected sticker image remains readable without ${missingIdentity ? 'native and catalogue identity' : 'its catalog identity'}`, async () => {
  const f = await fixture();
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toBuffer();
  const turnId = 'saved-sticker-turn', itemId = 'saved-sticker-item', sourceId = 'saved-sticker-source';
  const stickerId = 'uninstalled-sticker', version = 'a'.repeat(64);
  const imageId = createHash('sha256').update(JSON.stringify([`turn:${turnId}`, itemId, stickerId, version])).digest('hex');
  const catalogueId = conversationImageId('agent', `turn:${turnId}:${imageId}`);
  const path = join(f.workspace, '.lamplit', 'generated', 'original.png');
  await mkdir(join(f.workspace, '.lamplit', 'generated'), { recursive: true }); await writeFile(path, png);
  const store = new Store(partnerPaths(f.workspace).database);
  try {
    await store.ensureMessage(sourceId, 123, 'synthetic');
    await store.saveGeneratedImage({ id: imageId, operation_id: `turn:${turnId}`, name: 'saved.png', media_type: 'image/png', path }, itemId);
    // A prior published photo has no assumed session/turn ownership.
    await store.writeMediaIndex('previous-photos', [{ kind: 'photo', id: catalogueId, createdAt: 123, filename: 'saved.png', path, mediaType: 'image/png', origin: 'agent' }],
      { kind: 'photos', collectionId: 'previous-photos' });
  } finally { await store.close(); }
  const item = { type: 'mcpToolCall', id: itemId, server: 'companion', tool: 'send_sticker', arguments: {}, status: 'completed',
    result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'sticker', ...(missingIdentity ? {} : { id: stickerId, version }), name: 'saved.png', tags: [], mediaType: 'image/png' }) }] } };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: 5, turns: [{ id: turnId, status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'saved-user', clientId: sourceId, content: [{ type: 'text', text: 'synthetic' }] }, item,
  ] }] }));
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  let app: ReturnType<typeof createWebServer> | undefined;
  try {
    partner = await f.createPartner();
    const image = await partner.sharedImageRef(imageId);
    assert.equal(image?.availability, 'available');
    if (image?.sticker) assert.deepEqual(image.sticker, { id: stickerId, version });
    if (!missingIdentity) {
      const reader = await nativeSyncReader(partner);
      try { await eventually(async () => reader.rows().some(row => JSON.parse(row.renderJson).images?.some((value: { attachmentId: string }) => value.attachmentId === imageId))); }
      finally { await reader.close(); }
    }
    const album = await partner.conversationImages();
    assert.ok(album.images.some(value => value.filename === 'saved.png'));
    app = createWebServer(partner, join(f.directory, 'assets'), { authorize: async req => req.headers.authorization === 'fixture-owner' });
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    const origin = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`, headers = { authorization: 'fixture-owner' };
    const original = await fetch(`${origin}/api/chat/media/${imageId}/original`, { headers });
    assert.equal(original.status, 200); assert.deepEqual(Buffer.from(await original.arrayBuffer()), png);
    const thumb = await fetch(`${origin}/api/image-thumbnails/chat/${imageId}`, { headers });
    assert.equal(thumb.status, 200); assert.equal(thumb.headers.get('content-type'), 'image/webp');
    assert.equal((await fetch(`${origin}/api/chat/media/${imageId}/original`)).status, 401);
    const favorite = await fetch(`${origin}/api/stickers/favorites/image`, { method: 'POST', headers: { ...headers, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: partner.historySession(), imageId, name: 'synthetic', tags: [] }) });
    assert.equal(favorite.status, 200);
    const saved = await favorite.json() as { sticker: { id: string; version: string }; favorite: boolean };
    assert.equal(saved.favorite, true); assert.equal(saved.sticker.id, `chat_${catalogueId}`);
    assert.equal(saved.sticker.version, createHash('sha256').update(png).digest('hex'));
    assert.notEqual(saved.sticker.id, stickerId, 'a shared path does not establish a prior catalogue identity');
    const denied = await fetch(`${origin}/api/stickers/favorites/image`, { method: 'POST', headers: { ...headers, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: partner.historySession(), imageId: 'b'.repeat(64), name: 'synthetic', tags: [] }) });
    assert.ok(denied.status >= 400, 'unpublished images cannot be added to favorites');
  } finally { await app?.close(); await partner?.close(); await f.close(); }
});

test('a completed mixed file operation keeps its preserved sticker and long-lived bytes', async () => {
  const f = await fixture(); const realNow = Date.now;
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toBuffer();
  const catalog = await StickerCatalog.open(f.workspace);
  await catalog.importPack({ id: 'cats', name: 'cats', description: '', stickers: [{ id: 'one', file: 'one.png', name: 'cat', tags: [] }] }, new Map([['one.png', { bytes: png, mediaType: 'image/png' }]]));
  const sticker = (await catalog.get(packStickerId('cats', 'one')))!;
  const partner = await f.createPartner();
  try {
    const sessionId = (await partner.snapshot()).sessionId, operationId = crypto.randomUUID(), owner = { ownerId: 'owner', sessionId };
    const backend = partner.stickerBackend(async () => true, () => true);
    const stage = { sessionId, operationId, sticker: { id: sticker.id, version: sticker.version } };
    const staged = await backend.stage(stage, async () => true);
    const manifest = { sessionId, operationId, files: [{ id: 'f', name: 'f', mediaType: '', size: 0 }] };
    await partner.fileOperationReserve(manifest, owner, async () => true, () => true);
    await partner.fileOperationReceive(operationId, 'f', (async function* () {})(), owner, async () => true, () => true);
    await partner.fileOperationComplete(operationId, owner, async () => true, () => true);
    Date.now = () => realNow() + 30 * 24 * 60 * 60 * 1000;
    await partner.fileOperationReserve({ ...manifest, operationId: crypto.randomUUID() }, owner, async () => true, () => true);
    // Restaging an operation that is already recorded is idempotent, and nothing
    // is retired or deleted, so the preserved sticker bytes stay readable.
    assert.deepEqual((await backend.stage(stage, async () => true)).image, staged.image);
    assert.ok((await partner.fileOperationStatus(operationId, owner, async () => true))?.result);
    assert.deepEqual((await partner.sharedMedia(staged.image.attachmentId, 'original'))?.bytes, png);
    assert.ok(await partner.sharedMedia(staged.image.attachmentId, 'preview'));
  } finally { Date.now = realNow; await partner.close(); catalog.close(); await f.close(); }
});

test('completed Companion sticker call projects one GIF image and retains it after reimport and native restart', async () => {
  const f = await fixture();
  const pixels = Buffer.from([255,0,0,255, 0,255,0,255]);
  const gif = await sharp(pixels, { raw: { width: 1, height: 2, channels: 4, pageHeight: 1 } }).gif({ delay: [100, 100], loop: 0 }).toBuffer();
  const changed = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toBuffer();
  const manifest = { id: 'cats', name: '猫', description: '', stickers: [{ id: 'one', file: 'one.gif', name: '猫猫', tags: ['开心'] }] };
  const catalog = await StickerCatalog.open(f.workspace);
  await catalog.importPack(manifest, new Map([['one.gif', { bytes: gif, mediaType: 'image/gif' }]]));
  const old = (await catalog.get(packStickerId('cats', 'one')))!;
  f.appServer.env.FAKE_STICKER_RESULT = JSON.stringify({ kind: 'sticker', id: old.id, version: old.version, name: old.name, tags: old.tags, mediaType: old.mediaType });
  f.appServer.env.FAKE_STICKER_IMAGE = (await catalog.asset(old.id, old.version)).model.toString('base64');
  let partner = await f.createPartner();
  const imageFromSync = async () => {
    const reader = await nativeSyncReader(partner);
    try {
      await eventually(async () => reader.rows().some(row => JSON.parse(row.renderJson).images?.length));
      const row = reader.rows().find(value => JSON.parse(value.renderJson).images?.length)!;
      return (JSON.parse(row.renderJson) as { images: ImageRef[] }).images[0]!;
    } finally { await reader.close(); }
  };
  try {
    await partner.submit(crypto.randomUUID(), 'send sticker');
    const image = await imageFromSync();
    assert.deepEqual(image.sticker, { id: old.id, version: old.version });
    assert.equal(image.mediaType, 'image/gif');
    assert.equal('animated' in image, false);
    assert.deepEqual((await partner.sharedMedia(image.attachmentId, 'original'))?.bytes, gif);
    assert.equal((await sharp(gif, { animated: true }).metadata()).pages, 2);
    const next = { ...manifest, stickers: [{ ...manifest.stickers[0]!, file: 'one.png' }] };
    await catalog.importPack(next, new Map([['one.png', { bytes: changed, mediaType: 'image/png' }]]));
    await partner.close(); partner = await f.createPartner();
    const restored = await imageFromSync();
    assert.deepEqual(restored.sticker, image.sticker);
    assert.equal('animated' in restored, false);
    assert.deepEqual((await partner.sharedMedia(restored.attachmentId, 'original'))?.bytes, gif);
  } finally { catalog.close(); await f.close(); }
});

test('two stickers sharing an asset retain distinct identities without inferring old links from a path', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toBuffer();
  const catalog = await StickerCatalog.open(f.workspace);
  for (const id of ['first', 'second']) await catalog.importPack({ id, name: id, description: '', stickers: [{ id: 'one', file: 'one.png', name: 'synthetic', tags: [] }] }, new Map([['one.png', { bytes: png, mediaType: 'image/png' }]]));
  const stickers = await Promise.all(['first', 'second'].map(id => catalog.get(packStickerId(id, 'one'))));
  assert.ok(stickers[0] && stickers[1]);
  const assets = await Promise.all(stickers.map(sticker => catalog.historicalAsset(sticker!.id, sticker!.version)));
  assert.equal(assets[0]!.path, assets[1]!.path); assert.equal(stickers[0]!.version, stickers[1]!.version); assert.notEqual(stickers[0]!.id, stickers[1]!.id);
  let partner = await f.createPartner();
  try {
    const session = partner.historySession();
    await partner.submit(crypto.randomUUID(), 'synthetic'); await eventually(async () => !!(await f.nativeState()).streamingItem);
    const turnId = (await f.nativeState()).active as string;
    const items = stickers.map((sticker, i) => ({ type: 'mcpToolCall', id: `shared-sticker-${i}`, server: 'companion', tool: 'send_sticker', arguments: {}, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'sticker', id: sticker!.id, version: sticker!.version, name: sticker!.name, tags: sticker!.tags, mediaType: sticker!.mediaType }) }] } }));
    const ids = items.map((item, i) => createHash('sha256').update(JSON.stringify([`turn:${turnId}`, item.id, stickers[i]!.id, stickers[i]!.version])).digest('hex'));
    await f.streamCommand({ action: 'timeline', entries: items.map(item => ({ method: 'item/completed', item })) }); await partner.historyFence();
    await eventually(async () => (await Promise.all(ids.map(id => partner.historyStore.scopedGeneratedImage(session, id)))).every(Boolean));
    for (const [i, id] of ids.entries()) assert.deepEqual((await partner.historyStore.scopedGeneratedImage(session, id))?.sticker, { id: stickers[i]!.id, version: stickers[i]!.version });
    const staleId = createHash('sha256').update(JSON.stringify([`turn:${turnId}`, items[0]!.id, stickers[1]!.id, stickers[1]!.version])).digest('hex');
    const version = partner.historyEventVersion();
    await f.streamCommand({ action: 'event', notification: { method: 'item/completed', params: { threadId: session, turnId, completedAtMs: Date.now(), item: { ...items[0], result: items[1]!.result } } } });
    await eventually(async () => partner.historyEventVersion() > version); await partner.historyFence();
    assert.equal(await partner.historyStore.scopedGeneratedImage(session, staleId), undefined);
    await f.streamCommand({ action: 'complete', text: 'synthetic final' });
    const generation = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => (await partner.historyStore.mediaScanState(session, generation)).latest?.turnId === turnId);
    await partner.historyIdle(); await partner.close();
    // An old row without an identity remains displayable; sharing its path is
    // not evidence for either catalogue ID.
    const database = new DatabaseSync(partnerPaths(f.workspace).database);
    try { const remove = database.prepare('DELETE FROM generated_image_scopes WHERE session_id=? AND image_id=?'); for (const id of ids) remove.run(session, id); }
    finally { database.close(); }
    partner = await f.createPartner();
    for (const [i, id] of ids.entries()) {
      const ref = await partner.sharedImageRef(id);
      if (ref?.sticker) assert.deepEqual(ref.sticker, { id: stickers[i]!.id, version: stickers[i]!.version });
      assert.deepEqual((await partner.sharedMedia(id, 'original'))?.bytes, png);
    }
    const reader = await nativeSyncReader(partner);
    try {
      await eventually(async () => reader.rows().filter(row => JSON.parse(row.renderJson).images?.length).length === ids.length);
      for (const [i, item] of items.entries()) assert.deepEqual((await partner.historyStore.scopedGeneratedImageForItem(session, `turn:${turnId}`, item.id))?.sticker,
        { id: stickers[i]!.id, version: stickers[i]!.version });
    } finally { await reader.close(); }
  } finally { catalog.close(); await partner.close(); await f.close(); }
});

test('a scoped sticker remains verified without native history after the native item is corrected', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toBuffer();
  const catalog = await StickerCatalog.open(f.workspace);
  await catalog.importPack({ id: 'proof', name: 'proof', description: '', stickers: [{ id: 'one', file: 'one.png', name: 'synthetic', tags: [] }] }, new Map([['one.png', { bytes: png, mediaType: 'image/png' }]]));
  const sticker = (await catalog.get(packStickerId('proof', 'one')))!;
  const asset = await catalog.historicalAsset(sticker.id, sticker.version);
  let partner = await f.createPartner(); const originalCall = CodexAppServerClient.prototype.call;
  let calls = 0;
  try {
    await partner.submit(crypto.randomUUID(), 'synthetic'); await eventually(async () => !!(await f.nativeState()).streamingItem);
    const sessionId = partner.historySession(), turnId = (await f.nativeState()).active as string;
    const item = { type: 'mcpToolCall', id: 'corrected-sticker', server: 'companion', tool: 'send_sticker', arguments: {}, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'sticker', id: sticker.id, version: sticker.version, name: sticker.name, tags: sticker.tags, mediaType: sticker.mediaType }) }] } };
    const imageId = createHash('sha256').update(JSON.stringify([`turn:${turnId}`, item.id, sticker.id, sticker.version])).digest('hex');
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item }] }); await partner.historyFence();
    await eventually(async () => !!await partner.historyStore.scopedGeneratedImage(sessionId, imageId));
    assert.deepEqual((await partner.historyStore.scopedGeneratedImage(sessionId, imageId))?.sticker, { id: sticker.id, version: sticker.version });
    await f.streamCommand({ action: 'correct', turnId, item: { ...item, status: 'failed', result: null } }); await partner.historyFence(); await partner.historyIdle();
    const call = originalCall as unknown as (this: CodexAppServerClient, method: string, ...args: unknown[]) => Promise<unknown>;
    const unavailable = function (this: CodexAppServerClient, method: string, ...args: unknown[]) {
      if (['thread/items/read', 'thread/items/list', 'thread/turns/list'].includes(method)) { calls++; return Promise.reject(new Error('fixture native history unavailable')); }
      return call.call(this, method, ...args);
    } as typeof originalCall;
    CodexAppServerClient.prototype.call = unavailable;
    await assert.rejects(partner.historyItems(turnId, [item.id]), /fixture native history unavailable/); calls = 0;
    const ref = await partner.sharedImageRef(imageId);
    assert.deepEqual(ref?.sticker, { id: sticker.id, version: sticker.version }); assert.equal(ref?.availability, 'available');
    assert.deepEqual((await partner.sharedMedia(imageId, 'original'))?.bytes, png);
    const source = await partner.thumbnailSource('chat', imageId); assert.ok(source);
    const identity = await thumbnailIdentity(source); assert.ok(identity);
    assert.deepEqual(await readThumbnailSource(source, identity), png); assert.equal(calls, 0);
    CodexAppServerClient.prototype.call = originalCall; await partner.close();
    f.appServer.env.FAKE_RESUME_ACTIVE = 'true'; partner = await f.createPartner(); await partner.historyIdle();
    assert.deepEqual((await partner.historyStore.scopedGeneratedImage(sessionId, imageId))?.sticker, { id: sticker.id, version: sticker.version });
    CodexAppServerClient.prototype.call = unavailable; calls = 0;
    assert.deepEqual((await partner.sharedImageRef(imageId))?.sticker, { id: sticker.id, version: sticker.version });
    assert.deepEqual((await partner.sharedMedia(imageId, 'original'))?.bytes, png);
    const restarted = await partner.thumbnailSource('chat', imageId); assert.ok(restarted);
    const restartedIdentity = await thumbnailIdentity(restarted); assert.ok(restartedIdentity);
    assert.deepEqual(await readThumbnailSource(restarted, restartedIdentity), png); assert.equal(calls, 0);
    const changedPng = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
    await writeFile(asset.path, changedPng);
    assert.equal((await partner.sharedImageRef(imageId))?.availability, 'available');
    assert.deepEqual((await partner.sharedMedia(imageId, 'original'))?.bytes, changedPng);
    const changed = await partner.thumbnailSource('chat', imageId); assert.ok(changed);
    const changedIdentity = await thumbnailIdentity(changed); assert.ok(changedIdentity);
    assert.deepEqual(await readThumbnailSource(changed, changedIdentity), changedPng); assert.equal(calls, 0);
  } finally { CodexAppServerClient.prototype.call = originalCall; catalog.close(); await partner.close(); await f.close(); }
});

test('authenticated Human ID staging submits a static native model frame and restores the animated original', async () => {
  const { join } = await import('node:path');
  const { readFile } = await import('node:fs/promises');
  const { createWebServer } = await import('./web-server.ts');
  const f = await fixture(); await f.holdProvider(true);
  const gif = await sharp(Buffer.from([255,0,0,255, 0,255,0,255]), { raw: { width: 1, height: 2, channels: 4, pageHeight: 1 } }).gif({ delay: [100, 100], loop: 0 }).toBuffer();
  const catalog = await StickerCatalog.open(f.workspace);
  const manifest = { id: 'cats', name: '猫', description: 'animated', stickers: [{ id: 'one', file: 'one.gif', name: '挥手', tags: ['开心'] }] };
  await catalog.importPack(manifest, new Map([['one.gif', { bytes: gif, mediaType: 'image/gif' }]]));
  const sticker = (await catalog.get(packStickerId('cats', 'one')))!;
  let partner = await f.createPartner();
  const app = createWebServer(partner, join(f.directory, 'assets'), { authorize: async request => request.headers.authorization === 'fixture-owner' });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const origin = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const headers = { origin, authorization: 'fixture-owner', 'content-type': 'application/json' };
  try {
    const sessionId = (await partner.snapshot()).sessionId, operationId = crypto.randomUUID();
    const stage = { sessionId, operationId, sticker: { id: sticker.id, version: sticker.version } };
    assert.equal((await fetch(origin + '/api/stickers/stage', { method: 'POST', headers: { ...headers, authorization: 'bad' }, body: JSON.stringify(stage) })).status, 401);
    const response = await fetch(origin + '/api/stickers/stage', { method: 'POST', headers, body: JSON.stringify(stage) });
    assert.equal(response.status, 200); const staged = await response.json();
    assert.deepEqual(staged.image.sticker, stage.sticker);
    const backend = partner.stickerBackend(async () => true, () => true);
    const [thumbnail, concurrent] = await Promise.all([
      backend.media(sticker.version, 'thumbnail'), backend.media(sticker.version, 'thumbnail'),
    ]);
    assert.equal(thumbnail?.mediaType, 'image/webp');
    assert.equal((await sharp(thumbnail!.bytes).metadata()).format, 'webp');
    assert.deepEqual(concurrent?.bytes, thumbnail?.bytes);
    assert.deepEqual((await backend.media(sticker.version, 'thumbnail'))?.bytes, thumbnail?.bytes);
    const preview = await partner.sharedMedia(staged.image.attachmentId, 'preview');
    assert.equal(preview?.mediaType, 'image/jpeg');
    assert.equal((await sharp(preview!.bytes).metadata()).format, 'jpeg');
    let checks = 0;
    const revoked = partner.stickerBackend(async () => ++checks === 1, () => false);
    await assert.rejects(revoked.media(sticker.version, 'thumbnail'), /Unauthorized/u);
    await assert.rejects(partner.stickerBackend(async () => false, () => false).media(sticker.version, 'thumbnail'), /Unauthorized/u);
    assert.deepEqual((await backend.stage(stage, async () => true)).image, staged.image);
    assert.equal((await partner.conversationImages()).images.length, 0);
    const submission = { operationId, text: '', images: [staged.image] };
    await partner.submitNativeDelivery(submission); await partner.submitNativeDelivery(submission);
    await partner.submitNativeDelivery({ ...submission, images: [{ ...staged.image, sticker: { version: sticker.version, id: sticker.id } }] });
    await eventually(async () => await f.consumed(operationId));
    const starts = (await f.requests()).filter(request => request.method === 'turn/start');
    assert.equal(starts.length, 1);
    const params = starts[0]!.params as { input: Array<{ type: string; path?: string }>; additionalContext: Record<string, { value: string }> };
    const model = await readFile(params.input.find(input => input.type === 'localImage')!.path!);
    assert.equal((await sharp(model).metadata()).format, 'jpeg');
    assert.equal((await sharp(model, { animated: true }).metadata()).pages ?? 1, 1);
    assert.notDeepEqual(model, gif);
    assert.match(params.additionalContext['codex-for-love.sticker']!.value, /挥手/u);
    assert.match(params.additionalContext['codex-for-love.sticker']!.value, /开心/u);
    const media = await fetch(`${origin}/api/chat/media/${staged.image.attachmentId}/original`, { headers });
    assert.equal(media.headers.get('content-type'), 'image/gif');
    assert.deepEqual(Buffer.from(await media.arrayBuffer()), gif);
    await eventually(async () => (await partner.lookupNativeDelivery(operationId))?.state === 'submitted');
    const view = await createCodexChatBackend(partner).read();
    assert.deepEqual(view.messages.find(message => message.operationId === operationId)?.images?.[0], staged.image);
    await eventually(async () => (await partner.conversationImages()).images.length === 1);
    const favoriteBackend = partner.stickerBackend(async () => true, () => true);
    await assert.rejects(favoriteBackend.favoriteImage({ sessionId, imageId: 'a'.repeat(64), name: 'bad', tags: [] }, async () => true));
    const favorite = await favoriteBackend.favoriteImage({ sessionId, imageId: staged.image.attachmentId, name: 'saved', tags: ['聊天'] }, async () => true);
    assert.equal(favorite.favorite, true);
    assert.equal((await catalog.listStickers({ participant: 'agent', cursor: null, limit: 10 })).stickers.length, 0);
    await catalog.favorite('human', favorite.sticker.id, false);
    assert.deepEqual((await partner.sharedMedia(staged.image.attachmentId, 'original'))?.bytes, gif);
    assert.equal((await partner.conversationImages()).images.length, 1);
    await app.close(); await partner.close();
    const { DatabaseSync } = await import('node:sqlite');
    const { partnerPaths } = await import('../runtime/storage-paths.ts');
    const database = new DatabaseSync(partnerPaths(f.workspace).database);
    try {
      const row = database.prepare('SELECT payload FROM staged_images WHERE operation_id=?').get(operationId) as { payload: string };
      const variant = JSON.parse(row.payload).variants[0];
      assert.equal(typeof variant.previewPath, 'string'); assert.equal(typeof variant.modelPath, 'string');
      assert.equal(variant.preview, undefined); assert.equal(variant.model, undefined);
      assert.equal(row.payload.includes(gif.toString('base64')), false);
    } finally { database.close(); }
    partner = await f.createPartner();
    const restored = await createCodexChatBackend(partner).read();
    assert.deepEqual(restored.messages.find(message => message.operationId === operationId)?.images?.[0], staged.image);
    assert.deepEqual((await partner.sharedMedia(staged.image.attachmentId, 'original'))?.bytes, gif);
  } finally { await app.close().catch(() => undefined); catalog.close(); await f.close(); }
});

test('uncertain sticker native admission is never automatically replayed after restart', async () => {
  const { writeFile } = await import('node:fs/promises');
  const f = await fixture(); f.appServer.env.FAKE_IMAGES_FIXTURE = 'true';
  await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, JSON.stringify({ hold: true, mode: 'uncertain' }));
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
  const catalog = await StickerCatalog.open(f.workspace);
  await catalog.importPack({ id: 'cats', name: '猫', description: '', stickers: [{ id: 'one', file: 'one.png', name: '猫', tags: [] }] }, new Map([['one.png', { bytes: png, mediaType: 'image/png' }]]));
  const sticker = (await catalog.get(packStickerId('cats', 'one')))!;
  let partner = await f.createPartner();
  try {
    const sessionId = (await partner.snapshot()).sessionId, operationId = crypto.randomUUID();
    const staged = await partner.stickerBackend(async () => true, () => true).stage({ sessionId, operationId, sticker: { id: sticker.id, version: sticker.version } }, async () => true);
    await partner.submitNativeDelivery({ operationId, text: '', images: [staged.image] });
    await eventually(async () => (await f.requests()).some(request => request.method === 'turn/start' && (request.params as { clientUserMessageId?: string }).clientUserMessageId === operationId));
    assert.equal(await partner.lookupNativeDelivery(operationId), null);
    const count = (await f.requests()).filter(request => request.method === 'turn/start').length;
    await partner.close(); partner = await f.createPartner();
    assert.equal((await f.requests()).filter(request => request.method === 'turn/start').length, count);
    assert.equal(await partner.lookupNativeDelivery(operationId), null);
  } finally { catalog.close(); await f.close(); }
});

test('a corrupted staged representative frame fails before native admission', async () => {
  const { writeFile } = await import('node:fs/promises');
  const f = await fixture(); const catalog = await StickerCatalog.open(f.workspace);
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
  await catalog.importPack({ id: 'cats', name: '猫', description: '', stickers: [{ id: 'one', file: 'one.png', name: '猫', tags: [] }] }, new Map([['one.png', { bytes: png, mediaType: 'image/png' }]]));
  const sticker = (await catalog.get(packStickerId('cats', 'one')))!;
  const asset = await catalog.asset(sticker.id, sticker.version); const partner = await f.createPartner();
  try {
    const sessionId = (await partner.snapshot()).sessionId, operationId = crypto.randomUUID();
    const staged = await partner.stickerBackend(async () => true, () => true).stage({ sessionId, operationId, sticker: { id: sticker.id, version: sticker.version } }, async () => true);
    await writeFile(asset.modelPath, Buffer.from([255, 216, 255, 1]));
    assert.equal((await partner.submitNativeDelivery({ operationId, text: '', images: [staged.image] }))?.state, 'failed');
    assert.equal((await f.requests()).filter(request => request.method === 'turn/start').length, 0);
    assert.equal((await partner.conversationImages()).images.length, 0);
  } finally { catalog.close(); await f.close(); }
});

test('chat reads its retained image while catalogue attachment verification remains strict', async () => {
  const { writeFile } = await import('node:fs/promises');
  const { imagePath } = await import('../runtime/images.ts');
  const f = await fixture(); await f.holdProvider(true);
  const catalog = await StickerCatalog.open(f.workspace);
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
  await catalog.importPack({ id: 'cats', name: '猫', description: '', stickers: [{ id: 'one', file: 'one.png', name: '猫', tags: [] }] }, new Map([['one.png', { bytes: png, mediaType: 'image/png' }]]));
  const sticker = (await catalog.get(packStickerId('cats', 'one')))!; const partner = await f.createPartner();
  try {
    const sessionId = (await partner.snapshot()).sessionId, operationId = crypto.randomUUID();
    const staged = await partner.stickerBackend(async () => true, () => true).stage({ sessionId, operationId, sticker: { id: sticker.id, version: sticker.version } }, async () => true);
    await partner.submitNativeDelivery({ operationId, text: '', images: [staged.image] }); await eventually(async () => await f.consumed(operationId));
    await eventually(async () => (await partner.conversationImages()).images.some(image => image.attachmentId === staged.image.attachmentId));
    const changed = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toBuffer();
    await writeFile(imagePath(f.workspace, { id: staged.image.attachmentId, media_type: 'image/png' }), changed);
    assert.equal((await partner.conversationImages()).images.find(image => image.filename === staged.image.name)?.attachmentId, undefined);
    assert.equal((await partner.sharedImageRef(staged.image.attachmentId))?.availability, 'available');
    assert.deepEqual((await partner.sharedMedia(staged.image.attachmentId, 'original'))?.bytes, changed);
    const source = await partner.thumbnailSource('chat', staged.image.attachmentId); assert.ok(source);
    const identity = await thumbnailIdentity(source); assert.ok(identity);
    assert.deepEqual(await readThumbnailSource(source, identity), changed);
    assert.deepEqual((await catalog.asset(sticker.id, sticker.version)).original, png);
  } finally { catalog.close(); await f.close(); }
});

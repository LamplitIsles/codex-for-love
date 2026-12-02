import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fixture, eventually } from './fixture.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';
import { readMediaIndexView } from '../runtime/media-index.ts';
import { Store } from '../runtime/store.ts';
import { conversationImageId } from '../runtime/conversation-images.ts';

test('a legacy photo snapshot switches atomically and remains available to offline MCP', async () => {
  const f = await fixture(), paths = partnerPaths(f.workspace);
  await mkdir(paths.managedRoot, { recursive: true });
  const images = Array.from({ length: 70 }, (_, i) => ({ id: i.toString(16).padStart(64, '0'), filename: `photo-${i}.png`,
    path: join(f.directory, `photo-${i}.png`), mediaType: 'image/png', created: i, origin: 'historical', available: false }));
  const complete = JSON.stringify(images), broken = complete.slice(0, -1);
  await writeFile(paths.conversationImages, broken);
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  const client = new Client({ name: 'photo-migration-test', version: '1' });
  try {
    await assert.rejects(f.createPartner(), /Incomplete legacy photo snapshot/);
    assert.equal(await readFile(paths.conversationImages, 'utf8'), broken);
    const db = new DatabaseSync(paths.database, { readOnly: true });
    try { assert.equal(readMediaIndexView(db, 'photos'), undefined); } finally { db.close(); }
    await writeFile(paths.conversationImages, complete);
    partner = await f.createPartner();
    const first = await partner.sharedAlbum({ limit: 50 });
    assert.equal(first.images.length, 50); assert.ok(first.nextCursor);
    const second = await partner.sharedAlbum({ limit: 50, cursor: first.nextCursor });
    assert.deepEqual([...first.images, ...second.images].map(image => image.catalogueId), [...images].reverse().map(image => image.id));
    await assert.rejects(stat(paths.conversationImages), { code: 'ENOENT' });
    await partner.close(); partner = undefined;
    const script = fileURLToPath(new URL('../runtime/companion-mcp.ts', import.meta.url));
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [script, f.workspace], stderr: 'ignore' }));
    const list = async (cursor?: string) => {
      const result = await client.callTool({ name: 'list_photos', arguments: { limit: 50, ...(cursor ? { cursor } : {}) } }) as { content: Array<{ text: string }> };
      return JSON.parse(result.content[0]!.text) as { images: Array<{ id: string }>; nextCursor?: string };
    };
    const one = await list(); assert.ok(one.nextCursor);
    const two = await list(one.nextCursor);
    assert.deepEqual([...one.images, ...two.images].map(image => image.id), [...images].reverse().map(image => image.id));
  } finally { try { await client.close(); await partner?.close(); } finally { await f.close(); } }
});

test('favorite by attachment preserves the first photo registered at the same path', async () => {
  const f = await fixture(), paths = partnerPaths(f.workspace);
  const path = join(paths.managedRoot, 'historical-media', 'same.png');
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  try {
    await mkdir(join(paths.managedRoot, 'historical-media'), { recursive: true });
    await writeFile(path, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=', 'base64'));
    const ids = ['first', 'second'].map(name => createHash('sha256').update(name).digest('hex'));
    const store = new Store(paths.database);
    try {
      for (const [index, name] of ['first', 'second'].entries()) {
        await store.ensureMessage(name, 100 + index, '', [{ id: ids[index]!, operation_id: name, name: 'same.png', media_type: 'image/png', path }]);
      }
    } finally { await store.close(); }
    const turn = (name: string, index: number) => ({ id: `turn-${name}`, status: 'completed', startedAt: 1700000000 + index,
      items: [{ type: 'userMessage', id: `user-${name}`, clientId: name, content: [{ type: 'localImage', path }] }] });
    await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: 10, turns: [turn('second', 0), turn('first', 1)] }));
    partner = await f.createPartner();
    // This fresh workspace has no previously published photo catalogue.
    const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => (await partner!.historyStore.mediaScanState(session, generation)).complete);
    await partner.historyIdle();
    const images = (await partner.sharedAlbum()).images;
    assert.equal(images.length, 2);
    assert.ok(images.every(image => image.path === path));
    assert.ok(images.every(image => !('attachmentId' in image) && !('turnId' in image)));
    const result = await partner.stickerBackend(async () => true, () => true).favoriteImage(
      { sessionId: partner.historySession(), imageId: ids[0]!, name: 'fixture', tags: [] }, async () => true);
    assert.equal(result.sticker.id, `chat_${conversationImageId('historical', `second:${ids[1]}`)}`);
  } finally { try { await partner?.close(); } finally { await f.close(); } }
});

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createMediaPublisher, mediaKey } from '../runtime/conversation-media.ts';
import { readIndexedMediaPage } from '../runtime/indexed-conversation-media.ts';
import { Store } from '../runtime/store.ts';

test('indexed file and voice pages enforce scope, cursor and live owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'indexed-media-'));
  const database = join(root, 'session.sqlite'), marker = join(root, 'thread.json'), legacy = join(root, 'conversation-media.json');
  const store = new Store(database), publisher = await createMediaPublisher(legacy);
  try {
    await writeFile(marker, JSON.stringify({ threadId: 'session' }));
    const path = join(root, 'file'); await writeFile(path, 'x');
    const id = 'a'.repeat(64), key = mediaKey();
    const writer = (store as unknown as { db: DatabaseSync }).db;
    writer.prepare('INSERT INTO input_files(id,operation_id,owner_id,session_id,position,name,media_type,size,path) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id, 'message', 'owner', 'session', 0, JSON.stringify('file.txt'), JSON.stringify('text/plain'), 1, path);
    const generation = publisher.generation;
    const entries = [
      { kind: 'file' as const, messageId: 'message', turnId: 'turn', createdAt: 10, attachmentId: id },
      ...Array.from({ length: 35 }, (_, i) => ({ kind: 'voice' as const, messageId: `voice-${i}`, turnId: 'turn', createdAt: 5, audioId: 'b'.repeat(64) })),
    ];
    await store.writeMediaIndex('fixture', entries, { kind: 'live', collectionId: 'fixture', sessionId: 'session', generation, cursorKey: key });
    const file = await readIndexedMediaPage(database, marker, 'session', 'file');
    assert.deepEqual(file.items, [{ messageId: 'message', createdAt: 10, file: { attachmentId: id, name: 'file.txt', size: 1, mediaType: 'text/plain', availability: 'available' } }]);
    const first = await readIndexedMediaPage(database, marker, undefined, 'voice');
    assert.equal(first.items.length, 30); assert.ok(first.nextCursor);
    const second = await readIndexedMediaPage(database, marker, undefined, 'voice', first.nextCursor!);
    assert.equal(second.items.length, 5);
    await assert.rejects(readIndexedMediaPage(database, marker, 'session', 'file', first.nextCursor!));
    await assert.rejects(readIndexedMediaPage(database, marker, 'other', 'file'));
    await publisher.revoke();
    await assert.rejects(readIndexedMediaPage(database, marker, 'session', 'voice'));
  } finally { await publisher.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

test('file availability probes are limited to the requested indexed page', async () => {
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const root = await mkdtemp(join(tmpdir(), 'indexed-media-page-'));
  const database = join(root, 'session.sqlite'), marker = join(root, 'thread.json'), path = join(root, 'file');
  const store = new Store(database), publisher = await createMediaPublisher(join(root, 'conversation-media.json'));
  const originalLstat = fs.lstat;
  try {
    await writeFile(marker, JSON.stringify({ threadId: 'session' })); await writeFile(path, 'x');
    const writer = (store as unknown as { db: DatabaseSync }).db;
    const insert = writer.prepare('INSERT INTO input_files(id,operation_id,owner_id,session_id,position,name,media_type,size,path) VALUES(?,?,?,?,?,?,?,?,?)');
    const entries = Array.from({ length: 70 }, (_, index) => {
      const messageId = `message-${index}`, attachmentId = index.toString(16).padStart(64, '0');
      insert.run(attachmentId, messageId, 'owner', 'session', 0, JSON.stringify('file.txt'), JSON.stringify('text/plain'), 1, path);
      return { kind: 'file' as const, messageId, turnId: `turn-${index}`, createdAt: index, attachmentId };
    });
    await store.writeMediaIndex('fixture', entries, { kind: 'live', collectionId: 'fixture', sessionId: 'session', generation: publisher.generation, cursorKey: mediaKey() });
    let probes = 0;
    fs.lstat = (async (...args: Parameters<typeof fs.lstat>) => { if (args[0] === path) probes++; return originalLstat(...args); }) as typeof fs.lstat;
    syncBuiltinESMExports();
    const first = await readIndexedMediaPage(database, marker, 'session', 'file');
    assert.equal(first.items.length, 30); assert.equal(probes, 30); assert.ok(first.nextCursor);
    const second = await readIndexedMediaPage(database, marker, 'session', 'file', first.nextCursor!);
    assert.equal(second.items.length, 30); assert.equal(probes, 60);
    const last = await readIndexedMediaPage(database, marker, 'session', 'file', second.nextCursor!);
    assert.equal(last.items.length, 10); assert.equal(probes, 70); assert.equal(last.nextCursor, null);
  } finally {
    fs.lstat = originalLstat; syncBuiltinESMExports();
    await publisher.close(); await store.close(); await rm(root, { recursive: true, force: true });
  }
});

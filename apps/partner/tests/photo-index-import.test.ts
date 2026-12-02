import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from '../runtime/store.ts';
import { importLegacyPhotos, readPhotoPage, removeImportedPhotoSnapshot } from '../runtime/photo-index.ts';
import { readMediaIndexPage, readMediaIndexPhoto, readMediaIndexView } from '../runtime/media-index.ts';

const entry = (i: number) => ({ id: i.toString(16).padStart(64, '0'), filename: `photo-}\\"-${i}.png`, path: `/test-owned/😀/${i}.png`, mediaType: 'image/png', created: i, origin: 'historical', available: false });

test('legacy photos publish a complete ordered SQLite snapshot and remain readable offline', async () => {
  const root = await mkdtemp(join(tmpdir(), 'photo-snapshot-'));
  const path = join(root, 'session.sqlite'), legacy = join(root, 'photos.json');
  const store = new Store(path);
  try {
    const items = Array.from({ length: 135 }, (_, i) => entry(i));
    items[65]!.filename = `${'x'.repeat(70_000)}😀\\"}.png`;
    await writeFile(legacy, JSON.stringify(items));
    const sizes: number[] = [], write = store.writeMediaIndex.bind(store);
    store.writeMediaIndex = async (...args) => { sizes.push(args[1].length); await write(...args); };
    const imported = await importLegacyPhotos(store, path, legacy);
    assert.ok(imported?.imported);
    const collection = imported.collectionId;
    assert.deepEqual(sizes, [64, 64, 7, 0]);
    assert.equal(await readFile(legacy, 'utf8'), JSON.stringify(items));
    await store.close();
    const first = await readPhotoPage(path, 5);
    assert.deepEqual(first.images.map(image => image.id), items.slice(-5).reverse().map(item => item.id));
    assert.ok(first.nextCursor);
    const second = await readPhotoPage(path, 5, first.nextCursor);
    assert.deepEqual(second.images.map(image => image.id), items.slice(-10, -5).reverse().map(item => item.id));
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(readMediaIndexView(db, 'photos')?.collectionId, collection);
      const page = readMediaIndexPage(db, collection, 'photo', 5);
      assert.deepEqual(page.map(item => item.kind === 'photo' && item.id), items.slice(-5).reverse().map(item => item.id));
      const image = readMediaIndexPhoto(db, collection, items[0]!.id);
      assert.deepEqual(image, { kind: 'photo', id: items[0]!.id, createdAt: 0, filename: items[0]!.filename, path: items[0]!.path, mediaType: 'image/png', origin: 'historical' });
    } finally { db.close(); }
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test('a legacy snapshot replaced while publication waits is not published', async () => {
  const root = await mkdtemp(join(tmpdir(), 'photo-snapshot-race-'));
  const path = join(root, 'session.sqlite'), legacy = join(root, 'photos.json');
  const store = new Store(path), db = new DatabaseSync(path, { readOnly: true });
  try {
    await writeFile(legacy, JSON.stringify([entry(1)]));
    const write = store.writeMediaIndex.bind(store);
    store.writeMediaIndex = async (...args) => {
      if (args[2]?.kind === 'photos') await writeFile(legacy, JSON.stringify([entry(2)]));
      await write(...args);
    };
    await assert.rejects(importLegacyPhotos(store, path, legacy), /snapshot changed/);
    assert.equal(readMediaIndexView(db, 'photos'), undefined);
    assert.equal(await readFile(legacy, 'utf8'), JSON.stringify([entry(2)]));
  } finally { db.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

test('a new legacy file is not removed after an older snapshot was imported', async () => {
  const root = await mkdtemp(join(tmpdir(), 'photo-snapshot-cleanup-'));
  const path = join(root, 'session.sqlite'), legacy = join(root, 'photos.json');
  const store = new Store(path);
  try {
    await writeFile(legacy, JSON.stringify([entry(1)]));
    const imported = await importLegacyPhotos(store, path, legacy);
    assert.ok(imported?.imported);
    await writeFile(legacy, JSON.stringify([entry(2)]));
    await removeImportedPhotoSnapshot(legacy, imported.snapshot);
    assert.equal(await readFile(legacy, 'utf8'), JSON.stringify([entry(2)]));
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test('a truncated or rejected photo import never publishes partial data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'photo-snapshot-failure-'));
  const path = join(root, 'session.sqlite'), legacy = join(root, 'photos.json');
  const store = new Store(path), db = new DatabaseSync(path, { readOnly: true });
  try {
    const valid = JSON.stringify(Array.from({ length: 70 }, (_, i) => entry(i)));
    await writeFile(legacy, valid.slice(0, -1));
    await assert.rejects(importLegacyPhotos(store, path, legacy), /Incomplete legacy photo snapshot/);
    assert.equal(readMediaIndexView(db, 'photos'), undefined);
    assert.equal(await readFile(legacy, 'utf8'), valid.slice(0, -1));
    await writeFile(legacy, valid);
    let calls = 0;
    await assert.rejects(importLegacyPhotos(store, path, legacy, () => { if (++calls === 3) throw new Error('revoked'); }), /revoked/);
    assert.equal(readMediaIndexView(db, 'photos'), undefined);
    const imported = await importLegacyPhotos(store, path, legacy);
    assert.equal(readMediaIndexView(db, 'photos')?.collectionId, imported?.collectionId);
  } finally { db.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

test('a missing snapshot stays unpublished and a published snapshot is not replaced', async () => {
  const root = await mkdtemp(join(tmpdir(), 'photo-snapshot-existing-'));
  const path = join(root, 'session.sqlite'), legacy = join(root, 'photos.json');
  const store = new Store(path);
  try {
    assert.equal(await importLegacyPhotos(store, path, legacy), undefined);
    await store.writeMediaIndex('published', [], { kind: 'photos', collectionId: 'published' });
    await writeFile(legacy, '{invalid');
    assert.deepEqual(await importLegacyPhotos(store, path, legacy), { collectionId: 'published', imported: false });
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

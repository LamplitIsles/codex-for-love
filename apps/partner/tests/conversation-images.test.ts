import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ConversationImage } from '../runtime/conversation-images.ts';
import { readPhotoPage } from '../runtime/photo-index.ts';
import { Store } from '../runtime/store.ts';
import type { MediaIndexEntry } from '../runtime/media-index.ts';

const image = (name: string, created: number, origin: ConversationImage['origin']): ConversationImage => {
  const id = createHash('sha256').update(name).digest('hex');
  return { id, filename: `${name}.png`, path: `/test-owned/${name}.png`, mediaType: 'image/png', created, origin, available: true };
};
const row = (value: ConversationImage): MediaIndexEntry => ({ kind: 'photo', id: value.id, filename: value.filename,
  path: value.path, mediaType: value.mediaType, createdAt: value.created, origin: value.origin });
async function fixture(images: ConversationImage[]) {
  const root = await mkdtemp(join(tmpdir(), 'photo-page-')), path = join(root, 'session.sqlite');
  const store = new Store(path);
  await store.writeMediaIndex('published', images.map(row), { kind: 'photos', collectionId: 'published' });
  return { path, store, async close() { try { await store.close(); } finally { await rm(root, { recursive: true, force: true }); } } };
}

test('conversation image pages have stable newest-first opaque cursors across every included origin', async () => {
  const images = [image('human', 10, 'human'), image('agent', 30, 'agent'), image('historical', 20, 'historical')];
  const f = await fixture(images);
  try {
    const first = await readPhotoPage(f.path, 2);
    assert.deepEqual(first.images.map(value => value.filename), ['agent.png', 'historical.png']);
    assert.ok(first.nextCursor); assert.match(first.nextCursor!, /^[A-Za-z0-9_-]{54}$/u); assert.doesNotMatch(first.nextCursor!, /agent|historical|30/);
    const next = await readPhotoPage(f.path, 2, first.nextCursor);
    assert.deepEqual(next.images.map(value => value.filename), ['human.png']);
    assert.equal(next.nextCursor, undefined);
    await assert.rejects(readPhotoPage(f.path, 2, 'a'.repeat(53)), /Invalid conversation image cursor/);
    await assert.rejects(readPhotoPage(f.path, 2, '!'.repeat(54)), /Invalid conversation image cursor/);
    const unsafeTimestamp = Buffer.alloc(40); unsafeTimestamp.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 1n);
    await assert.rejects(readPhotoPage(f.path, 2, unsafeTimestamp.toString('base64url')), /Invalid conversation image cursor/);
  } finally { await f.close(); }
});

test('conversation image page omission defaults to five items', async () => {
  const f = await fixture(Array.from({ length: 6 }, (_, index) => image(`image-${index}`, 60 - index, 'agent')));
  try { const page = await readPhotoPage(f.path); assert.equal(page.images.length, 5); assert.ok(page.nextCursor); }
  finally { await f.close(); }
});

test('same-time catalogue pages use binary ID order without duplicates after append', async () => {
  const images = Array.from({ length: 35 }, (_, i) => image(`equal-${i}`, 100, 'historical'));
  const expected = [...images].sort((a, b) => a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
  const f = await fixture(images);
  try {
    const first = await readPhotoPage(f.path, 30);
    await f.store.writeMediaIndex('published', [row(image('appended', 101, 'human'))]);
    const last = await readPhotoPage(f.path, 30, first.nextCursor);
    assert.deepEqual([...first.images, ...last.images].map(i => i.id), expected.map(i => i.id));
    assert.equal(last.nextCursor, undefined);
  } finally { await f.close(); }
});

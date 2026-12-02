import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store, type StagedImages } from '../runtime/store.ts';

function stagedImages(directory: string, operationId: string, ids: string[], padding = ''): StagedImages {
  const images = ids.map(id => ({ id, operation_id: operationId, name: id + '.png', media_type: 'image/png' as const, path: join(directory, id + '.png') }));
  return {
    images,
    refs: images.map(image => ({ attachmentId: image.id, name: image.name, mediaType: image.media_type, availability: 'available' })),
    variants: ids.map(id => ({ preview: id + padding, model: id + ' model', stickerTags: [id] })),
  };
}

test('staged attachment lookup recovers the correct position and scope after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfl-staged-attachment-'));
  const path = join(directory, 'store.sqlite'), session = 'thread';
  const payload = stagedImages(directory, 'operation', ['first', 'second']);
  let store = new Store(path);
  try {
    await assert.rejects(store.stageImages('operation', session, 'fingerprint', payload, () => { throw new Error('revoked'); }), /revoked/);
    assert.equal(await store.stagedImageRef('second', session), undefined);
    assert.equal(await store.stagedImages('operation', session), undefined);
    await store.stageImages('operation', session, 'fingerprint', payload);
    await store.stageImages('operation', session, 'fingerprint', payload);
    await store.close(); store = new Store(path);

    const expected = { image: payload.images[1], ref: payload.refs[1] };
    assert.deepEqual(await store.stagedImageRef('second', session), expected);
    assert.deepEqual(await store.stagedMedia('second', session), { ...expected, ...payload.variants[1] });
    assert.deepEqual(await store.stagedMedia('second', session, 'operation'), { ...expected, ...payload.variants[1] });
    assert.equal(await store.stagedImageRef('second', 'other-thread'), undefined);
    assert.equal(await store.stagedMedia('second', 'other-thread', 'operation'), undefined);
    assert.equal(await store.stagedMedia('second', session, 'other-operation'), undefined);
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('legacy staging uses an existing operation when known and resumes lazy attachment lookup across restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfl-staged-attachment-upgrade-'));
  const path = join(directory, 'store.sqlite'), session = 'thread';
  const padding = 'a'.repeat(100_000);
  const stage = (n: number) => stagedImages(directory, 'operation-' + n, ['image-' + n], padding);
  try {
    const legacy = new DatabaseSync(path);
    try {
      legacy.exec('CREATE TABLE staged_images(operation_id TEXT PRIMARY KEY,session_id TEXT NOT NULL,fingerprint TEXT NOT NULL,payload TEXT NOT NULL)');
      const insert = legacy.prepare('INSERT INTO staged_images(operation_id,session_id,fingerprint,payload) VALUES(?,?,?,?)');
      for (let i = 0; i < 20; i++) insert.run('operation-' + i, i === 18 ? 'other-thread' : session, 'fingerprint', JSON.stringify(stage(i)));
    } finally { legacy.close(); }

    let store = new Store(path);
    const reader = new DatabaseSync(path, { readOnly: true });
    const position = () => reader.prepare('SELECT after_rowid FROM staged_image_attachment_backfill WHERE id=1').get()?.after_rowid;
    try {
      const oldCommitted = stage(19);
      await store.ensureMessage('operation-19', 1, 'original', oldCommitted.images);
      assert.deepEqual(await store.stagedMedia('image-19', session), { image: oldCommitted.images[0], ref: oldCommitted.refs[0], ...oldCommitted.variants[0] });
      assert.equal(await store.stagedImageRef('image-19', 'other-thread'), undefined);
      const generated = { id: 'generated', operation_id: 'turn:generated', name: 'generated.png', media_type: 'image/png' as const, path: join(directory, 'generated.png') };
      await store.saveGeneratedImage(generated, 'generated-item');
      assert.equal(await store.stagedImageRef('generated', session), undefined);
      assert.equal(position(), 0);

      const early = stage(1);
      assert.deepEqual(await store.stagedImageRef('image-1', session), { image: early.images[0], ref: early.refs[0] });
      assert.equal(position(), 8);
      await store.close(); store = new Store(path);
      assert.equal(position(), 8);
      const late = stage(17);
      assert.deepEqual(await store.stagedMedia('image-17', session), { image: late.images[0], ref: late.refs[0], ...late.variants[0] });
      assert.equal(position(), 20);
      assert.equal(await store.stagedImageRef('image-18', session), undefined);
      assert.equal((await store.stagedImageRef('image-18', 'other-thread'))?.image.id, 'image-18');
      assert.equal(await store.stagedImageRef('missing', session), undefined);
      assert.equal(position(), 20);
    } finally { reader.close(); await store.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

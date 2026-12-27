import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { historyMediaCollection, mediaIndexIdentity, readMediaIndexPage, readMediaIndexPhoto, readMediaIndexPhotoAtPath, readMediaIndexView, type MediaIndexEntry } from '../runtime/media-index.ts';
import { Store } from '../runtime/store.ts';

test('opening a pre-title media index preserves existing voices without assigning titles', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfl-media-upgrade-'));
  const path = join(directory, 'session.sqlite');
  const voice = { kind: 'voice', messageId: 'old', turnId: 'turn', audioId: 'audio', createdAt: 1 } as const;
  try {
    const store = new Store(path);
    try { await store.writeMediaIndex('current', [voice], undefined, undefined, 'session'); }
    finally { await store.close(); }
    const legacy = new DatabaseSync(path);
    try { legacy.exec('ALTER TABLE chat_media_entries DROP COLUMN voice_title'); }
    finally { legacy.close(); }

    for (let i = 0; i < 2; i++) {
      const reopened = new Store(path);
      await reopened.close();
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        assert.equal(db.prepare('SELECT voice_title FROM chat_media_entries').get()?.voice_title, null);
        assert.deepEqual(readMediaIndexPage(db, 'current', 'voice', 1), [voice]);
      } finally { db.close(); }
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('photos switch as a complete snapshot and remain readable after the writer closes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfl-media-index-'));
  const path = join(directory, 'session.sqlite');
  const store = new Store(path);
  try {
    const previous = { kind: 'photo', id: 'a'.repeat(64), createdAt: 123, filename: 'historical.png',
      path: join(directory, 'historical.png'), mediaType: 'image/png', origin: 'historical' } satisfies MediaIndexEntry;
    const next = { ...previous, id: 'b'.repeat(64), createdAt: 456, attachmentId: 'attachment' };
    await store.writeMediaIndex('old', [previous], { kind: 'photos', collectionId: 'old' });
    await store.writeMediaIndex('new', [next]);
    await assert.rejects(store.writeMediaIndex('new', [{ ...next, id: 'rolled-back' }], { kind: 'photos', collectionId: 'other' }), /does not match/);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const published = readMediaIndexView(db, 'photos');
      assert.deepEqual(published, { kind: 'photos', collectionId: 'old' });
      assert.deepEqual(readMediaIndexPhoto(db, published!.collectionId, previous.id), previous);
      assert.equal(readMediaIndexPhoto(db, 'new', 'rolled-back'), undefined);
      await store.writeMediaIndex('new', [previous], { kind: 'photos', collectionId: 'new' });
    } finally { db.close(); }

    await store.close();
    const offline = new DatabaseSync(path, { readOnly: true });
    try {
      const published = readMediaIndexView(offline, 'photos');
      assert.deepEqual(published, { kind: 'photos', collectionId: 'new' });
      const first = readMediaIndexPage(offline, published!.collectionId, 'photo', 1);
      assert.deepEqual(first, [next]);
      assert.deepEqual(readMediaIndexPage(offline, published!.collectionId, 'photo', 1, { createdAt: next.createdAt, identity: next.id }), [previous]);
      assert.equal(readMediaIndexView(offline, 'live'), undefined);
    } finally { offline.close(); }
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('a media page preserves the existing cursor order for multiple files and arbitrary message IDs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfl-media-cursor-'));
  const path = join(directory, 'session.sqlite');
  const store = new Store(path);
  try {
    const entries = [
      { kind: 'file', attachmentId: 'a', messageId: '\uE000', turnId: 't', createdAt: 1 },
      { kind: 'file', attachmentId: 'b', messageId: '\uE000', turnId: 't', createdAt: 1 },
      { kind: 'file', attachmentId: 'b', messageId: '\u{10000}', turnId: 't', createdAt: 1 },
      { kind: 'voice', audioId: 'voice', messageId: 'v', turnId: 't', createdAt: 1 },
    ] satisfies MediaIndexEntry[];
    const published = { kind: 'live', collectionId: 'current-index', sessionId: 'current', generation: 'owner', cursorKey: 'key' } as const;
    await store.writeMediaIndex(published.collectionId, entries, published);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.deepEqual(readMediaIndexView(db, 'live'), published);
      const first = readMediaIndexPage(db, published.collectionId, 'file', 2);
      assert.deepEqual(first, [entries[1], entries[0]]);
      assert.deepEqual(readMediaIndexPage(db, published.collectionId, 'file', 2, { createdAt: 1, identity: mediaIndexIdentity(first[1]!) }), [entries[2]]);
      assert.deepEqual(readMediaIndexPage(db, published.collectionId, 'voice', 2), [entries[3]]);
      assert.deepEqual(readMediaIndexPage(db, 'another-index', 'file', 2), []);
    } finally { db.close(); }
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('turn replacement removes departed members and leaves other scopes and imported photos intact', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfl-media-replace-'));
  const path = join(directory, 'session.sqlite');
  const store = new Store(path);
  try {
    const voice = { kind: 'voice', messageId: 'original', turnId: 'turn', audioId: 'audio', createdAt: 1 } as const;
    const photo = { kind: 'photo', id: 'photo', createdAt: 1, filename: 'photo.png', path: join(directory, 'photo.png'),
      mediaType: 'image/png', origin: 'historical' } as const;
    const other = { ...voice, messageId: 'other', turnId: 'other-turn' };
    const next = { ...voice, messageId: 'next' };
    await store.writeMediaIndex('current', [voice, photo, other], undefined, undefined, 's');
    await store.writeMediaIndex('another', [voice]);
    await assert.rejects(store.replaceMediaIndexTurn('current', 'turn', ['voice'], [other], 's'), /outside its turn/);
    await assert.rejects(store.replaceMediaIndexTurn('current', 'turn', ['voice'], [photo], 's'), /outside its turn/);
    await assert.rejects(store.replaceMediaIndexTurn('current', 'turn', ['voice'], [next], 's', () => {
      throw new Error('owner closed');
    }), /owner closed/);

    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.deepEqual(readMediaIndexPage(db, 'current', 'voice', 5), [other, voice]);
      await store.replaceMediaIndexTurn('current', 'turn', ['voice'], [next], 's');
      assert.deepEqual(readMediaIndexPage(db, 'current', 'voice', 5), [other, next]);
      await store.replaceMediaIndexTurn('current', 'turn', ['voice', 'photo'], [], 's');
      assert.deepEqual(readMediaIndexPage(db, 'current', 'voice', 5), [other]);
      assert.deepEqual(readMediaIndexPage(db, 'another', 'voice', 5), [voice]);
      assert.deepEqual(readMediaIndexPhoto(db, 'current', photo.id), photo);
    } finally { db.close(); }
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('obsolete media is pruned in batches only after both public views move on', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfl-media-prune-'));
  const store = new Store(join(directory, 'session.sqlite'));
  const oldLive = { kind: 'live', collectionId: 'old', sessionId: 's', generation: 'owner', cursorKey: 'key' } as const;
  try {
    const entries = Array.from({ length: 129 }, (_, index) => ({
      kind: 'voice' as const, turnId: 'turn', messageId: String(index), audioId: 'audio', createdAt: index,
    }));
    await store.writeMediaIndex('old', entries, { kind: 'photos', collectionId: 'old' });
    await store.writeMediaIndex('old', [], oldLive);
    assert.equal(await store.pruneUnpublishedMediaIndex('old'), 0);
    await store.writeMediaIndex('new', [], { ...oldLive, collectionId: 'new' });
    assert.equal(await store.pruneUnpublishedMediaIndex('old'), 0);
    await store.writeMediaIndex('new', [], { kind: 'photos', collectionId: 'new' });
    assert.equal(await store.pruneUnpublishedMediaIndex('old'), 128);
    assert.equal(await store.pruneUnpublishedMediaIndex('old'), 1);
    assert.equal(await store.pruneUnpublishedMediaIndex('old'), 0);
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('an existing photo keeps its first-match order when a turn is replaced', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfl-media-alias-'));
  const path = join(directory, 'session.sqlite');
  const store = new Store(path);
  try {
    const first = { kind: 'photo', id: 'first-seen', turnId: 'later-turn', createdAt: 1, filename: 'photo.png',
      path: join(directory, 'photo.png'), mediaType: 'image/png', origin: 'human' } as const;
    const next = { ...first, id: 'later-seen', turnId: 'earlier-turn', createdAt: 2 };
    const linked = { ...first, attachmentId: 'known-attachment' };
    await store.writeMediaIndex('published', [first, next], undefined, undefined, 's');
    await store.writeMediaIndex('other', [{ ...next, id: 'other-collection' }]);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.deepEqual(readMediaIndexPhotoAtPath(db, 'published', first.path), first);
      await store.replaceMediaIndexTurn('published', first.turnId, ['photo'], [linked], 's');
      assert.deepEqual(readMediaIndexPhotoAtPath(db, 'published', first.path), linked);
      await store.replaceMediaIndexTurn('published', first.turnId, ['photo'], [], 's');
      assert.deepEqual(readMediaIndexPhotoAtPath(db, 'published', first.path), next);
    } finally { db.close(); }
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('multi-page media retirement resumes by scan pass and protects other sessions sharing a turn ID', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfl-media-scan-'));
  const path = join(directory, 'session.sqlite');
  let store = new Store(path);
  const s = 'current-session', collection = 'published-photos', turn = 'turn-1';
  const photo = (id: string) => ({ kind: 'photo' as const, id, turnId: turn, createdAt: 1, filename: id,
    path: join(directory, id), mediaType: 'image/png', origin: 'human' as const });
  const current = Array.from({ length: 9 }, (_, n) => photo('valid-' + n));
  const stale = Array.from({ length: 129 }, (_, n) => photo('gone-' + n));
  const commit = () => {};
  const revoke = () => { throw new Error('owner revoked'); };
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    await store.writeMediaIndex(collection, [...current, ...stale, photo('shared')], undefined, undefined, s);
    await store.writeMediaIndex(collection, [photo('other'), photo('shared')], undefined, undefined, 'previous-session');
    await store.writeMediaIndex(collection, [photo('unattributed')]);
    const historyId = await store.chatSyncGeneration(s);
    const start = await store.mediaScanState(s, historyId);
    const anchor = { turnId: turn, turnCursor: 'turn-anchor' };
    const view = { kind: 'live' as const, collectionId: historyMediaCollection(s, historyId),
      sessionId: s, generation: 'owner', cursorKey: 'cursor' };
    const scan = await store.beginMediaTurn(s, start, anchor, collection, commit);
    const first = await store.advanceMediaPage(s, scan, { phase: 'items', cursor: 'next-page', firstSourceId: 'source', sourceOffset: 1 }, current.slice(0, 8), commit);
    assert.ok(readMediaIndexPhoto(db, collection, current[8]!.id));
    await assert.rejects(store.pruneMediaTurn(s, first, commit), /more items/);
    const last = await store.advanceMediaPage(s, first, { phase: 'end' }, current.slice(8), commit);
    const tail = { lastItemId: 'last-native-item', lastPageHash: 'a'.repeat(64) };
    await assert.rejects(store.finishMediaTurn(s, last, null, tail, view, commit), /Unreconciled media/);
    await assert.rejects(store.pruneMediaTurn(s, last, revoke), /owner revoked/);
    assert.ok(readMediaIndexPhoto(db, collection, stale[0]!.id));
    assert.equal(await store.pruneMediaTurn(s, last, commit), 128);
    await store.close(); store = new Store(path);
    assert.deepEqual(await store.mediaScanState(s, historyId), last);
    await store.writeMediaIndex(collection, [photo('also-observed')], undefined, commit, s);
    assert.equal(await store.pruneMediaTurn(s, last, commit), 1);
    assert.equal(await store.pruneMediaTurn(s, last, commit), 0);
    await assert.rejects(store.finishMediaTurn(s, last, null, tail, view, revoke), /owner revoked/);
    const finished = await store.finishMediaTurn(s, last, null, tail, view, commit);
    assert.equal(finished.complete, true);
    await assert.rejects(store.pruneMediaTurn(s, last, commit), /position changed/);
    for (const id of ['shared', 'other', 'unattributed', 'also-observed', ...current.map(x => x.id)]) {
      assert.ok(readMediaIndexPhoto(db, collection, id), id);
    }
    assert.equal(readMediaIndexPage(db, collection, 'photo', 200).length, 13);
  } finally { db.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('one corrected live item changes only its owned voice and file identities', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfl-live-members-'));
  const path = join(directory, 'state.sqlite'), session = 's', turn = 'turn-1';
  const store = new Store(path);
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    const historyId = await store.chatSyncGeneration(session);
    const collection = historyMediaCollection(session, historyId);
    const voice = (id: string) => ({ kind: 'voice' as const, messageId: id, audioId: id, createdAt: 1, turnId: turn });
    const file = (id: string) => ({ kind: 'file' as const, messageId: 'source', attachmentId: id, createdAt: 1, turnId: turn });
    const initial = [voice('failed'), voice('sibling'), file('removed'), file('keep')];
    const commit = () => {};
    await store.updateLiveMediaMembers(session, historyId, turn, { remove: [], upsert: initial }, commit);
    await store.writeMediaIndex(collection, [voice('unknown')]);
    await store.writeMediaIndex(collection, [voice('foreign')], undefined, undefined, 'other-session');
    await store.writeMediaIndex(collection, [{ ...voice('other-turn'), turnId: 'other-turn' }], undefined, undefined, session);
    const protectedIds = ['unknown', 'foreign', 'other-turn'].map(voice);
    const change = {
      remove: [voice('failed'), file('removed'), ...protectedIds],
      upsert: [file('new'), ...protectedIds.map(v => ({ ...v, audioId: 'wrong' }))],
    };
    await assert.rejects(store.updateLiveMediaMembers(session, historyId, turn, change, () => { throw new Error('revoked'); }), /revoked/);
    const files = () => readMediaIndexPage(reader, collection, 'file', 10);
    assert.deepEqual(files(), [file('removed'), file('keep')]);
    await store.updateLiveMediaMembers(session, historyId, turn, change, commit);
    await store.updateLiveMediaMembers(session, historyId, turn, change, commit);
    assert.deepEqual(files(), [file('new'), file('keep')]);
    const voices = readMediaIndexPage(reader, collection, 'voice', 10);
    assert.deepEqual(voices, [voice('unknown'), voice('sibling'), { ...voice('other-turn'), turnId: 'other-turn' }, voice('foreign')]);
    await store.replaceChatSyncGeneration(session, historyId, commit);
    await assert.rejects(store.updateLiveMediaMembers(session, historyId, turn, { remove: [file('keep')], upsert: [] }, commit), /generation changed/);
    assert.deepEqual(files(), [file('new'), file('keep')]);
  } finally { reader.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('voice correction locates all owned outputs of one native item without exposing its locator in the album', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-voice-item-')), path = join(root, 'state.sqlite');
  const session = 's', turnId = 'active', itemId = 'native-voice';
  let store = new Store(path);
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    const historyId = await store.chatSyncGeneration(session);
    const collection = historyMediaCollection(session, historyId);
    const voice = (id: string) => ({ kind: 'voice' as const, messageId: id, audioId: id, turnId, itemId, createdAt: 1 });
    const voices = Array.from({ length: 10 }, (_, i) => voice('voice-' + i));
    await store.updateLiveMediaMembers(session, historyId, turnId, { remove: [], upsert: voices }, () => {});
    await store.writeMediaIndex(collection, [{ ...voice('other-item'), itemId: 'other' }, { ...voice('other-turn'), turnId: 'other' }], undefined, undefined, session);
    await store.writeMediaIndex(collection, [voice('foreign')], undefined, undefined, 'foreign-session');
    await store.writeMediaIndex(collection, [voice('unowned')]);
    await store.writeMediaIndex(collection, [voice('shared')], undefined, undefined, session);
    await store.writeMediaIndex(collection, [voice('shared')], undefined, undefined, 'foreign-session');
    // A later write of the same owned identity can update its time without losing its item locator.
    await store.writeMediaIndex(collection, [{ ...voices[0]!, itemId: undefined, createdAt: 2 }], undefined, undefined, session);
    await store.close(); store = new Store(path);
    const first = await store.voiceMembersForItem(session, historyId, turnId, itemId);
    assert.equal(first.length, 8);
    const second = await store.voiceMembersForItem(session, historyId, turnId, itemId, first.at(-1)!.entryId);
    assert.deepEqual([...first, ...second].map(r => r.messageId), voices.map(v => v.messageId));
    assert.equal(first[0]!.createdAt, 2);
    const publicRows = readMediaIndexPage(reader, collection, 'voice', 30);
    assert.equal(publicRows.length, 15);
    assert.ok(publicRows.every(row => !('itemId' in row)));
    await store.replaceChatSyncGeneration(session, historyId, () => {});
    await assert.rejects(store.voiceMembersForItem(session, historyId, turnId, itemId), /generation changed/);
  } finally { reader.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
});

test('verified generated image references survive reassociation and remain scoped across sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-generated-scope-')), path = join(root, 'state.sqlite');
  let store = new Store(path);
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const version = hash('same original bytes'), operation = 'turn:shared', itemId = 'same-item';
  const sticker = (id: string) => ({ id, version });
  const image = (id: string) => ({ operation_id: operation, id: hash(JSON.stringify([operation, itemId, id, version])),
    name: 'shared.png', path: join(root, 'same.png'), media_type: 'image/png' as const });
  const a = image('sticker-a'), b = image('sticker-b');
  try {
    await store.saveGeneratedImage(a, itemId); // Physical metadata as on an upgraded store.
    assert.equal(await store.scopedGeneratedImage('first', a.id), undefined);
    assert.equal(await store.scopedGeneratedImageForItem('first', operation, itemId), undefined);
    assert.equal(await store.inputImageById(a.id), undefined);
    await store.saveGeneratedImage(a, itemId, { sessionId: 'first', sticker: sticker('sticker-a') });
    await assert.rejects(store.saveGeneratedImage(b, itemId, { sessionId: 'second', sticker: sticker('sticker-b') },
      () => { throw new Error('session changed'); }), /session changed/);
    assert.equal(await store.imageMetadata(b.id), undefined);
    assert.equal(await store.scopedGeneratedImageForItem('second', operation, itemId), undefined);
    assert.equal((await store.generatedImageForItem(operation, itemId))?.id, a.id);
    await store.saveGeneratedImage(b, itemId, { sessionId: 'second', sticker: sticker('sticker-b') });
    await store.close(); store = new Store(path);
    assert.equal((await store.generatedImageForItem(operation, itemId))?.id, b.id);
    assert.deepEqual(await store.scopedGeneratedImage('first', a.id), { image: a, sticker: sticker('sticker-a') });
    assert.deepEqual(await store.scopedGeneratedImageForItem('first', operation, itemId), { image: a, sticker: sticker('sticker-a') });
    assert.equal(await store.scopedGeneratedImage('second', a.id), undefined);
    assert.deepEqual(await store.scopedGeneratedImage('second', b.id), { image: b, sticker: sticker('sticker-b') });
    assert.equal(await store.scopedGeneratedImage('first', b.id), undefined);
    await store.saveGeneratedImage(a, itemId, { sessionId: 'second', sticker: sticker('sticker-a') });
    for (const s of ['first', 'second']) assert.deepEqual((await store.scopedGeneratedImage(s, a.id))?.sticker, sticker('sticker-a'));
    await assert.rejects(store.saveGeneratedImage(a, itemId, { sessionId: 'first', sticker: null }), /different content/);
    const ordinary = { ...a, id: version };
    await store.saveGeneratedImage(ordinary, 'normal', { sessionId: 'first', sticker: null });
    await store.saveGeneratedImage({ ...ordinary, operation_id: 'turn:later' }, 'normal-2', { sessionId: 'first', sticker: null });
    assert.deepEqual(await store.scopedGeneratedImage('first', version), { image: ordinary, sticker: null });
    assert.equal(await store.scopedGeneratedImage('second', version), undefined);
    const sibling = { ...ordinary, id: hash('other generated PNG') };
    await store.saveGeneratedImage(sibling, 'sibling', { sessionId: 'first', sticker: null });
    await store.saveGeneratedImage(sibling, 'normal', { sessionId: 'second', sticker: null });
    await store.saveGeneratedImage(ordinary, 'reused', { sessionId: 'first', sticker: null });
    await store.close(); store = new Store(path);
    // The global item lookup now returns the second session's PNG, which also
    // belongs to a different item in the first session.
    assert.equal((await store.generatedImageForItem(operation, 'normal'))?.id, sibling.id);
    assert.deepEqual(await store.scopedGeneratedImage('first', sibling.id), { image: sibling, sticker: null });
    assert.deepEqual(await store.scopedGeneratedImageForItem('first', operation, 'normal'), { image: ordinary, sticker: null });
    assert.deepEqual(await store.scopedGeneratedImageForItem('first', operation, 'reused'), { image: ordinary, sticker: null });
    assert.deepEqual(await store.scopedGeneratedImageForItem('second', operation, 'normal'), { image: sibling, sticker: null });
    assert.equal(await store.scopedGeneratedImageForItem('second', operation, 'sibling'), undefined);
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

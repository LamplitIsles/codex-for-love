import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, eventually } from './fixture.ts';
import { Store } from '../runtime/store.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';
import { nativeSyncReader } from './native-sync-reader-fixture.ts';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=';
const photo = { type: 'image' as const, mediaType: 'image/png' as const, name: 'sample.png', data: png };

test('catalogue reconciliation keeps an existing input image at its recorded message time when a turn omits its start time', async () => {
  const f = await fixture();
  try {
    let partner = await f.createPartner();
    const id = randomUUID();
    await partner.submit(id, '', [photo]);
    await eventually(async () => (await partner.snapshot()).results?.some((result) => result.sourceIds.includes(id) && result.status === 'completed') === true);
    const before = await partner.snapshot();
    const message = before.messages.find((value) => value.id === id);
    assert.ok(message);
    await partner.close();

    const statePath = f.appServer.env.FAKE_SERVER_STATE!;
    const state = JSON.parse(await readFile(statePath, 'utf8')) as { turns: Array<{ items: Array<{ clientId?: string }>; startedAt: number | null }> };
    const turn = state.turns.find((value) => value.items.some((item) => item.clientId === id));
    assert.ok(turn);
    turn.startedAt = null;
    await writeFile(statePath, JSON.stringify(state));

    const fallbackNow = 2_000_000_000_000;
    partner = await f.createPartner({ now: () => fallbackNow });
    await partner.historyIdle();
    const page = await partner.conversationImages({ limit: 5 });
    assert.equal(page.images.length, 1);
    assert.equal(page.images[0]?.created, message.created);
  } finally { await f.close(); }
});

test('historical media with no recoverable turn time uses the ordered September fallback across restart', async () => {
  const f = await fixture();
  try {
    const historical = join(f.workspace, '.lamplit', 'historical-media', 'imported.png');
    await mkdir(join(f.workspace, '.lamplit', 'historical-media'), { recursive: true });
    await writeFile(historical, Buffer.from(png, 'base64'));
    await writeFile(join(f.workspace, '.lamplit', 'thread.json'), JSON.stringify({ threadId: 'thread-fake', model: 'gpt-6.1-sol' }));
    await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({
      threadId: 'thread-fake',
      turns: [{
        id: 'turn-historical', status: 'completed', startedAt: null, completedAt: 1_900_000_000,
        items: [{ type: 'userMessage', id: 'historical-user', clientId: 'historical-source', content: [{ type: 'localImage', path: historical }] }],
      }],
    }));

    let partner = await f.createPartner({ now: () => 2_000_000_000_000 });
    await partner.historyIdle();
    const expected = new Date(2026, 8, 1).getTime();
    let page = await partner.conversationImages({ limit: 5 });
    assert.deepEqual(page.images.map(({ origin, created }) => ({ origin, created })), [{ origin: 'historical', created: expected }]);
    await partner.close();

    partner = await f.createPartner({ now: () => 2_100_000_000_000 });
    page = await partner.conversationImages({ limit: 5 });
    assert.deepEqual(page.images.map(({ origin, created }) => ({ origin, created })), [{ origin: 'historical', created: expected }]);
  } finally { await f.close(); }
});

test('a native-only historical image remains in the album when its existing source has no attachment row', async () => {
  const f = await fixture();
  const paths = partnerPaths(f.workspace), historical = join(paths.managedRoot, 'historical-media', 'existing.png');
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  try {
    await mkdir(join(paths.managedRoot, 'historical-media'), { recursive: true });
    await writeFile(historical, Buffer.from(png, 'base64'));
    const store = new Store(paths.database);
    try { await store.ensureMessage('earlier-source', 122); await store.ensureMessage('existing-source', 123); } finally { await store.close(); }
    await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: 10, turns: [{
      id: 'existing-turn', status: 'completed', startedAt: null, items: [
        { type: 'userMessage', id: 'earlier-user', clientId: 'earlier-source', content: [{ type: 'text', text: 'synthetic' }] },
        { type: 'userMessage', id: 'existing-user', clientId: 'existing-source', content: [{ type: 'localImage', path: historical }] },
      ],
    }] }));
    partner = await f.createPartner();
    await partner.historyIdle();
    const first = await partner.sharedAlbum();
    assert.equal(first.images.length, 1);
    const image = first.images[0]!;
    const attachmentId = createHash('sha256').update(`existing-source:1:${historical}`).digest('hex');
    const catalogueId = createHash('sha256').update(`historical:existing-source:${attachmentId}`).digest('hex');
    assert.equal(image.catalogueId, catalogueId);
    assert.equal(image.id, catalogueId);
    assert.equal(image.origin, 'historical');
    assert.equal(image.path, historical);
    assert.equal(image.created, new Date(2026, 8, 1).getTime() + 1000);
    assert.deepEqual(await partner.historyStore.inputImageMetadata(['existing-source']), []);
    const source = await partner.historyStore.inputSegment('existing-source');
    assert.equal(source?.item_id, 'existing-user');
    assert.equal(source?.segment_index, 0, 'per-item segment index does not identify the source position within the turn');
    await partner.close(); partner = await f.createPartner();
    const restored = (await partner.sharedAlbum()).images[0];
    assert.equal(restored?.catalogueId, image.catalogueId);
    assert.equal(restored?.created, image.created);
    assert.equal(restored?.path, image.path);
    assert.deepEqual(await partner.historyStore.inputImageMetadata(['existing-source']), []);
  } finally { try { await partner?.close(); } finally { await f.close(); } }
});

test('native-only historical image identity is stable across native item pages', async () => {
  const f = await fixture();
  const paths = partnerPaths(f.workspace), historical = join(paths.managedRoot, 'historical-media', 'later.png');
  try {
    await mkdir(join(paths.managedRoot, 'historical-media'), { recursive: true });
    await writeFile(historical, Buffer.from(png, 'base64'));
    const store = new Store(paths.database);
    try { for (let i = 0; i < 9; i++) await store.ensureMessage(`source-${i}`, 100 + i); }
    finally { await store.close(); }
    const items = Array.from({ length: 9 }, (_, i) => ({ type: 'userMessage', id: `user-${i}`, clientId: `source-${i}`,
      content: i === 8 ? [{ type: 'localImage', path: historical }] : [{ type: 'text', text: 'synthetic' }] }));
    await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: 10,
      turns: [{ id: 'multi-page-turn', status: 'completed', startedAt: null, items }] }));
    const partner = await f.createPartner(); await partner.historyIdle();
    const image = (await partner.sharedAlbum()).images[0];
    const attachmentId = createHash('sha256').update(`source-8:8:${historical}`).digest('hex');
    const catalogueId = createHash('sha256').update(`historical:source-8:${attachmentId}`).digest('hex');
    assert.equal(image?.catalogueId, catalogueId);
  } finally { await f.close(); }
});

test('legacy same-path photo identities survive a media checkpoint and restart', async () => {
  const f = await fixture(); const paths = partnerPaths(f.workspace), historical = join(paths.managedRoot, 'historical-media', 'shared.png');
  const original = Store.prototype.advanceMediaPage;
  let interrupted = false, partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  try {
    await mkdir(join(paths.managedRoot, 'historical-media'), { recursive: true });
    await writeFile(historical, Buffer.from(png, 'base64'));
    const store = new Store(paths.database);
    try { for (let i = 0; i < 17; i++) await store.ensureMessage(`legacy-${i}`, 100 + i); } finally { await store.close(); }
    const items = Array.from({ length: 17 }, (_, i) => ({ type: 'userMessage', id: `legacy-user-${i}`, clientId: `legacy-${i}`,
      content: i === 8 || i === 16 ? [{ type: 'localImage', path: historical }] : [{ type: 'text', text: 'synthetic' }] }));
    await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: 10,
      turns: [{ id: 'legacy-turn', status: 'completed', startedAt: null, items }] }));
    Store.prototype.advanceMediaPage = async function (...args) {
      const state = await original.apply(this, args);
      if (!interrupted && state.current?.page.phase === 'items' && state.current.page.sourceOffset === 16) {
        interrupted = true; throw new Error('synthetic interruption after committed page');
      }
      return state;
    };
    partner = await f.createPartner(); await partner.historyIdle();
    assert.equal(interrupted, true);
    const generation = await partner.historyStore.chatSyncGeneration(partner.historySession());
    const saved = await partner.historyStore.mediaScanState(partner.historySession(), generation);
    assert.equal(saved.current?.page.phase, 'items');
    if (saved.current?.page.phase === 'items') assert.equal(saved.current.page.sourceOffset, 16);
    await partner.close(); partner = undefined; Store.prototype.advanceMediaPage = original;
    partner = await f.createPartner(); await partner.historyIdle();
    const album = (await partner.sharedAlbum()).images;
    const expected = [8, 16].map(i => {
      const attachment = createHash('sha256').update(`legacy-${i}:${i}:${historical}`).digest('hex');
      return createHash('sha256').update(`historical:legacy-${i}:${attachment}`).digest('hex');
    });
    assert.deepEqual(new Set(album.map(image => image.catalogueId)), new Set(expected));
    assert.equal(album.length, 2);
    assert.ok(album.every(image => image.path === historical));
  } finally { Store.prototype.advanceMediaPage = original; await partner?.close(); await f.close(); }
});

test('new native-only images keep one item-local identity across descending sync and media restart', async () => {
  const f = await fixture(); const paths = partnerPaths(f.workspace), historical = join(paths.managedRoot, 'historical-media', 'new.png');
  const original = Store.prototype.advanceMediaPage;
  let release!: () => void, entered!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined, reader: Awaited<ReturnType<typeof nativeSyncReader>> | undefined;
  try {
    await mkdir(join(paths.managedRoot, 'historical-media'), { recursive: true });
    await writeFile(historical, Buffer.from(png, 'base64'));
    const items = Array.from({ length: 17 }, (_, i) => ({ type: 'userMessage', id: `new-user-${i}`, clientId: `new-${i}`,
      content: i === 8 || i === 16 ? [{ type: 'localImage', path: historical }] : [{ type: 'text', text: 'synthetic' }] }));
    await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: 10,
      turns: [{ id: 'new-turn', status: 'completed', startedAt: null, items }] }));
    Store.prototype.advanceMediaPage = async function (...args) {
      if (!held && args[1].current?.turnId === 'new-turn') { held = true; entered(); await gate; }
      return original.apply(this, args);
    };
    partner = await f.createPartner(); await waiting;
    reader = await nativeSyncReader(partner);
    await eventually(async () => ['new-8', 'new-16'].every(id => reader!.rows().some(row => row.messageId === id)));
    const expected = [8, 16].map(i => createHash('sha256').update(`new-${i}:0:${historical}`).digest('hex'));
    for (const [position, id] of ['new-8', 'new-16'].entries()) {
      const row: { renderJson: string } = reader.rows().find(value => value.messageId === id)!;
      assert.equal(JSON.parse(row.renderJson).images[0].attachmentId, expected[position]);
    }
    release(); Store.prototype.advanceMediaPage = original; await partner.historyIdle();
    let album = (await partner.sharedAlbum()).images;
    assert.equal(album.length, 2);
    assert.deepEqual(new Set(album.map(image => image.catalogueId)), new Set(expected.map((id, index) =>
      createHash('sha256').update(`historical:new-${[8, 16][index]}:${id}`).digest('hex'))));
    await reader.close(); reader = undefined; await partner.close(); partner = undefined;
    partner = await f.createPartner(); await partner.historyIdle(); reader = await nativeSyncReader(partner);
    await eventually(async () => ['new-8', 'new-16'].every(id => reader!.rows().some(row => row.messageId === id)));
    album = (await partner.sharedAlbum()).images;
    assert.equal(album.length, 2);
    for (const [position, id] of ['new-8', 'new-16'].entries()) assert.equal(JSON.parse(reader.rows().find(row => row.messageId === id)!.renderJson).images[0].attachmentId, expected[position]);
  } finally { release(); Store.prototype.advanceMediaPage = original; await reader?.close(); await partner?.close(); await f.close(); }
});

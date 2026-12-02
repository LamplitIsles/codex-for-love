import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store, type KeetEvent } from '../runtime/store.ts';

function dm(eventId: string): KeetEvent {
  return { eventId, sequence: 1, destination: { groupName: 'fixture', kind: 'dm' }, senderLabel: 'sender',
    text: 'hello', originalText: 'hello', messageId: { deviceId: 'device', seq: 1 }, timestamp: 1, localTime: '00:00',
    trigger: 'dm', input: { id: 'keet:webhook:' + eventId, text: 'hello' } };
}

test('a Keet input has one durable native claim and an observed segment retires that claim atomically', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-keet-claim-'));
  const path = join(root, 'state.sqlite'), event = dm('one'), id = event.input!.id;
  const segment = { turn_id: 'turn', item_id: 'user', segment_index: 0, text_offset: 0, text_length: 5 };
  let store = new Store(path);
  try {
    assert.equal(await store.recordKeetEvent(event), true);
    await store.close(); store = new Store(path);
    assert.equal((await store.keetDispatch(id))?.state, 'queued');
    await assert.rejects(store.beginKeetAdmission(id, 'session', () => { throw new Error('revoked'); }), /revoked/);
    assert.deepEqual(await Promise.all([store.beginKeetAdmission(id, 'session'), store.beginKeetAdmission(id, 'session')]), [true, false]);
    await store.close(); store = new Store(path);
    assert.equal(await store.recordKeetEvent(event), false);
    assert.equal((await store.keetDispatch(id))?.sessionId, 'session');
    assert.equal(await store.beginKeetAdmission(id, 'session'), false);
    assert.equal(await store.releaseRejectedKeetAdmission(id, 'other'), false);
    assert.equal(await store.releaseRejectedKeetAdmission(id, 'session'), true);
    assert.equal(await store.beginKeetAdmission(id, 'other'), false);
    assert.equal(await store.beginKeetAdmission(id, 'session'), true);
    await assert.rejects(store.markObserved(id, segment, 'other'), { code: 'MESSAGE_IDENTITY_CONFLICT' });
    await assert.rejects(store.markObserved(id, undefined, 'session'), { code: 'MESSAGE_IDENTITY_CONFLICT' });
    assert.equal(await store.inputSegment(id), undefined);
    assert.equal((await store.keetDispatch(id))?.state, 'unknown');
    await store.markObserved(id, segment, 'session');
    assert.equal((await store.inputSegment(id))?.item_id, 'user');
    assert.equal(await store.keetDispatch(id), undefined);
    assert.equal(await store.releaseRejectedKeetAdmission(id, 'session'), false);
    assert.equal(await store.beginKeetAdmission(id, 'session'), false);
    assert.ok(await store.keetContext(id));
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test('a pending Keet input from before dispatch tracking is preserved without a queued claim', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-keet-upgrade-')), path = join(root, 'state.sqlite');
  const old = dm('old'), id = old.input!.id;
  let store = new Store(path);
  try {
    await store.recordKeetEvent(old);
    await store.close();
    const db = new DatabaseSync(path);
    try { db.exec('ALTER TABLE keet_sources DROP COLUMN dispatch_state; ALTER TABLE keet_sources DROP COLUMN dispatch_session'); }
    finally { db.close(); }
    store = new Store(path);
    assert.equal((await store.keetDispatch(id))?.state, null);
    assert.equal(await store.beginKeetAdmission(id, 'session'), false);
    assert.equal(await store.releaseRejectedKeetAdmission(id, 'session'), false);
    assert.equal(await store.recordKeetEvent(old), false);
    assert.equal((await store.pendingMessages()).find(row => row.id === id)?.input, 'hello');
    assert.ok(await store.keetContext(id));
    const next = dm('new');
    await store.recordKeetEvent(next);
    assert.equal(await store.beginKeetAdmission(next.input!.id, 'session'), true);
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

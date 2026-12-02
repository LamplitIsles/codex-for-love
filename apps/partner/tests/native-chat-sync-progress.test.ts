import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Store } from '../runtime/store.ts';

test('cold source discovery survives restart without a published page or a history index', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cfl-native-sync-'));
  const path = join(dir, 'session.sqlite');
  let store = new Store(path);
  try {
    const scope = await store.chatSyncGeneration('s');
    const initial = await store.nativeChatSyncProgress('s', scope);
    assert.deepEqual(initial, { older: null, newer: null, search: null, upstream: null });
    const search = { phase: 'discover', turnId: 'turn', turnCursor: 'inclusive', itemCursor: 'page-2' } as const;
    const discovering = await store.advanceNativeChatSync('s', scope, initial, { search });
    await store.close(); store = new Store(path);
    assert.equal(await store.chatSyncGeneration('s'), scope);
    assert.deepEqual(await store.nativeChatSyncProgress('s', scope), discovering);
    const empty = await store.advanceNativeChatSync('s', scope, discovering, { upstream: 'empty' });
    const anchor = { position: 0, digest: 'a'.repeat(64) };
    const ready = { phase: 'ready', turnId: 'turn', turnCursor: 'inclusive', firstSourceId: 'input' } as const;
    const updates = await Promise.allSettled([
      store.advanceNativeChatSync('s', scope, empty, { upstream: anchor }),
      store.advanceNativeChatSync('s', scope, empty, { search: ready }),
    ]);
    assert.equal(updates[0].status, 'fulfilled');
    assert.equal(updates[1].status, 'rejected');
    const live = await store.nativeChatSyncProgress('s', scope);
    assert.deepEqual(live, { ...empty, upstream: anchor });
    const resolved = await store.advanceNativeChatSync('s', scope, live, { search: ready });
    assert.deepEqual(resolved, { ...live, search: ready });
    const older = { turnCursor: 'older-turn', itemCursor: 'older-page', done: false, afterMessageId: 'recent' };
    const newer = { turnCursor: 'tail', turnId: 'new-turn', itemId: 'item', lastMessageId: 'new' };
    await assert.rejects(store.advanceNativeChatSync('s', scope, resolved, { older }), /Missing S2/);
    const saved = await store.advanceNativeChatSync('s', scope, resolved, { older, upstream: anchor, search: null });
    const proof = { position: 4, digest: 'b'.repeat(64) };
    const forward = await store.advanceNativeChatSync('s', scope, saved, { newer, upstream: proof });
    await assert.rejects(store.advanceNativeChatSync('s', scope, saved, { older, upstream: anchor }), /checkpoint changed/);
    await assert.rejects(store.advanceNativeChatSync('s', scope, forward, { upstream: anchor }), /S2 boundary/);
    await assert.rejects(store.advanceNativeChatSync('s', scope, forward, { upstream: { ...proof, digest: anchor.digest } }), /S2 boundary/);
    assert.deepEqual(forward.older, older);
    await store.close();
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.deepEqual(db.prepare(`SELECT name FROM sqlite_schema WHERE type='table' AND name IN
        ('chat_history_entries','chat_context_items','chat_history_scan','chat_history_pending_items')`).all(), []);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chat_sync_checkpoints').get()!.n, 1);
    } finally { db.close(); }
    store = new Store(path);
    assert.deepEqual(await store.nativeChatSyncProgress('s', scope), forward);
    const next = await store.replaceChatSyncGeneration('s', scope, () => {});
    await assert.rejects(store.advanceNativeChatSync('s', scope, forward, { upstream: proof }), /generation changed/);
    assert.deepEqual(await store.nativeChatSyncProgress('s', next), initial);
  } finally { await store.close(); await rm(dir, { recursive: true, force: true }); }
});

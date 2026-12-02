import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from '../runtime/store.ts';

test('one session writer allows another process to read only committed rows', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfl-store-owner-'));
  const path = join(directory, 'session.sqlite');
  const store = new Store(path);
  try {
    const reader = `
      import assert from 'node:assert/strict';
      import { DatabaseSync } from 'node:sqlite';
      import { Store } from ${JSON.stringify(new URL('../runtime/store.ts', import.meta.url).href)};
      const path = process.argv[1];
      assert.throws(() => new Store(path), /Another session store writer is active/);
      const db = new DatabaseSync(path, { readOnly: true, timeout: 100 });
      try { console.log(JSON.stringify(db.prepare('SELECT id FROM message_meta ORDER BY sequence').all().map(row => row.id))); }
      finally { db.close(); }
    `;
    const read = () => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', reader, path], { encoding: 'utf8', timeout: 5000 }));
    await store.ensureMessage('committed', 1, 'synthetic');
    await store.admit('next', 'synthetic', [], undefined, undefined, () => {
      assert.deepEqual(read(), ['committed']);
    });
    assert.deepEqual(read(), ['committed', 'next']);
    await store.close();
    const reopened = new Store(path);
    try { assert.deepEqual((await reopened.allMessages()).map(row => row.id), ['committed', 'next']); }
    finally { await reopened.close(); }
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('native sync reuses a pre-upgrade session generation and leaves the retired index untouched', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfl-history-index-upgrade-'));
  const path = join(directory, 'session.sqlite');
  const prefix = Buffer.alloc(32, 1);
  try {
    const original = new DatabaseSync(path);
    try {
      original.exec(`
        CREATE TABLE chat_history_generations (
          session_id TEXT NOT NULL PRIMARY KEY CHECK(length(session_id) > 0),
          history_id TEXT NOT NULL CHECK(length(history_id) > 0)
        );
        CREATE TABLE chat_history_entries (
          session_id TEXT NOT NULL REFERENCES chat_history_generations(session_id) ON DELETE CASCADE,
          ordinal INTEGER NOT NULL CHECK(typeof(ordinal) = 'integer' AND ordinal BETWEEN 1 AND 9007199254740991),
          message_id TEXT NOT NULL CHECK(length(message_id) > 0),
          turn_id TEXT,
          prefix_hash BLOB NOT NULL CHECK(typeof(prefix_hash) = 'blob' AND length(prefix_hash) = 32),
          PRIMARY KEY(session_id,ordinal),
          UNIQUE(session_id,message_id)
        );
        CREATE INDEX chat_history_entries_turn ON chat_history_entries(session_id,turn_id,ordinal) WHERE turn_id IS NOT NULL;
        INSERT INTO chat_history_generations(session_id,history_id) VALUES ('session','history'), ('other-session','other-history');
      `);
      const insert = original.prepare('INSERT INTO chat_history_entries(session_id,ordinal,message_id,turn_id,prefix_hash) VALUES(?,?,?,?,?)');
      insert.run('session', 1, 'original-input', 'turn', prefix);
      insert.run('other-session', 1, 'other-input', 'turn', prefix);
    } finally { original.close(); }

    const store = new Store(path);
    let next: string;
    try {
      assert.equal(await store.chatSyncGeneration('session'), 'history');
      assert.equal(await store.chatSyncGeneration('other-session'), 'other-history');
      const progress = await store.nativeChatSyncProgress('session', 'history');
      assert.deepEqual(progress, { older: null, newer: null, search: null, upstream: null });
      await store.advanceNativeChatSync('session', 'history', progress, { upstream: 'empty' });
      next = await store.replaceChatSyncGeneration('session', 'history', () => {});
      assert.notEqual(next, 'history');
    } finally { await store.close(); }

    const reopened = new Store(path);
    try {
      assert.equal(await reopened.chatSyncGeneration('session'), next);
      assert.equal(await reopened.chatSyncGeneration('other-session'), 'other-history');
      assert.equal((await reopened.nativeChatSyncProgress('session', next)).upstream, null);
    } finally { await reopened.close(); }

    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const rows = db.prepare('SELECT * FROM chat_history_entries ORDER BY session_id').all().map(row => ({ ...row }));
      assert.deepEqual(rows, [
        { session_id: 'other-session', ordinal: 1, message_id: 'other-input', turn_id: 'turn', prefix_hash: new Uint8Array(prefix) },
        { session_id: 'session', ordinal: 1, message_id: 'original-input', turn_id: 'turn', prefix_hash: new Uint8Array(prefix) },
      ]);
    } finally { db.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

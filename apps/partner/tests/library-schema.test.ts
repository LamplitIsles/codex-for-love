import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { initializeLibrarySchema } from '../runtime/library-schema.ts';

test('library schema retains root identities, actor grants and session receipts across initialization', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  initializeLibrarySchema(db);
  db.exec("INSERT INTO library_roots VALUES ('w', 'r', 'policy', 'root', 0)");
  const grant = db.prepare('INSERT INTO library_grants VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  grant.run('w', 'a', 'g', 'r', '纸城/来稿', 'dir', '来稿', 1);
  assert.throws(() => grant.run('elsewhere', 'a', 'g', 'r', 'x', 'dir', 'x', 1), /FOREIGN KEY/);
  assert.throws(() => grant.run('w', 'a', 'g2', 'r', '纸城/改名', 'dir', '来稿', 1), /UNIQUE/);
  const record = db.prepare('INSERT INTO library_operations VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const put = (actor: string, session: string) => record.run('w', actor, session, 'op', 'hash', 201, '{}', 123);
  put('a', 's');
  put('b', 's');
  put('a', 'other');
  db.exec('UPDATE library_roots SET retired = 1');
  initializeLibrarySchema(db);
  assert.equal(db.prepare('SELECT retired FROM library_roots').get()!.retired, 1);
  assert.equal(db.prepare('SELECT display_name FROM library_grants').get()!.display_name, '来稿');
  assert.throws(() => put('a', 's'), /UNIQUE/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM library_operations').get()!.n, 3);
});

test('a retired delegation ID cannot bind to a second workspace in the same state', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  initializeLibrarySchema(db);
  const bind = db.prepare(`INSERT INTO library_roots(workspace_id, root_id, policy_key, directory_key)
    VALUES (?, ?, 'policy', 'dir') ON CONFLICT DO NOTHING`);
  assert.equal(bind.run('a', 'original').changes, 1);
  db.exec('UPDATE library_roots SET retired = 1');
  initializeLibrarySchema(db);
  assert.equal(bind.run('b', 'original').changes, 0);
  assert.equal(bind.run('b', 'fresh').changes, 1);
  assert.equal(db.prepare("SELECT retired FROM library_roots WHERE workspace_id='a'").get()!.retired, 1);
});

test('library initialization refuses unrelated and future databases without changing them', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE unrelated(value TEXT)');
  assert.throws(() => initializeLibrarySchema(db), /Unrecognized/);
  db.exec('PRAGMA user_version = 1');
  assert.throws(() => initializeLibrarySchema(db), /Unrecognized/);
  db.exec('PRAGMA user_version = 2');
  assert.throws(() => initializeLibrarySchema(db), /Unsupported/);
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 2);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r => r.name), ['unrelated']);
});

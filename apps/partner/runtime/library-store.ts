import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { initializeLibrarySchema } from './library-schema.ts';
import { digest, directoryAccess, inspect, ManuscriptError, pin, type DirectoryAccess } from './manuscript-files.ts';
import { identity, staticSources, validate, type Snapshot, type SourceView } from './manuscripts.ts';

export const identifier = z.string().regex(/^[\w-]{1,128}$/u);
const policySchema = z.strictObject({
  version: z.literal(1),
  roots: z.array(z.strictObject({
    workspaceId: identifier, rootId: identifier, path: z.string(),
    managerIds: z.array(identifier), readerIds: z.array(identifier),
    selectRoot: z.boolean(), allowOffline: z.boolean(),
  })).max(128),
});
type Policy = z.infer<typeof policySchema>['roots'][number];
export type Root = Policy & { key: string; canGrant: boolean };
export type Grant = {
  grantId: string; sourceId: string; path: string; displayName: string;
  state: 'active' | 'unavailable'; rootId?: string; key?: string; etag: string;
};
type Binding = { workspace_id: string; root_id: string; policy_key: string; directory_key: string };
type Owner = { issuerId: string; actorId: string };
type Directory = ReturnType<typeof pin>;
export const hash = (...values: unknown[]) => digest('library', Buffer.from(JSON.stringify(values)));
export const within = (parent: string, child: string) => parent === child || child.startsWith(parent + '/');
export const selectable = (root: Root, path: string) =>
  root.canGrant && within(root.path, path) && (root.selectRoot || root.path !== path);
export function fail(status = 503): never { throw new ManuscriptError(status); }

function privateFile(path: string) {
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() || file.mode & 0o077) fail();
  return file;
}

// A duplicate member (including an escaped spelling) could turn a broken edit
// into an apparently valid withdrawal. Count JSON keys before and after parsing.
export function parseLibraryJson(bytes: Buffer): unknown {
  const text = new TextDecoder('utf8', { fatal: true }).decode(bytes);
  let members = 0;
  const value = JSON.parse(text, (_, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) members -= Object.keys(item).length;
    return item;
  });
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"\s*(:)?/gu)) if (match[1]) members++;
  if (members) fail();
  return value;
}

function readPolicy(path: string): Policy[] {
  let file;
  try { file = privateFile(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (file.size > 262144) fail();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    const data = Buffer.alloc(file.size + 1);
    if (opened.dev !== file.dev || opened.ino !== file.ino || opened.ctimeMs !== file.ctimeMs ||
      readSync(fd, data) !== file.size) fail();
    return policySchema.parse(parseLibraryJson(data.subarray(0, file.size))).roots;
  } finally { closeSync(fd); }
}

// Resolve even a not-yet-created private path through its nearest real parent.
function physical(path: string): string {
  try { return realpathSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(physical(dirname(path)), basename(path));
  }
}

function policies(state: string, workspace: string, workspaceId: string, snapshot: Snapshot) {
  const roots = readPolicy(join(state, 'library-delegations.json'));
  if (!roots.length) return [];
  const ids = new Set<string>();
  const paths = new Set<string>();
  const reserved = (snapshot.privatePaths ?? []).flatMap(path => [path, physical(path)])
    .map(path => relative(workspace, path)).filter(path => path && !within('..', path));
  for (const root of roots) {
    try { validate(root.path); } catch { fail(); }
    const key = hash(root.workspaceId, root.path);
    if (ids.has(root.rootId) || paths.has(key)) fail();
    ids.add(root.rootId);
    paths.add(key);
    if (root.workspaceId === workspaceId && reserved.some(p => within(root.path, p) || within(p, root.path))) fail();
  }
  return roots;
}

function retire(db: DatabaseSync, workspaceId: string, rootId: string) {
  db.prepare('UPDATE library_roots SET retired=1 WHERE workspace_id=? AND root_id=?').run(workspaceId, rootId);
  db.prepare('DELETE FROM library_grants WHERE workspace_id=? AND root_id=?').run(workspaceId, rootId);
}

export type LibraryView = {
  db: DatabaseSync; directories: DirectoryAccess; workspaceId: string; actorId: string; issuerId: string;
  beforeCommit: (check: () => void) => void;
  session: string; scope: string; policy: string; roots: Root[]; grants: Grant[]; visible: Grant[];
};

function grantsFor(db: DatabaseSync, workspaceId: string, actorId: string, directories: DirectoryAccess,
  scope: string, roots: Root[], snapshot: Snapshot) {
  const grants: Grant[] = staticSources(directories, scope, snapshot.paths).map(({ id, path }) => ({
    sourceId: id, path, displayName: basename(path), grantId: 'static-' + id, state: 'active', etag: '"' + hash(id, path) + '"',
  }));
  const rows = db.prepare(`SELECT grant_id,root_id,path,display_name,directory_key,revision FROM library_grants
    WHERE workspace_id=? AND actor_id=? ORDER BY rowid`).all(workspaceId, actorId);
  for (const row of rows) {
    const root = roots.find(item => item.rootId === row.root_id);
    const path = String(row.path);
    if (!root || !selectable(root, path)) continue;
    validate(path);
    const key = String(row.directory_key);
    const grantId = String(row.grant_id);
    const state = directories.key(path) === key ? 'active' : 'unavailable';
    grants.push({ grantId, path, key, rootId: root.rootId, displayName: String(row.display_name), state,
      sourceId: identity(scope, key), etag: grantTag(grantId, Number(row.revision), state) });
  }
  const seen = new Set<string>();
  const visible = grants.filter(grant => {
    if (grant.state !== 'active' || seen.has(grant.sourceId)) return false;
    seen.add(grant.sourceId);
    return true;
  });
  return { grants, visible };
}

export function grantTag(id: string, revision: number, state: Grant['state']) {
  return '"' + hash(id, revision, state) + '"';
}

export function createLibraryStore(workspace: string, state: string, owner: Owner) {
  let workspaceKey: string | undefined;
  try { workspaceKey = inspect(workspace).key; } catch { /* unavailable */ }
  const workspaceId = hash(owner.issuerId, workspace, workspaceKey);
  const path = join(state, 'library.db');
  let connection: DatabaseSync | undefined;
  let fileKey: string;
  const databaseKey = () => {
    const info = privateFile(path);
    return info.dev + ':' + info.ino;
  };
  function database() {
    const parent = lstatSync(state);
    if (!parent.isDirectory() || parent.mode & 0o077 || parent.uid !== process.getuid?.()) fail();
    if (connection) {
      if (databaseKey() !== fileKey) fail();
      return connection;
    }
    try { closeSync(openSync(path, 'wx', 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    fileKey = databaseKey();
    const db = new DatabaseSync(path);
    try { initializeLibrarySchema(db); }
    catch (error) { db.close(); throw error; }
    connection = db;
    return db;
  }

  function observe(root: Directory, snapshot: Snapshot) {
    const all = policies(state, workspace, workspaceId, snapshot);
    const configured = all.filter(item => item.workspaceId === workspaceId);
    const directories = directoryAccess(workspace, root.fd);
    const observed = new Map<Policy, string | undefined>();
    try {
      for (const item of configured) observed.set(item, directories.key(item.path));
    } catch {
      // Preserve definite observations before the failure. Unvisited roots
      // have no entry, unlike a path confirmed to be missing.
      return { all, configured, observed, failed: true };
    }
    return { all, configured, observed, failed: false };
  }

  // Reconciliation only uses a complete policy and the directory identities
  // captured with it. Never sample the filesystem during savepoint recovery.
  function reconcile(db: DatabaseSync, snapshot: Snapshot, observation: ReturnType<typeof observe>) {
    const { all, configured, observed } = observation;
    for (const [item, key] of observed) {
      db.prepare(`INSERT INTO library_roots(workspace_id,root_id,policy_key,directory_key) VALUES(?,?,?,?)
        ON CONFLICT DO NOTHING`).run(workspaceId, item.rootId, hash(item), key ?? '');
    }
    const roots: Root[] = [];
    const bindings = new Map<string, Binding>();
    const active = db.prepare('SELECT * FROM library_roots WHERE retired=0').all() as Binding[];
    for (const binding of active) {
      // The file is authoritative for every workspace. Only the local
      // descriptor can establish a local directory's identity.
      const item = all.find(p => p.workspaceId === binding.workspace_id && p.rootId === binding.root_id);
      const unchanged = item && hash(item) === binding.policy_key;
      if (unchanged && !observed.has(item)) continue;
      const key = item && observed.get(item);
      if (!unchanged || !key || key !== binding.directory_key) {
        retire(db, binding.workspace_id, binding.root_id);
        continue;
      }
      bindings.set(item.path, binding);
      if (item.managerIds.includes(owner.actorId)) roots.push({ ...item, key,
        canGrant: item.allowOffline && item.readerIds.includes(owner.actorId) });
    }
    return { bindings, roots, policy: hash(configured, roots, snapshot.paths, snapshot.privatePaths) };
  }

  function run<T>(snapshot: Snapshot, root: Directory, session: string, action: (view: LibraryView) => T, verify: () => void) {
    if (workspaceKey !== root.key || !snapshot.current()) fail();
    const db = database();
    const scope = identity(session, root.key);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM library_operations WHERE expires_at<=?').run(Date.now());
      const initial = observe(root, snapshot);
      const { bindings, ...policy } = reconcile(db, snapshot, initial);
      let finalObservation: ReturnType<typeof observe> | undefined;
      let mismatch: string | undefined;
      let committed = false;
      const directories = directoryAccess(workspace, root.fd, (path, key) => {
        const binding = bindings.get(path);
        if (!binding || binding.directory_key === key) return;
        if (!committed) {
          mismatch = binding.root_id;
          fail(409);
        }
        // A v1 scan can observe the same replacement between its two
        // synchronous authorization views. The original ID is never reused.
        db.exec('BEGIN IMMEDIATE');
        try {
          retire(db, workspaceId, binding.root_id);
          db.exec('COMMIT');
        } finally { if (db.isTransaction) db.exec('ROLLBACK'); }
        fail(403);
      });
      db.exec('SAVEPOINT request');
      try {
        if (initial.failed) fail();
        const read = () => grantsFor(db, workspaceId, owner.actorId, directories, scope, policy.roots, snapshot);
        const before = read();
        const guards: (() => void)[] = [];
        const beforeCommit = (check: () => void) => guards.push(check);
        const result = action({ beforeCommit, db, directories, workspaceId, session, scope, ...owner, ...policy, ...before });
        const after = read();
        // If TOML was expanded past the combined limit, management must still
        // be able to enumerate and remove grants to recover.
        if (after.visible.length > 128 && after.visible.length > before.visible.length) fail(413);
        if (hash(before.grants.filter(g => !g.rootId)) !== hash(after.grants.filter(g => !g.rootId))) fail(409);
        for (const grant of after.grants) {
          const original = before.grants.find(g => g.grantId === grant.grantId);
          if (grant.state !== (original?.path === grant.path ? original.state : 'active')) fail(409);
        }
        for (const guard of guards) guard();
        finalObservation = observe(root, snapshot);
        if (finalObservation.failed) fail();
        if (reconcile(db, snapshot, finalObservation).policy !== policy.policy || !snapshot.current() ||
          inspect(workspace).key !== root.key || databaseKey() !== fileKey) fail(409);
        verify();
        db.exec('COMMIT');
        committed = true;
        return result;
      } catch (error) {
        db.exec('ROLLBACK TO request');
        // Directory opens can detect a changed root before final observation.
        // Recover both kinds of evidence independently of user mutations.
        if (mismatch) retire(db, workspaceId, mismatch);
        if (finalObservation) reconcile(db, snapshot, finalObservation);
        db.exec('COMMIT');
        throw error;
      }
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  const view: SourceView = {
    disabled: snapshot => (!workspaceKey || snapshot.targetUnavailable === true)
      && !readPolicy(join(state, 'library-delegations.json')).length,
    resolve: (snapshot, root, session) => run(snapshot, root, session, context => {
      if (context.visible.length > 128) fail(413);
      return {
        directories: context.directories,
        sources: context.visible.map(({ sourceId: id, path }) => ({ id, path })),
        policy: hash(context.policy, context.grants),
      };
    }, () => {}),
  };
  return { run, view, close: () => connection?.close() };
}

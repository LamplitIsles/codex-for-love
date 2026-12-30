import { randomBytes, randomUUID } from 'node:crypto';
import { opendirSync } from 'node:fs';
import { basename } from 'node:path';
import { inspect, ManuscriptError, pin } from './manuscript-files.ts';
import { identity, validate } from './manuscripts.ts';
import { directoryKey, fail, grantTag, hash, selectable, within, type Grant, type LibraryView, type Root } from './library-store.ts';

export type Input = {
  route: string; sessionId: string; limit?: string; cursor?: string; rootId?: string; folderId?: string;
  path?: string; displayName?: string; selectionId?: string; confirmOffline?: true;
  grantId?: string; operationId?: string; match?: string;
};
type Choice = { context: string; rootId: string; path: string; key: string; expires: number; kind: 'folder' | 'selection' };
type ActionResult = { status: number; body: Record<string, unknown> };
const lifetime = 5 * 60_000;

function publicGrant(grant: Grant) {
  const { grantId, sourceId, displayName, path, state, etag } = grant;
  const editable = !!grant.rootId;
  return { grantId, sourceId, displayName, path, state, etag, editable, originKind: editable ? 'dynamic' : 'static',
    actions: editable ? ['rename', 'relocate', 'replace', 'revoke'] : [] };
}

function covering(grants: Grant[], path: string, omit?: string) {
  return [...new Set(grants.filter(g => g.grantId !== omit && g.state === 'active' &&
    within(g.path, path)).map(g => g.sourceId))];
}

function page<T>(items: T[], input: Input, context: string) {
  const { route, limit = '30', cursor, rootId, folderId } = input;
  const fingerprint = hash(context, route, limit, rootId, folderId, items);
  const token = (index: number) => hash(fingerprint, index);
  const start = cursor ? items.findIndex((_, i) => token(i) === cursor) : 0;
  if (start < 0) fail(409);
  const end = start + Number(limit);
  return { entries: items.slice(start, end), nextCursor: end < items.length ? token(end) : null };
}

function browse(view: LibraryView) {
  let budget = 8192;
  const stamps = new Map<string, string>();
  function children(path: string, expected: string, firstOnly = false) {
    const directory = pin(view.workspace, view.fd, path);
    try {
      if (directory.key !== expected) fail(409);
      stamps.set(path, directory.stamp);
      const result: { path: string; key: string }[] = [];
      const reader = opendirSync(directory.proc, { encoding: 'buffer' as BufferEncoding });
      try {
        for (let entry; (entry = reader.readSync());) {
          if (--budget < 0) fail(413);
          if (!entry.isDirectory()) continue;
          const raw = entry.name as unknown as Buffer;
          const name = raw.toString('utf8');
          if (name.startsWith('.') || !Buffer.from(name).equals(raw)) continue;
          const child = path + '/' + name;
          try { validate(child); }
          catch (error) { if (error instanceof ManuscriptError) continue; throw error; }
          const key = directoryKey(view.workspace, view.fd, child);
          if (!key) continue;
          result.push({ path: child, key });
          if (firstOnly) break;
        }
      } finally { reader.closeSync(); }
      return result.sort((a, b) => a.path < b.path ? -1 : 1);
    } finally { directory.close(); }
  }
  function verify() {
    for (const [path, stamp] of stamps) if (inspect(view.workspace, view.fd, path).stamp !== stamp) fail(409);
  }
  view.beforeCommit(verify);
  return children;
}

export function createManagement() {
  const secret = randomBytes(32).toString('hex');
  const choices = new Map<string, Choice>();
  return (view: LibraryView, input: Input, read: boolean): ActionResult => {
    const { workspaceId, actorId, session, policy, roots, workspace, fd, grants } = view;
    const context = hash(secret, workspaceId, actorId, session, policy, read);
    const listContext = hash(context, grants);
    const { route, rootId, folderId } = input;
    const success = (body: Record<string, unknown>) => ({ status: 200, body });
    if (route === 'sources') {
      if (view.visible.length > 128) fail(413);
      const { entries, nextCursor } = page(view.visible, input, listContext);
      return success({ sources: entries.map(({ sourceId, path, displayName }) =>
        ({ sourceId, path, displayName, offlineAllowed: true })), nextCursor });
    }
    if (!roots.length) fail(403);
    const listed = read ? grants : grants.filter(g => g.rootId);
    if (route === 'grants') {
      const { entries, nextCursor } = page(listed, input, listContext);
      return success({ grants: entries.map(publicGrant), nextCursor });
    }
    function remember(kind: Choice['kind'], root: Root, path: string, key: string) {
      const expires = Date.now() + lifetime;
      const id = randomUUID();
      if (choices.size >= 4096) choices.delete(choices.keys().next().value!);
      choices.set(id, { context, rootId: root.rootId, path, key, kind, expires });
      return { id, expires };
    }
    function recall(kind: Choice['kind'], id: string) {
      const choice = choices.get(id);
      if (!choice || choice.kind !== kind || choice.context !== context || choice.expires <= Date.now()) fail(409);
      if (kind === 'folder' && rootId !== choice.rootId) fail(404);
      const root = roots.find(r => r.rootId === choice.rootId) ?? fail(404);
      const { path, key } = choice;
      if (!within(root.path, path) || directoryKey(workspace, fd, path) !== key) fail(409);
      return { root, path, key };
    }
    if (route === 'roots' || route === 'directories') {
      const children = browse(view);
      const describe = (root: Root, path: string, key: string) => ({
        name: basename(path), selectable: selectable(root, path), hasVisibleChildren: !!children(path, key, true).length,
        folderId: remember('folder', root, path, key).id,
      });
      if (route === 'roots') {
        const { entries, nextCursor } = page(roots, input, listContext);
        const items = entries.map(root => ({ rootId: root.rootId, path: root.path, offlineAllowed: root.canGrant,
          ...describe(root, root.path, root.key) }));
        return success({ roots: items, nextCursor });
      }
      const root = roots.find(r => r.rootId === rootId) ?? fail(404);
      const parent = folderId ? recall('folder', folderId) : root;
      const { entries, nextCursor } = page(children(parent.path, parent.key), input, listContext);
      const directories = entries.map(({ path, key }) => describe(root, path, key));
      return success({ directories, nextCursor });
    }
    if (route === 'check') {
      let root: Root, path: string, key: string;
      if (input.path !== undefined) {
        path = input.path;
        try { validate(path); } catch (error) {
          if (error instanceof ManuscriptError && error.status === 413) throw error;
          fail(404);
        }
        root = roots.filter(r => selectable(r, path)).sort((a, b) => b.path.length - a.path.length)[0] ?? fail(404);
        key = directoryKey(workspace, fd, path) ?? fail(404);
      } else {
        ({ root, path, key } = recall('folder', folderId!));
        if (!selectable(root, path)) fail(404);
      }
      view.beforeCommit(() => { if (directoryKey(workspace, fd, path) !== key) fail(409); });
      const { id, expires } = remember('selection', root, path, key);
      return success({ selectionId: id, expiresAt: new Date(expires).toISOString(), canonicalPath: path,
        recursive: true, offlineAllowed: true, coveredBy: covering(listed, path) });
    }
    const result = operation(view, input, () => recall('selection', input.selectionId!));
    // Keep the complete fact of coverage in the receipt. Apply the caller's
    // current discovery permission equally to first delivery, retry and lookup.
    const { body } = result;
    if (Array.isArray(body.coveredBy)) {
      const visible = new Set(listed.filter(g => g.state === 'active' && g.grantId !== body.grantId).map(g => g.sourceId));
      return { ...result, body: { ...body, coveredBy: body.coveredBy.filter(id => visible.has(id)) } };
    }
    return result;
  };
}

function operation(view: LibraryView, input: Input, select: () => { root: Root; path: string; key: string }): ActionResult {
  const { db, workspaceId, actorId, session, grants, roots } = view;
  const { operationId, grantId, route, displayName, match } = input;
  const args = [workspaceId, actorId, session, operationId!];
  const requestHash = hash(route, grantId, displayName, input.selectionId, input.confirmOffline, match);
  const prior = db.prepare(`SELECT request_hash,status,result FROM library_operations
    WHERE workspace_id=? AND actor_id=? AND session_id=? AND operation_id=?`).get(...args);
  if (prior) {
    const { rootIds, body } = JSON.parse(String(prior.result));
    if (!rootIds.every((id: string) => roots.some(r => r.rootId === id && r.canGrant))) fail(404);
    if (route !== 'operation' && requestHash !== prior.request_hash) fail(409);
    if (body.state === 'revoked') {
      if (body.coveredBy.some((id: string) => !view.visible.some(g => g.sourceId === id))) fail(409);
    } else if (!grants.some(g => g.grantId === body.grantId && g.etag === body.etag)) fail(409);
    return { status: route === 'operation' ? 200 : Number(prior.status), body };
  }
  if (route === 'operation') fail(404);
  const old = grantId ? grants.find(g => g.grantId === grantId) ?? fail(404) : undefined;
  if (old && !old.rootId) fail(403);
  if (old && old.etag !== match) fail(412);
  const rootIds = new Set<string>();
  if (old) rootIds.add(old.rootId!);
  const remove = () => db.prepare('DELETE FROM library_grants WHERE workspace_id=? AND actor_id=? AND grant_id=?')
    .run(workspaceId, actorId, old!.grantId);
  let body: Record<string, unknown>;
  if (route === 'revoke') {
    const coveredBy = covering(grants, old!.path, grantId);
    remove();
    body = { operationId, grantId, sourceId: old!.sourceId, state: 'revoked', stillCovered: !!coveredBy.length, coveredBy };
  } else {
    const choice = input.selectionId ? select() : undefined;
    const key = choice?.key ?? old!.key!;
    const path = choice?.path ?? old!.path;
    const rootId = choice?.root.rootId ?? old!.rootId!;
    const sourceId = identity(view.scope, key);
    rootIds.add(rootId);
    if (choice && !selectable(choice.root, path)) fail(403);
    if (choice && grants.some(g => g.grantId !== grantId && g.sourceId === sourceId)) fail(409);
    const name = displayName ?? old!.displayName;
    const id = route === 'patch' ? old!.grantId : randomUUID();
    if (route === 'patch') {
      if (key !== old!.key) fail(409);
      db.prepare(`UPDATE library_grants SET path=?,display_name=?,root_id=?,revision=revision+1
        WHERE workspace_id=? AND actor_id=? AND grant_id=?`).run(path, name, rootId, workspaceId, actorId, id);
    } else {
      if (old) {
        if (old.key === key) fail(409);
        remove();
      }
      if (grants.filter(g => g.rootId && g !== old).length >= 128) fail(413);
      db.prepare(`INSERT INTO library_grants(workspace_id,actor_id,grant_id,root_id,path,directory_key,display_name,revision)
        VALUES(?,?,?,?,?,?,?,1)`).run(workspaceId, actorId, id, rootId, path, key, name);
    }
    const row = db.prepare('SELECT revision FROM library_grants WHERE workspace_id=? AND actor_id=? AND grant_id=?')
      .get(workspaceId, actorId, id)!;
    const state = choice ? 'active' : old!.state;
    body = { operationId, grantId: id, sourceId, path, displayName: name, state, etag: grantTag(id, Number(row.revision), state),
      ...(route === 'replace' ? { oldGrantId: grantId, oldSourceId: old!.sourceId } : {}) };
  }
  const status = route === 'create' ? 201 : 200;
  db.prepare(`INSERT INTO library_operations(workspace_id,actor_id,session_id,operation_id,request_hash,status,result,expires_at)
    VALUES(?,?,?,?,?,?,?,?)`).run(...args, requestHash, status, JSON.stringify({ rootIds: [...rootIds], body }), Date.now() + 86400_000);
  return { status, body };
}

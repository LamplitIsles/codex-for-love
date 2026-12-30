import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, { chmodSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { AuthStore } from '../runtime/auth.ts';
import { loadConfig, manuscriptAccess } from '../runtime/config.ts';
import { inspect, manuscriptIdentity } from '../runtime/manuscript-files.ts';
import type { Partner } from '../runtime/partner.ts';
import { loadTtsSettings } from '../runtime/tts-settings.ts';
import { createWebServer } from '../runtime/server.ts';

const origin = 'http://localhost:3082';
const sessionId = 'c1';
const grants = 'management/grants';
const roots = 'management/roots';
const directories = 'management/directories&rootId=r1';
const check = 'management/check';
const prefix = '/api/library/v1/';
type Options = {
  token?: string; status?: number; headers?: Record<string, string>; method?: string; body?: string;
  site?: string; key?: string; match?: string; session?: string;
};

async function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'cfl-library-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspace = join(base, 'home');
  const path = (name: string) => join(workspace, name);
  const mkdir = (name: string) => mkdirSync(path(name), { recursive: true });
  mkdir('纸城/来稿/冬/下');
  mkdir('纸城/来稿/春');
  mkdir('独立');
  mkdir('纸城/来稿备份');
  mkdir('纸城/来稿/.隐藏');
  mkdir('纸城/私密');
  mkdir('旧源');
  const write = (name: string, text: string) => writeFileSync(path(name), text);
  write('纸城/来稿/冬/下/稿.md', '雪');
  write('纸城/来稿/不列文件.txt', 'secret');
  write('旧源/原文.txt', '原稿');
  try { inspect(workspace); }
  catch {
    t.diagnostic('Synthetic generation handles on this test mount');
    t.mock.method(manuscriptIdentity, 'generation', (fd: number) => Buffer.from(String(fstatSync(fd).ino)));
  }
  const file = path('服务/partner.toml');
  mkdir('服务');
  const state = path('运行/state');
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const toml = (paths = ['旧源']) => writeFileSync(file,
    'name="Test"\nworkspace=".."\nstate="../运行/state"\nprompts.persona="persona"\ncodex.home="../凭据"\n' +
    'manuscripts.offline_sources=' + JSON.stringify(paths));
  toml();
  const policyFile = join(state, 'library-delegations.json');
  const policy = (items: unknown[]) => writeFileSync(policyFile, JSON.stringify({ version: 1, roots: items }), { mode: 0o600 });
  const control = { session: sessionId, beforeReturn: undefined as (() => void) | undefined,
    beforeSend: undefined as (() => void) | undefined, count: 0,
    beforeCommit: undefined as (() => void) | undefined };
  const partner = {
    historySession: () => control.session, historySignal: () => new AbortController().signal, close() {},
  } as unknown as Partner;
  let address: string;
  let app: ReturnType<typeof createWebServer>;
  const start = async () => {
    const auth = new AuthStore(state, origin);
    await auth.initialize();
    const access = manuscriptAccess(await loadConfig(file))!;
    const authorize = auth.authorize.bind(auth);
    const permissions = auth.permissions.bind(auth);
    auth.permissions = req => {
      if (control.count && control.beforeCommit) {
        const action = control.beforeCommit;
        control.beforeCommit = undefined;
        action();
      }
      return permissions(req);
    };
    auth.authorize = req => {
      if (control.count === 2 && control.beforeSend) {
        const action = control.beforeSend;
        control.beforeSend = undefined;
        action();
      }
      return authorize(req);
    };
    app = createWebServer(partner, base, { auth, manuscripts: { ...access, async sources() {
      const result = await access.sources();
      if (++control.count === 2) control.beforeReturn?.();
      return result;
    } } });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    address = 'http://127.0.0.1:' + (app.server.address() as { port: number }).port;
  };
  await start();
  t.after(() => app.close());
  const restart = async () => { await app.close(); await start(); };
  const db = new DatabaseSync(join(state, 'auth.db'));
  t.after(() => db.close());
  const future = new Date(Date.now() + 3600000).toISOString();
  db.prepare(`INSERT INTO session (id,expiresAt,token,createdAt,updatedAt,userId)
    VALUES ('test',?,'local',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'owner')`).run(future);
  for (const [id, scopes] of Object.entries({ both: ['cfl', 'source.manage'], read: ['cfl'], manage: ['source.manage'] })) {
    db.prepare(`INSERT INTO oauthAccessToken(id,token,clientId,sessionId,userId,resources,expiresAt,scopes,createdAt)
      VALUES(?,?,'etos','test','owner',?,?,?,CURRENT_TIMESTAMP)`).run(id, createHash('sha256').update(id).digest('base64url'),
      JSON.stringify([origin]), future, JSON.stringify(scopes));
  }
  async function request(url: string, options: Options = {}) {
    const { token = 'both', status = 200, method = 'GET', site = origin, key, match, body } = options;
    control.count = 0;
    const response = await fetch(address + url, { method, redirect: 'error', headers: {
      ...(site && { origin: site }), ...(token && { authorization: 'Bearer ' + token }),
      ...(body && { 'content-type': 'application/json' }), ...(match && { 'if-match': match }),
      ...(key && { 'idempotency-key': key }), ...options.headers,
    }, body });
    const text = await response.text();
    if (status) assert.equal(response.status, status, url.split('?')[0] + ' ' + text.slice(0, 150));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = JSON.parse(text);
    if (response.status >= 400) {
      assert.doesNotMatch(text, /secret|运行|私密|凭据|来稿|test-|sourceId|\/tmp/u);
      if (url.startsWith(prefix)) {
        assert.equal(data.version, 1);
        assert.deepEqual(Object.keys(data.error).sort(), ['code', 'retryable']);
      }
    } else {
      assert.equal(data.version, 1);
      if (data.etag) assert.equal(response.headers.get('etag'), data.etag);
    }
    return status ? data : response.status;
  }
  const get = (route: string, options: Options = {}) => {
    const [verb, ...params] = route.split('&');
    return request(prefix + verb + (verb === 'capabilities' ? '' : '?sessionId=' + (options.session ?? sessionId)) +
      (params.length ? '&' + params.join('&') : ''), options);
  };
  const v1 = (route = 'sources', status = 200, token = 'read') =>
    request('/api/manuscripts/' + route.replace('&', '?sessionId=c1&') + (route.includes('&') ? '' : '?sessionId=c1'), { token, status });
  const post = (route: string, fields: object = {}, options: Options = {}) => request(prefix + route, {
    body: JSON.stringify({ sessionId, ...fields }), method: 'POST', ...options,
  });
  const caps = await get('capabilities', { token: 'read' });
  const { actorId, workspaceId } = caps;
  const root = { rootId: 'r1', path: '纸城/来稿', managerIds: [actorId], readerIds: [actorId],
    workspaceId, selectRoot: false, allowOffline: true };
  const other = { ...root, rootId: 'r2', path: '独立', selectRoot: true };
  const selection = async (path: string) => (await post(check, { path })).selectionId;
  const create = async (path: string, options: Options = {}) => post(grants, {
    selectionId: await selection(path), displayName: '选集', confirmOffline: true,
  }, { status: 201, key: randomUUID(), ...options });
  return { path, mkdir, write, state, file, toml, policyFile, policy, root, other, control, restart, db, request,
    get, v1, post, caps, selection, create };
}

test('capability probe, origin, scope, reader and manager are independently enforced', async t => {
  const { caps, get, v1, post, root, other, policy, db } = await fixture(t);
  assert.deepEqual(caps.allowed, ['library.read']);
  assert.deepEqual(caps.requestable, []);
  assert.ok(caps.issuerId && caps.actorId && caps.workspaceId);
  assert.doesNotMatch(JSON.stringify(caps), /纸城|home|私密/);
  await get(roots, { status: 403 });
  policy([root, { ...other, managerIds: ['different'] }]);
  assert.deepEqual((await get('capabilities', { token: 'read' })).requestable, ['source.manage']);
  assert.deepEqual((await get('capabilities', { token: 'manage' })).allowed, ['source.manage']);
  await get('sources', { token: 'manage', status: 403 });
  assert.deepEqual((await get(grants, { token: 'manage' })).grants, []);
  await v1('sources', 401, 'manage');
  await get(roots, { token: 'read', status: 403 });
  await get(roots, { token: '', status: 401 });
  await get(roots, { token: 'bad', status: 401 });
  await get(roots, { headers: { cookie: 'a=b' }, status: 401 });
  await get(roots, { site: 'https://foreign.invalid', status: 403 });
  await get(roots, { session: 'other', status: 403 });
  await post(check, { path: '纸城/来稿/冬' }, { site: '', status: 403 });
  await post(check, { path: '独立' }, { status: 404 });
  assert.equal((await get(roots, { token: 'manage' })).roots.length, 1);
  policy([{ ...root, rootId: 'new', readerIds: [] }, { ...other, rootId: 'new2', allowOffline: false }]);
  for (const path of ['纸城/来稿/冬', '独立']) await post(check, { path }, { status: 404 });
  assert.ok((await get(roots)).roots.every((item: { selectable: boolean }) => !item.selectable));
  db.exec("UPDATE oauthAccessToken SET revoked=CURRENT_TIMESTAMP WHERE id='both'");
  await get(roots, { status: 401 });
  db.exec("UPDATE oauthAccessToken SET resources='[]' WHERE id='manage'");
  await get(roots, { token: 'manage', status: 403 });
  db.exec("UPDATE session SET expiresAt='2000-01-01'");
  await get('sources', { token: 'read', status: 401 });
});

test('bounded Chinese directory traversal, root choices and cursors cannot escape their context', async t => {
  const { policy, path, get, post, root, other, v1, control } = await fixture(t);
  policy([root, other]);
  symlinkSync(path('纸城/私密'), path('纸城/来稿/外链'));
  const listing = await get(roots + '&limit=1');
  assert.equal(listing.roots[0].selectable, false);
  assert.equal(listing.roots[0].hasVisibleChildren, true);
  const next = await get(roots + '&limit=1&cursor=' + listing.nextCursor);
  assert.equal(next.roots[0].selectable, true);
  assert.equal(next.nextCursor, null);
  await get(roots + '&cursor=' + listing.nextCursor, { status: 409 });
  await get(grants + '&limit=1&cursor=' + listing.nextCursor, { status: 409 });
  const one = await get(directories + '&limit=1');
  const two = await get(directories + '&limit=1&cursor=' + one.nextCursor);
  assert.deepEqual([one.directories[0].name, two.directories[0].name], ['冬', '春']);
  assert.doesNotMatch(JSON.stringify([one, two]), /私密|外链|不列文件|隐藏|备份/u);
  const folderId = one.directories[0].folderId;
  const sub = await get(directories + '&folderId=' + folderId);
  assert.equal(sub.directories[0].name, '下');
  assert.equal(sub.directories[0].hasVisibleChildren, false);
  await post(check, { rootId: 'r2', folderId }, { status: 404 });
  await post(check, { rootId: 'r1', folderId: listing.roots[0].folderId }, { status: 404 });
  const checked = await post(check, { rootId: 'r1', folderId });
  assert.ok(checked.recursive && checked.offlineAllowed && Date.parse(checked.expiresAt) > Date.now());
  assert.equal(checked.canonicalPath, '纸城/来稿/冬');
  assert.deepEqual(checked.coveredBy, []);
  assert.equal((await v1()).sources.length, 1);
  for (const path of ['纸城/来稿', '纸城/来稿备份', '纸城/私密', '不存在', '纸城/来稿/缺失', '纸城/来稿/.隐藏',
    '纸城/来稿/外链', '纸城/来稿/../私密', '/纸城/来稿/冬', '纸城/来稿/冬\\下', '纸城/来稿/不列文件.txt']) {
    await post(check, { path }, { status: 404 });
  }
  control.session = 'c2';
  await get(directories + '&folderId=' + folderId, { session: 'c2', status: 409 });
  await post(grants, { sessionId: 'c2', selectionId: checked.selectionId, displayName: '选集', confirmOffline: true },
    { key: 'cross', status: 409 });
  control.session = sessionId;
  policy([other]);
  await get(roots + '&limit=1&cursor=' + listing.nextCursor, { status: 409 });
  await get(directories + '&folderId=' + folderId, { status: 404 });
});

test('strict inputs, explicit offline consent, bounded names and strong conditions', async t => {
  const { root, policy, get, post, selection, request } = await fixture(t);
  policy([root]);
  const path = root.path + '/冬';
  const selectionId = await selection(path);
  for (const extra of [{ actorId: 'someone' }, { rootId: 'r1' }, { workspaceId: 'x' }, { sessionId: 42 }]) {
    await post(check, { path, ...extra }, { status: 400 });
  }
  await post(check, { path: '冬'.repeat(513) }, { status: 413 });
  await post(check, {}, { body: '{"sessionId":"c1","path":"x","path":"y"}', status: 400 });
  await post(check, {}, { body: 'x'.repeat(17000), status: 413 });
  await post(check + '?path=x', { path }, { status: 400 });
  await request(prefix + grants, { status: 400 });
  for (const suffix of ['sessionId=c1', 'limit=0', 'limit=101', 'limit=1&limit=1', 'actorId=x', 'path=x']) {
    await get(grants + '&' + suffix, { status: 400 });
  }
  const fields = { displayName: '中文', selectionId, confirmOffline: true };
  for (const displayName of ['', ' ', 'x ', 'x/y', 'a\nb', '冬'.repeat(129)]) {
    await post(grants, { ...fields, displayName }, { key: 'create', status: 400 });
  }
  for (const extra of [{ path }, { readerIds: ['other'] }, { confirmOffline: false }, { confirmOffline: undefined }]) {
    await post(grants, { ...fields, ...extra }, { key: 'create', status: 400 });
  }
  await post(grants, fields, { status: 428 });
  const grant = await post(grants, fields, { status: 201, key: 'ok' });
  const url = grants + '/' + grant.grantId + '/revoke';
  await post(url, {}, { key: 'missing', status: 428 });
  for (const match of ['*', 'W/' + grant.etag, grant.etag + ',' + grant.etag]) {
    await post(url, {}, { key: 'bad', match, status: 400 });
  }
});

test('static identities and v1 history survive dynamic grants, restarts, relocation and replacement', async t => {
  const { root, other, policy, path, get, post, v1, selection, create, restart, toml } = await fixture(t);
  const original = await v1();
  const oldId = original.sources[0].id;
  const first = await v1('index&sourceId=' + oldId);
  policy([root, other]);
  const parent = await create(root.path + '/冬');
  const childPath = root.path + '/冬/下';
  const preflight = await post(check, { path: childPath });
  assert.deepEqual(preflight.coveredBy, [parent.sourceId]);
  const child = await create(childPath, { key: 'child' });
  const all = await v1();
  assert.deepEqual(all.sources, [...original.sources, { id: parent.sourceId, path: parent.path }, { id: child.sourceId, path: child.path }]);
  const index = 'index&sourceId=' + child.sourceId;
  const doc = (await v1(index)).documents[0];
  const read = 'read&sourceId=' + child.sourceId + '&documentId=' + doc.id + '&revision=' + doc.revision;
  assert.equal((await v1(read)).body, '雪');
  await restart();
  assert.deepEqual(await v1(), all);
  assert.deepEqual(await v1('index&sourceId=' + oldId), first);
  assert.equal((await v1(read)).body, '雪');
  assert.deepEqual(await get('operations/child'), child);
  await create(childPath, { status: 409 });
  const item = (await get(grants)).grants[0];
  assert.equal(item.originKind, 'static');
  assert.equal(item.editable, false);
  assert.deepEqual(item.actions, []);
  for (const suffix of ['', '/replace', '/revoke']) {
    const fields = suffix === '' ? { displayName: '改名' } : suffix === '/replace'
      ? { selectionId: await selection(other.path), confirmOffline: true } : {};
    await post(grants + '/' + item.grantId + suffix, fields,
      { status: 403, match: item.etag, key: 'static', method: suffix ? 'POST' : 'PATCH' });
  }
  toml(['旧源', childPath]);
  assert.equal((await v1()).sources.length, 3);
  assert.equal((await get('sources', { token: 'read' })).sources.length, 3);
  toml();
  const url = grants + '/' + child.grantId;
  const renamed = await post(url, { displayName: '冰雪' }, { key: 'rename', match: child.etag, method: 'PATCH' });
  assert.notEqual(renamed.etag, child.etag);
  assert.deepEqual(await v1(), all);
  assert.equal((await get('sources')).sources[2].displayName, '冰雪');
  const moved = root.path + '/冬/下卷';
  renameSync(path(childPath), path(moved));
  await v1(read, 404);
  const missing = (await get(grants)).grants[2];
  assert.equal(missing.state, 'unavailable');
  const relocated = await post(url, { selectionId: await selection(moved) },
    { key: 'move', match: missing.etag, method: 'PATCH' });
  assert.equal(relocated.sourceId, child.sourceId);
  assert.deepEqual((await v1(index)).documents[0], doc);
  assert.equal((await v1(read)).body, '雪');
  const newSelection = await selection(other.path);
  await post(url, { selectionId: newSelection }, { key: 'wrong', match: relocated.etag, method: 'PATCH', status: 409 });
  const replaced = await post(url + '/replace', { selectionId: newSelection, confirmOffline: true },
    { key: 'replace', match: relocated.etag });
  assert.equal(replaced.oldSourceId, child.sourceId);
  assert.equal(replaced.oldGrantId, child.grantId);
  assert.notEqual(replaced.sourceId, child.sourceId);
  assert.notEqual(replaced.grantId, child.grantId);
  assert.equal(replaced.displayName, '冰雪');
  await v1(read, 404);
  assert.equal(readFileSync(path(moved + '/稿.md'), 'utf8'), '雪');
});

test('atomic operations reconcile across restart, reject changed input and serialize condition races', async t => {
  const { root, policy, selection, get, post, create, v1, control, restart, state } = await fixture(t);
  policy([root]);
  const parent = await create(root.path + '/冬');
  const selectionId = await selection(parent.path + '/下');
  const fields = { selectionId, displayName: '小卷', confirmOffline: true };
  const submit = () => post(grants, fields, { key: 'child', status: 201 });
  const [child, retry] = await Promise.all([submit(), submit()]);
  assert.deepEqual(child, retry);
  assert.equal((await v1()).sources.length, 3);
  await restart();
  assert.deepEqual(await submit(), child);
  assert.deepEqual(await get('operations/child'), child);
  await post(grants, { ...fields, displayName: '不同' }, { key: 'child', status: 409 });
  control.session = 'c2';
  await get('operations/child', { session: 'c2', status: 404 });
  control.session = sessionId;
  const url = grants + '/' + child.grantId;
  const race = await Promise.all(['a', 'b'].map(name => post(url, { displayName: name },
    { method: 'PATCH', key: name, match: child.etag, status: 0 })));
  assert.deepEqual(race.sort(), [200, 412]);
  await get('operations/child', { status: 409 });
  const current = (await get(grants)).grants[2];
  const revoke = () => post(url + '/revoke', {}, { key: 'gone', match: current.etag });
  const revoked = await revoke();
  assert.deepEqual(revoked.coveredBy, [parent.sourceId]);
  assert.equal(revoked.stillCovered, true);
  assert.deepEqual(await revoke(), revoked);
  assert.deepEqual(await get('operations/gone'), revoked);
  const db = new DatabaseSync(join(state, 'library.db'));
  try {
    const rows = db.prepare('SELECT * FROM library_operations').all();
    assert.doesNotMatch(JSON.stringify(rows), new RegExp(selectionId + '|Bearer|secret|confirmOffline'));
    db.exec("UPDATE library_operations SET expires_at=0 WHERE operation_id='gone'");
    await get('operations/gone', { status: 404 });
    assert.equal(db.prepare("SELECT 1 FROM library_operations WHERE operation_id='gone'").get(), undefined);
    db.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON library_operations BEGIN SELECT RAISE(ABORT,'secret'); END");
    await create(root.path + '/春', { key: 'rollback', status: 503 });
    assert.equal((await v1()).sources.length, 2);
    await get('operations/rollback', { status: 404 });
  } finally { db.close(); }
});

test('bound directories never inherit authorizations and unavailable grants remain revocable', async t => {
  const { policy, root, selection, post, create, path, mkdir, write, v1, get } = await fixture(t);
  policy([root]);
  const winter = root.path + '/冬';
  const choice = await selection(winter);
  renameSync(path(winter), path('旧冬'));
  mkdir(winter);
  await post(grants, { selectionId: choice, confirmOffline: true, displayName: '旧' }, { status: 409, key: 'stale' });
  const grant = await create(winter);
  write(winter + '/稿.md', '雪');
  const index = 'index&sourceId=' + grant.sourceId;
  const doc = (await v1(index)).documents[0];
  const read = 'read&sourceId=' + grant.sourceId + '&documentId=' + doc.id + '&revision=' + doc.revision;
  await v1(read);
  renameSync(path(winter), path('移走'));
  mkdir(winter);
  write(winter + '/稿.md', 'secret');
  await v1(index, 404);
  await v1(read, 404);
  rmSync(path(winter), { recursive: true });
  symlinkSync(path('移走'), path(winter));
  await v1(read, 404);
  const inactive = (await get(grants)).grants[1];
  assert.equal(inactive.state, 'unavailable');
  const revoked = await post(grants + '/' + grant.grantId + '/revoke', {}, { key: 'remove', match: inactive.etag });
  assert.equal(revoked.stillCovered, false);
  assert.equal(readFileSync(path('移走/稿.md'), 'utf8'), '雪');
});

test('hot policy changes, lost roles and replaced roots retire IDs even across restarts', async t => {
  const { policy, root, other, get, create, restart, v1, path, mkdir, policyFile, selection, post } = await fixture(t);
  let current = root;
  for (const change of ['manager', 'reader', 'offline', 'directory', 'remove']) {
    current = { ...current, rootId: 'grant-' + change };
    policy([current, other]);
    const grant = await create(root.path + '/冬', { key: change });
    const old = await selection(root.path + '/春');
    if (change === 'directory') {
      renameSync(path(root.path), path('旧根'));
      mkdir(root.path);
    } else if (change === 'remove') rmSync(policyFile);
    else policy([{ ...current, ...({
      manager: { managerIds: [] }, reader: { readerIds: [] }, offline: { allowOffline: false },
    })[change] }, other]);
    await v1('index&sourceId=' + grant.sourceId, 404);
    if (change === 'directory') {
      rmSync(path(root.path), { recursive: true });
      renameSync(path('旧根'), path(root.path));
    }
    const remaining = change === 'remove' ? { ...other, rootId: 'fresh' } : other;
    policy([current, remaining]);
    await restart();
    assert.deepEqual((await v1()).sources.map((s: { path: string }) => s.path), ['旧源']);
    assert.deepEqual((await get(roots)).roots.map((r: { rootId: string }) => r.rootId), [remaining.rootId]);
    await get('operations/' + change, { status: 404 });
    await post(grants, { selectionId: old, confirmOffline: true, displayName: '旧' }, { key: 'stale', status: 409 });
    await post(check, { path: root.path + '/春' }, { status: 404 });
  }
});

test('untrusted config fails closed, protected subtrees and recursive ancestors cannot be delegated', async t => {
  const { policy, root, get, create, v1, policyFile, path, mkdir, file } = await fixture(t);
  policy([root]);
  const grant = await create(root.path + '/冬');
  const index = 'index&sourceId=' + grant.sourceId;
  const doc = (await v1(index)).documents[0];
  const read = 'read&sourceId=' + grant.sourceId + '&documentId=' + doc.id + '&revision=' + doc.revision;
  await v1(read);
  for (const p of ['运行', '运行/state', '运行/state/内容', '服务', '服务/子', '凭据', '凭据/子', '.', '..', '/']) {
    if (!p.startsWith('.') && p !== '/') mkdir(p);
    policy([{ ...root, path: p }]);
    await get(roots, { status: 503 });
    await v1('sources', 503);
  }
  for (const invalid of [[root, root], [root, { ...root, rootId: 'r3' }], [{ ...root, selectRoot: 1 }]]) {
    policy(invalid);
    await get(roots, { status: 503 });
  }
  writeFileSync(policyFile, '{"version":1,"roots":[],"roots":[]}');
  await get(roots, { status: 503 });
  writeFileSync(policyFile, 'secret');
  await v1(index, 503);
  await v1(read, 503);
  policy([root]);
  chmodSync(policyFile, 0o644);
  await v1(read, 503);
  chmodSync(policyFile, 0o600);
  renameSync(policyFile, policyFile + '.bak');
  symlinkSync(policyFile + '.bak', policyFile);
  await get(roots, { status: 503 });
  rmSync(policyFile);
  renameSync(policyFile + '.bak', policyFile);
  assert.equal((await v1(read)).body, '雪');
  writeFileSync(file, readFileSync(file, 'utf8').replace('workspace=".."', 'workspace="../其他"'));
  await get('sources', { status: 503 });
  await v1(read, 503);
});

test('delivery guards reject in-flight index and hinted reads when root or auth changes', async t => {
  const { policy, root, create, control, v1, db, path, mkdir, write } = await fixture(t);
  for (const kind of ['index', 'read']) {
    const current = { ...root, rootId: kind };
    policy([current]);
    const grant = await create(root.path + '/冬');
    const index = 'index&sourceId=' + grant.sourceId;
    const doc = (await v1(index)).documents[0];
    const read = 'read&sourceId=' + grant.sourceId + '&documentId=' + doc.id + '&revision=' + doc.revision;
    assert.equal((await v1(read)).body, '雪');
    const route = kind === 'index' ? index : read;
    control.beforeSend = () => db.exec("UPDATE oauthAccessToken SET revoked=CURRENT_TIMESTAMP WHERE id='read'");
    await v1(route, 401);
    db.exec("UPDATE oauthAccessToken SET revoked=NULL WHERE id='read'");
    control.beforeReturn = () => policy([]);
    await v1(route, 403);
    control.beforeReturn = undefined;
    policy([current]);
    await v1(route, 404);
  }
  policy([{ ...root, rootId: 'replacement' }]);
  const source = await create(root.path + '/冬');
  const index = 'index&sourceId=' + source.sourceId;
  const doc = (await v1(index)).documents[0];
  control.beforeSend = () => {
    renameSync(path(source.path), path('旧冬'));
    mkdir(source.path + '/下');
    write(source.path + '/下/稿.md', 'secret');
  };
  await v1('read&sourceId=' + source.sourceId + '&documentId=' + doc.id + '&revision=' + doc.revision, 403);
});

test('cross-root duplicate prevention and the merged 128 limit are transactional', async t => {
  const { policy, root, create, get, post, toml, mkdir, v1 } = await fixture(t);
  const nested = { ...root, path: root.path + '/冬', rootId: 'nested', selectRoot: true };
  policy([root, nested]);
  const staticPaths = Array.from({ length: 127 }, (_, i) => '卷/' + i);
  staticPaths.forEach(mkdir);
  toml(staticPaths);
  const folder = (await get(directories)).directories[0];
  const { selectionId } = await post(check, { rootId: root.rootId, folderId: folder.folderId });
  await post(grants, { selectionId, displayName: '冬', confirmOffline: true }, { key: 'one', status: 201 });
  await create(nested.path, { status: 409 });
  await create(root.path + '/春', { key: 'too-many', status: 413 });
  await get('operations/too-many', { status: 404 });
  assert.equal((await v1()).sources.length, 128);
  const first = await get('sources&limit=100');
  assert.equal(first.sources.length, 100);
  assert.equal((await get('sources&limit=100&cursor=' + first.nextCursor)).sources.length, 28);
  mkdir('额外');
  toml([...staticPaths, '额外']);
  await v1('sources', 413);
  await get('sources', { status: 413 });
  assert.equal((await get(grants)).grants.length, 30);
  toml([]);
  await get('sources&limit=100&cursor=' + first.nextCursor, { status: 409 });
  assert.equal((await v1()).sources.length, 1);
});

test('revoked login at commit rolls back and short selections expire without altering access', async t => {
  const { root, policy, selection, get, post, control, db, v1 } = await fixture(t);
  policy([root]);
  const selectionId = await selection(root.path + '/冬');
  const fields = { selectionId, displayName: '冬', confirmOffline: true };
  control.beforeCommit = () => db.exec("UPDATE oauthAccessToken SET revoked=CURRENT_TIMESTAMP WHERE id='both'");
  await post(grants, fields, { status: 401, key: 'lost' });
  db.exec("UPDATE oauthAccessToken SET revoked=NULL WHERE id='both'");
  await get('operations/lost', { status: 404 });
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 6 * 60000);
  await post(grants, fields, { status: 409, key: 'expired' });
  assert.equal((await v1()).sources.length, 1);
});

test('shared state preserves independent workspace bindings and observes foreign withdrawals and changes', async t => {
  const { root, file, toml, path, restart, get, policy, create, v1 } = await fixture(t);
  toml([]);
  const original = readFileSync(file, 'utf8');
  mkdirSync(path('../second/独有/乙'), { recursive: true });
  const switchTo = async (second: boolean) => {
    writeFileSync(file, second ? original.replace('workspace=".."', 'workspace="../../second"') : original);
    await restart();
    return get('capabilities');
  };
  const second = await switchTo(true);
  assert.notEqual(second.workspaceId, root.workspaceId);
  const b = { ...root, workspaceId: second.workspaceId, rootId: 'b', path: '独有' };
  await switchTo(false);
  policy([root, b]);
  const aGrant = await create(root.path + '/冬', { key: 'same' });
  await switchTo(true);
  await get('operations/same', { status: 404 });
  const bGrant = await create(b.path + '/乙', { key: 'same' });
  const verify = async (grant: typeof aGrant) => {
    assert.deepEqual((await get(grants)).grants.map((g: { grantId: string }) => g.grantId), [grant.grantId]);
    assert.deepEqual((await v1()).sources, [{ id: grant.sourceId, path: grant.path }]);
    assert.deepEqual(await get('operations/same'), grant);
  };
  await switchTo(false);
  await verify(aGrant);
  await switchTo(true);
  await verify(bGrant);
  policy([b]);
  await verify(bGrant);
  policy([root, b]);
  await switchTo(false);
  await get(roots, { status: 403 });
  await v1('sources', 404);
  await switchTo(true);
  await verify(bGrant);
  await switchTo(false);
  policy([root, { ...b, readerIds: [] }]);
  await get('capabilities');
  policy([root, b]);
  await switchTo(true);
  await get(roots, { status: 403 });
  await v1('sources', 404);
  policy([{ ...b, rootId: root.rootId }]);
  await get(roots, { status: 403 });
  policy([{ ...b, rootId: 'fresh-b' }]);
  assert.equal((await get(roots)).roots[0].rootId, 'fresh-b');
  assert.equal((await create(b.path + '/乙')).state, 'active');
});

for (const first of ['both', 'manage']) {
  test('coverage respects current scopes for checks, revoke and replay starting with ' + first, async t => {
    const { policy, root, toml, create, get, post, v1 } = await fixture(t);
    toml(['纸城']);
    policy([root]);
    const staticId = (await v1()).sources[0].id;
    const child = root.path + '/冬/下';
    const initial = await create(child);
    const revoke = (token: string) => post(grants + '/' + initial.grantId + '/revoke', {},
      { token, key: 'withdraw', match: initial.etag });
    const original = await revoke(first);
    assert.equal(original.stillCovered, true);
    const observations = [];
    for (const token of ['both', 'manage']) {
      const lookup = await get('operations/withdraw', { token });
      const retry = await revoke(token);
      assert.deepEqual(lookup, retry);
      assert.equal(lookup.stillCovered, true);
      if (token === first) assert.deepEqual(retry, original);
      observations.push([token, (await post(check, { path: child }, { token })).coveredBy, lookup.coveredBy]);
    }
    assert.deepEqual(observations, [['both', [staticId], [staticId]], ['manage', [], []]]);
    const parent = await create(root.path + '/冬');
    const nested = await create(child);
    const result = await post(grants + '/' + nested.grantId + '/revoke', {},
      { token: 'manage', key: 'nested', match: nested.etag });
    assert.deepEqual(result.coveredBy, [parent.sourceId]);
    assert.deepEqual((await post(check, { path: child }, { token: 'manage' })).coveredBy, [parent.sourceId]);
    assert.deepEqual((await get('operations/nested')).coveredBy, [staticId, parent.sourceId]);
  });
}

test('linked TOML protects both startup and current physical parents without changing relative paths', async t => {
  const { root, policy, file, mkdir, path, restart, get, create } = await fixture(t);
  const bytes = readFileSync(file);
  const link = (folder: string) => {
    mkdir(folder);
    const target = path(folder + '/private.toml');
    writeFileSync(target, bytes);
    rmSync(file);
    symlinkSync(target, file);
  };
  link('启动/内层');
  await restart();
  const loaded = await loadConfig(file);
  assert.equal(loaded.workspace, path(''));
  assert.equal(loaded.prompts.persona, path('服务/persona'));
  link('当前/内层');
  policy([root]);
  assert.equal((await create(root.path + '/冬')).state, 'active');
  for (const folder of ['服务', '启动', '启动/内层', '当前', '当前/内层']) {
    policy([{ ...root, rootId: 'blocked', path: folder }]);
    await get(roots, { status: 503 });
  }
});

test('linked TOML retargeted to identical bytes before v1 delivery invalidates the snapshot', async t => {
  const { file, mkdir, path, control, root, policy, create, v1 } = await fixture(t);
  mkdir('另一处');
  const target = path('另一处/partner.toml');
  writeFileSync(target, readFileSync(file));
  renameSync(file, file + '.initial');
  symlinkSync(file + '.initial', file);
  policy([root]);
  const source = await create(root.path + '/冬');
  const route = 'index&sourceId=' + source.sourceId;
  control.beforeSend = () => {
    rmSync(file);
    symlinkSync(target, file);
  };
  await v1(route, 503);
  assert.equal((await v1(route)).documents.length, 1);
});

for (const mode of ['restore', 'unreadable', 'replacement', 'first-withdrawal', 'malformed']) {
  test('observed retirement survives rejected write with ' + mode, async t => {
    const { root, other, path, policy, policyFile, create, post, get, state } = await fixture(t);
    const sentinel = { ...other, rootId: 'sentinel', path: '纸城/来稿备份' };
    const full = [root, other, sentinel];
    const reduced = [other, sentinel];
    policy(full);
    const old = await create(root.path + '/冬');
    const stable = await create(other.path);
    if (mode === 'first-withdrawal') policy(reduced);
    let observations = 0;
    const generation = manuscriptIdentity.generation;
    const probe = t.mock.method(manuscriptIdentity, 'generation', (fd: number) => {
      // Only reconcile opens this unselected directory, after reading the policy.
      if (readlinkSync('/proc/self/fd/' + fd) === path(sentinel.path)) {
        observations++;
        if (mode === 'replacement') {
          if (observations === 1) {
            renameSync(path(root.path), path('原根'));
            mkdirSync(path(root.path));
          } else if (observations === 2) {
            rmSync(path(root.path), { recursive: true });
            renameSync(path('原根'), path(root.path));
          }
        } else if (mode === 'first-withdrawal' || mode === 'malformed') writeFileSync(policyFile, '{');
        else if (observations === 1) policy(reduced);
        else if (mode === 'restore') policy(full);
        else chmodSync(policyFile, 0o644);
      }
      return generation(fd);
    });
    const status = await post(grants + '/' + stable.grantId, { displayName: 'changed' },
      { method: 'PATCH', key: 'tentative', match: stable.etag, status: 0 });
    probe.mock.restore();
    const readFailed = mode === 'first-withdrawal' || mode === 'malformed';
    assert.equal(status, readFailed ? 503 : 409);
    assert.equal(observations, readFailed ? 1 : 2);
    chmodSync(policyFile, 0o600);
    policy(full);
    await get('operations/tentative', { status: 404 });
    const rows = (await get(grants)).grants;
    assert.equal(rows.find((g: { grantId: string }) => g.grantId === stable.grantId).etag, stable.etag);
    const retained = mode === 'malformed';
    assert.equal(rows.some((g: { grantId: string }) => g.grantId === old.grantId), retained);
    const db = new DatabaseSync(join(state, 'library.db'), { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT retired FROM library_roots WHERE root_id=?').get(root.rootId)?.retired, retained ? 0 : 1);
      assert.equal(db.prepare('SELECT count(*) AS n FROM library_grants WHERE grant_id=?').get(old.grantId)?.n, retained ? 1 : 0);
    } finally { db.close(); }
  });
}

async function withoutFdTargets(action: () => Promise<void>, only?: string) {
  const original = fs.readlinkSync;
  try {
    fs.readlinkSync = new Proxy(original, {
      apply(target, receiver, args) {
        if (/^\/proc\/self\/fd\/\d+$/u.test(args[0]) && (!only || original(args[0]) === only)) {
          throw Object.assign(new Error('Synthetic unavailable descriptor target'), { code: 'ENOENT' });
        }
        return Reflect.apply(target, receiver, args);
      },
    });
    syncBuiltinESMExports();
    await action();
  } finally {
    fs.readlinkSync = original;
    syncBuiltinESMExports();
  }
}

test('missing fd targets leave ordinary config, TTS settings and disabled v1 available', async t => {
  const { file, toml, restart, policy, root, v1, get } = await fixture(t);
  writeFileSync(file, readFileSync(file, 'utf8').split('manuscripts.')[0] +
    'speech.tts={provider="minimax",voice="local"}\n');
  await withoutFdTargets(async () => {
    assert.equal((await loadConfig(file)).name, 'Test');
    assert.equal((await (await loadTtsSettings(file)).snapshot()).voices.minimax, 'local');
    await v1('sources', 404);
    await restart();
    await v1('sources', 404);
    policy([root]);
    await v1('sources', 503);
    await get(roots, { status: 503 });
    policy([]);
    toml();
    await v1('sources', 503);
  });
});

test('missing fd targets at TOML startup cannot be bypassed by later recovery', async t => {
  const { file, path, mkdir, toml, policy, root, restart, v1, get } = await fixture(t);
  toml([]);
  mkdir('最初');
  const target = path('最初/config.toml');
  renameSync(file, target);
  symlinkSync(target, file);
  // Keep directory identity available so it cannot mask a missing TOML binding.
  await withoutFdTargets(restart, target);
  rmSync(file);
  toml([]);
  await v1('sources', 404);
  policy([root]);
  await get(roots, { status: 503 });
  await v1('sources', 503);
  toml();
  await v1('sources', 503);
  await restart();
  assert.equal((await get(roots)).roots[0].rootId, root.rootId);
  assert.equal((await v1()).sources.length, 1);
  await withoutFdTargets(async () => {
    await get(roots, { status: 503 });
    await v1('sources', 503);
  }, file);
});

for (const mode of ['after', 'static', 'check', 'selection', 'browse', 'transient', 'metadata']) {
  test('direct root observation under ' + mode, async t => {
    const { state, root, other, path, mkdir, policy, create, post, get, selection, toml, v1 } = await fixture(t);
    policy([root, other]);
    const stable = await create(root.path + '/冬');
    const direct = mode === 'after' ? await create(other.path) : undefined;
    const selectionId = mode === 'selection' ? await selection(other.path) : undefined;
    if (mode === 'static') toml(['旧源', other.path]);
    const generation = manuscriptIdentity.generation;
    let scans = 0;
    let swapped = false;
    let observed = false;
    const probe = t.mock.method(manuscriptIdentity, 'generation', (fd: number) => {
      const location = readlinkSync('/proc/self/fd/' + fd);
      if (location === path('旧源') && ++scans === (direct ? 2 : 1)) {
        if (mode === 'metadata') mkdir(other.path + '/new');
        else if (mode !== 'transient') {
          renameSync(path(other.path), path('original'));
          mkdir(other.path);
          swapped = true;
        }
      }
      if (scans && location === path(other.path)) {
        observed = true;
        if (mode === 'transient') throw new Error('temporary identity lookup failure');
        // The descriptor is pinned to the replacement. Restore the original
        // now so a later policy read alone cannot discover the substitution.
        if (swapped) {
          rmSync(path(other.path), { recursive: true });
          renameSync(path('original'), path(other.path));
          swapped = false;
        }
      }
      return generation(fd);
    });
    const key = 'attempt';
    let status: number;
    try {
      if (direct) status = await post(grants + '/' + stable.grantId, { displayName: 'changed' },
        { method: 'PATCH', match: stable.etag, key, status: 0 });
      else if (mode === 'selection') status = await post(grants, { selectionId, displayName: 'new', confirmOffline: true }, { key, status: 0 });
      else if (mode === 'static') status = await get('sources', { status: 0 });
      else if (mode === 'browse') status = await get('management/directories&rootId=r2', { status: 0 });
      else status = await post(check, { path: other.path }, { status: 0 });
    } finally { probe.mock.restore(); }
    assert.ok(observed);
    const retained = mode === 'metadata' || mode === 'transient';
    assert.equal(status, mode === 'metadata' ? 200 : mode === 'transient' ? 503 : 409);
    const db = new DatabaseSync(join(state, 'library.db'), { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT retired FROM library_roots WHERE root_id=?').get(other.rootId)?.retired, retained ? 0 : 1);
      assert.equal(db.prepare('SELECT display_name FROM library_grants WHERE grant_id=?').get(stable.grantId)?.display_name, stable.displayName);
      assert.equal(db.prepare('SELECT 1 FROM library_operations WHERE operation_id=?').get(key), undefined);
      if (direct) assert.equal(db.prepare('SELECT 1 FROM library_grants WHERE grant_id=?').get(direct.grantId), undefined);
    } finally { db.close(); }
    assert.equal((await get(roots)).roots.some((r: { rootId: string }) => r.rootId === other.rootId), retained);
    if (direct) await v1('index&sourceId=' + direct.sourceId, 404);
    if (mode === 'static') assert.equal((await v1()).sources[1].path, other.path);
  });
}

test('v1 scan retires a substituted source root between authorization views', async t => {
  const { other, policy, create, path, mkdir, v1, get, state } = await fixture(t);
  policy([other]);
  const source = await create(other.path);
  const generation = manuscriptIdentity.generation;
  let staticReads = 0;
  let replaced = false;
  let restored = false;
  const probe = t.mock.method(manuscriptIdentity, 'generation', (fd: number) => {
    const name = readlinkSync('/proc/self/fd/' + fd);
    if (name === path('旧源')) staticReads++;
    // Last workspace check of the initial synchronous authorization view.
    if (name === path('') && staticReads === 2 && !replaced) {
      renameSync(path(other.path), path('original'));
      mkdir(other.path);
      replaced = true;
    } else if (name === path(other.path) && replaced && !restored) {
      rmSync(path(other.path), { recursive: true });
      renameSync(path('original'), path(other.path));
      restored = true;
    }
    return generation(fd);
  });
  try { await v1('index&sourceId=' + source.sourceId, 403); }
  finally { probe.mock.restore(); }
  assert.ok(restored);
  const db = new DatabaseSync(join(state, 'library.db'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT retired FROM library_roots WHERE root_id=?').get(other.rootId)?.retired, 1);
  } finally { db.close(); }
  await get(roots, { status: 403 });
  await v1('index&sourceId=' + source.sourceId, 404);
});

test('later I/O failure preserves an earlier root mismatch and leaves the unverified root alone', async t => {
  const { root, other, path, mkdir, policy, get, create, v1 } = await fixture(t);
  policy([other, root]);
  const source = await create(other.path);
  const sibling = await create(root.path + '/冬');
  renameSync(path(other.path), path('original'));
  mkdir(other.path);
  const generation = manuscriptIdentity.generation;
  const probe = t.mock.method(manuscriptIdentity, 'generation', (fd: number) => {
    if (readlinkSync('/proc/self/fd/' + fd) === path(root.path)) throw new Error('temporary failure');
    return generation(fd);
  });
  try { await get(roots, { status: 503 }); }
  finally { probe.mock.restore(); }
  rmSync(path(other.path), { recursive: true });
  renameSync(path('original'), path(other.path));
  await v1('index&sourceId=' + source.sourceId, 404);
  assert.equal((await v1('index&sourceId=' + sibling.sourceId)).documents.length, 1);
  assert.deepEqual((await get(roots)).roots.map((item: { rootId: string }) => item.rootId), [root.rootId]);
});

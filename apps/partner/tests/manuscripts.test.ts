import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { fstatSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { loadConfig, manuscriptAccess } from '../runtime/config.ts';
import { createWebServer } from '../runtime/server.ts';
import { inspect, manuscriptIdentity } from '../runtime/manuscript-files.ts';
import type { Partner } from '../runtime/partner.ts';
import type { AuthStore } from '../runtime/auth.ts';

type Doc = { id: string; path: string; revision: string };
const token = /^[\w-]{1,128}$/u;
const session = 'sessionId=test-1';
const sources = 'sources?' + session;
const index = (id: string) => 'index?' + session + '&sourceId=' + id;
const read = (source: string, doc: Doc) =>
  `read?${session}&sourceId=${source}&documentId=${doc.id}&revision=${doc.revision}`;

async function fixture(t: TestContext, unavailable = false) {
  const dir = mkdtempSync('/tmp/ms-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'home');
  mkdirSync(workspace);
  let real = true;
  if (unavailable) {
    t.mock.method(manuscriptIdentity, 'generation', () => { throw new Error('private failure'); });
  } else {
    try { inspect(workspace); }
    catch {
      // CI overlayfs may lack export handles. Keep the real openat2 boundary,
      // exercise HTTP behavior with a test-only generation, and report the gap.
      real = false;
      t.diagnostic('No native generation handles on this test mount. Using synthetic identities.');
      t.mock.method(manuscriptIdentity, 'generation', (fd: number) => Buffer.from(String(fstatSync(fd).ino)));
      inspect(workspace);
    }
  }
  const state = {
    paths: [] as string[], signedIn: true, expireDuringVerify: false, session: 'test-1', signal: new AbortController(),
    beforeReturn: undefined as (() => void) | undefined, beforeSend: undefined as (() => void) | undefined, calls: 0,
  };
  const partner = {
    historySession: () => state.session, historySignal: () => state.signal.signal, close() {},
  } as unknown as Partner;
  const auth = {
    authorize: () => {
      if (state.calls === 2 && state.beforeSend) {
        const run = state.beforeSend;
        state.beforeSend = undefined;
        run();
      }
      return state.signedIn;
    },
    sameOrigin: () => false,
    close() {},
  } as unknown as AuthStore;
  async function serve(access?: ReturnType<typeof manuscriptAccess>) {
    const app = createWebServer(partner, dir, { auth, manuscripts: { workspace, sources: async () => {
      if (++state.calls === 2) state.beforeReturn?.();
      return access ? access.sources() : { paths: state.paths, current: () => {
        if (state.expireDuringVerify) state.signedIn = false;
        return true;
      } };
    } } });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    t.after(() => app.close());
    const address = app.server.address();
    assert.ok(address && typeof address !== 'string');
    return {
      close: app.close,
      async get(route: string, status = 200, options: RequestInit = {}) {
        state.calls = 0;
        const response = await fetch(`http://127.0.0.1:${address.port}/api/manuscripts/${route}`, { redirect: 'error', ...options });
        assert.equal(response.status, status, route.split('?')[0]);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const text = await response.text();
        if (options.method === 'HEAD') return assert.equal(text, '');
        assert.ok(Buffer.byteLength(text) <= 4 * 1024 * 1024);
        if (status === 200) assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
        else {
          assert.doesNotMatch(text, /private|test-1|secret|\/tmp|文稿|sourceId/u);
          assert.deepEqual(Object.keys(JSON.parse(text)), ['error']);
        }
        return JSON.parse(text);
      },
    };
  }
  const path = (p: string) => join(workspace, p);
  const mkdir = (p: string) => mkdirSync(path(p), { recursive: true });
  const write = (p: string, data: string | Buffer) => writeFileSync(path(p), data);
  return { ...await serve(), serve, state, mkdir, write, path, real, workspace, dir };
}

test('unsupported generation fails closed only when enabled, auth and strict query precede filesystem access', async t => {
  const { get, state, mkdir } = await fixture(t, true);
  await get(sources, 404);
  mkdir('文稿');
  state.paths = ['文稿'];
  await get(sources, 503);
  for (const query of ['sources', 'sources?sessionId=', sources + '&path=private', sources + '&' + session,
    index(''), index('a%2Fb'), index('a'.repeat(129)), index('é'), index('x') + '&sourceId=x',
    'read?' + session + '&sourceId=x&documentId=y', 'read?' + session + '&sourceId=x&documentId=y&revision=!',
  ]) await get(query, 400);
  await get(sources, 403, { headers: { origin: 'https://other.invalid' } });
  await get(sources, 403, { headers: { 'sec-fetch-site': 'cross-site' } });
  await get(sources, 405, { method: 'HEAD' });
  await get('sources?sessionId=other', 403);
  state.signedIn = false;
  await get(sources, 401);
  assert.equal(state.calls, 0);
});

test('explicit roots, recursive eligibility, nested revocation, natural order and exact JSON', async t => {
  const { state, get, mkdir, write } = await fixture(t);
  const nested = '文稿/第二 部/上';
  mkdir(nested);
  mkdir('Collection 2');
  mkdir('文稿/.hidden');
  write('文稿/.hidden/skip.md', 'secret');
  for (const name of ['.draft.md', 'ignore.pdf', '10.TXT', '2.md', '第二 部/上/页.Md']) write('文稿/' + name, '正文\n');
  write('文稿/empty.txt', '');
  write('文稿/spaces.md', '\t \n　');
  await get(sources, 404);
  state.paths = ['文稿', nested, 'Collection 2'];
  const list = await get(sources);
  const [parent, child, empty] = list.sources.map((s: Doc) => s.id);
  assert.equal(new Set([parent, child, empty]).size, 3);
  assert.deepEqual(list, { version: 1, sources: state.paths.map((path, i) => ({ id: [parent, child, empty][i], path })) });
  assert.deepEqual(await get(index(empty)), { version: 1, sourceId: empty, documents: [] });
  const data = await get(index(parent));
  const docs: Doc[] = data.documents;
  assert.deepEqual(data, { version: 1, sourceId: parent, documents: ['2.md', '10.TXT', '第二 部/上/页.Md'].map((path, i) =>
    ({ path, id: docs[i].id, revision: docs[i].revision })) });
  assert.equal(new Set(docs.map(d => d.id)).size, 3);
  for (const id of [parent, child, empty, ...docs.flatMap(d => [d.id, d.revision])]) assert.match(id, token);
  const doc = (await get(index(child))).documents[0];
  assert.equal(doc.path, '页.Md');
  await get(read(parent, doc), 404);
  assert.deepEqual(await get(read(child, doc)), { version: 1, sourceId: child, documentId: doc.id, revision: doc.revision, body: '正文\n' });
  state.paths = ['文稿'];
  await get(index(child), 404);
  await get(read(child, doc), 404);
  await get(read(parent, docs[2]));
  state.session = 'test-2';
  await get(read(parent, docs[2]), 403);
  await get(index(parent).replace('test-1', 'test-2'), 404);
  state.session = 'test-1';
  state.paths = [];
  for (const route of [sources, index(parent), read(parent, docs[2])]) await get(route, 404);
});

test('rename, restart, in-place revisions, replacement and rapid recreation', async t => {
  const { state, get, serve, close, mkdir, write, path, real } = await fixture(t);
  mkdir('old'); state.paths = ['old'];
  write('old/a.md', 'original');
  const source = (await get(sources)).sources[0].id;
  const doc = (await get(index(source))).documents[0];
  renameSync(path('old'), path('new'));
  renameSync(path('new/a.md'), path('new/b.txt'));
  state.paths = ['new'];
  await get(read(source, doc));
  await close();
  const restarted = await serve();
  assert.equal((await restarted.get(sources)).sources[0].id, source);
  await restarted.get(read(source, doc));
  write('new/b.txt', 'secret revised');
  await restarted.get(read(source, doc), 409);
  const revised = (await restarted.get(index(source))).documents[0];
  assert.equal(revised.id, doc.id);
  assert.notEqual(revised.revision, doc.revision);
  write('new/c', 'secret revised');
  renameSync(path('new/c'), path('new/b.txt'));
  await restarted.get(read(source, revised), 404);
  if (real) {
    const seen = new Set([doc.id]);
    for (let i = 0; i < 32; i++) {
      unlinkSync(path('new/b.txt'));
      write('new/b.txt', 'secret revised');
      const id = (await restarted.get(index(source))).documents[0].id;
      assert.ok(!seen.has(id));
      seen.add(id);
    }
  }
  rmSync(path('new'), { recursive: true });
  mkdir('new');
  if (real) assert.notEqual((await restarted.get(sources)).sources[0].id, source);
});

for (const old of ['a.md', 'one/a.md']) {
  test(`read follows the document after a change of type at cached path ${old}`, async t => {
    const { state, get, mkdir, write, path } = await fixture(t);
    state.paths = ['root'];
    mkdir('root/one');
    write('root/' + old, 'original text');
    const source = (await get(sources)).sources[0].id;
    const [doc] = (await get(index(source))).documents;
    renameSync(path('root/' + old), path('root/moved.txt'));
    if (old === 'a.md') mkdir('root/a.md');
    else {
      rmSync(path('root/one'), { recursive: true });
      write('root/one', 'unrelated');
    }
    assert.equal((await get(read(source, doc))).body, 'original text');
    write('root/moved.txt', 'revised');
    await get(read(source, doc), 409);
  });
}

test('failures never disclose contents or become empty lists, links cannot escape the grant', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const { state, get, mkdir, write, path } = await fixture(t);
  mkdir('文稿');
  write('private.txt', 'secret');
  write('文稿/good.md', 'sample');
  for (const invalid of ['.', '..', '/private', 'x//y', '文稿/', '.private', 'x/../y', 'x\\y', 'x:y', 'x\ny', 'x\u0080y']) {
    state.paths = [invalid];
    await get(sources, 403);
  }
  state.paths = ['文稿', '文稿'];
  await get(sources, 503);
  state.paths = ['missing'];
  await get(sources, 503);
  symlinkSync(path('文稿'), path('alias'));
  state.paths = ['alias'];
  await get(sources, 403);
  state.paths = ['文稿'];
  const id = (await get(sources)).sources[0].id;
  const doc = (await get(index(id))).documents[0];
  linkSync(path('文稿/good.md'), path('copy.md'));
  await get(read(id, doc), 403);
  await get(index(id), 403);
  unlinkSync(path('copy.md'));
  symlinkSync(path('private.txt'), path('文稿/link.txt'));
  await get(index(id), 403);
  unlinkSync(path('文稿/link.txt'));
  symlinkSync(path('..'), path('文稿/loop'));
  await get(index(id), 403);
  unlinkSync(path('文稿/loop'));
  write('文稿/invalid.md', Buffer.from([0xff]));
  await get(index(id), 503);
  unlinkSync(path('文稿/invalid.md'));
  write('文稿/bad:name.md', 'secret');
  await get(index(id), 403);
  await get(sources + '&private=secret', 400);
  assert.equal(log.mock.callCount(), 0);
});

test('recheck grants, login, session and directory/file bindings at delivery', async t => {
  const { state, get, mkdir, write, path, workspace } = await fixture(t);
  mkdir('文稿/卷');
  write('文稿/卷/good.txt', 'secret');
  state.paths = ['文稿'];
  const id = (await get(sources)).sources[0].id;
  const doc = (await get(index(id))).documents[0];
  for (const route of [sources, index(id), read(id, doc)]) {
    state.beforeReturn = () => { state.paths = []; };
    await get(route, 404);
    state.paths = ['文稿'];
    state.beforeReturn = () => { state.signedIn = false; };
    await get(route, 401);
    state.signedIn = true;
    state.beforeReturn = () => { state.signal.abort(); };
    await get(route, 403);
    state.signal = new AbortController();
    state.beforeReturn = () => { renameSync(path('文稿'), path('old')); mkdir('文稿'); };
    await get(route, 403);
    rmSync(path('文稿'), { recursive: true });
    renameSync(path('old'), path('文稿'));
  }
  state.beforeReturn = undefined;
  state.beforeSend = () => { renameSync(path('文稿'), path('old')); mkdir('文稿'); };
  await get(read(id, doc), 403);
  state.beforeSend = undefined;
  rmSync(path('文稿'), { recursive: true });
  renameSync(path('old'), path('文稿'));
  state.beforeReturn = () => { renameSync(path('文稿/卷'), path('elsewhere')); mkdir('文稿/卷'); };
  await get(read(id, doc), 503);
  state.beforeReturn = () => { renameSync(workspace, workspace + '-old'); mkdir('文稿'); };
  await get(sources, 403);
  state.beforeReturn = undefined;
  await get(sources, 503);
});

test('login expiry during final verification blocks every response', async t => {
  const { state, get, mkdir, write } = await fixture(t);
  state.paths = ['文稿'];
  mkdir('文稿');
  write('文稿/a.md', 'secret');
  const id = (await get(sources)).sources[0].id;
  const [doc] = (await get(index(id))).documents;
  state.expireDuringVerify = true;
  for (const route of [sources, index(id), read(id, doc)]) {
    await t.test(route.split('?')[0], async () => {
      state.signedIn = true;
      await get(route, 401);
    });
  }
});

test('scan budget counts directories and candidates together and rejects overflow in full', async t => {
  const { state, get, mkdir, write } = await fixture(t);
  state.paths = ['root'];
  for (let i = 0; i < 8191; i++) mkdir('root/' + i);
  write('root/a.md', 'secret');
  const id = (await get(sources)).sources[0].id;
  assert.equal((await get(index(id))).documents.length, 1);
  write('root/blank.txt', '');
  await get(index(id), 413);
});

test('source, path, UTF-8 body, document and serialized JSON bounds reject the entire result', async t => {
  const { state, get, mkdir, write, path } = await fixture(t);
  state.paths = Array.from({ length: 128 }, (_, i) => 'root' + i);
  state.paths.forEach(mkdir);
  assert.equal((await get(sources)).sources.length, 128);
  state.paths.push('extra');
  await get(sources, 413);
  state.paths = ['x'.repeat(513)];
  await get(sources, 413);
  state.paths = ['root0'];
  const id = (await get(sources)).sources[0].id;
  const body = '文'.repeat(174762) + 'xy';
  write('root0/a.txt', body);
  const doc = (await get(index(id))).documents[0];
  assert.equal((await get(read(id, doc))).body, body);
  write('root0/a.txt', body + 'z');
  await get(index(id), 413);
  await get(read(id, doc), 413);
  unlinkSync(path('root0/a.txt'));
  mkdir('root0/s');
  for (let i = 0; i < 2000; i++) write('root0/s/' + String(i).padStart(4, '0') + '.md', 'x');
  assert.equal((await get(index(id))).documents.length, 2000);
  write('root0/extra.md', 'x');
  await get(index(id), 413);
  unlinkSync(path('root0/extra.md'));
  const prefix = ('🌳'.repeat(62) + '/').repeat(7);
  mkdir('root0/' + prefix);
  const deep = 'root0/' + prefix + '🌳'.repeat(63);
  renameSync(path('root0/s'), path(deep));
  await get(index(id), 413);
  rmSync(path(deep), { recursive: true });
  mkdir(deep);
  write(deep + '/0000.md', 'sample');
  await get(index(id));
  write(deep + '/00000.md', 'sample');
  await get(index(id), 413);
});

test('one running Partner reloads only live offline grants from TOML and rejects stale snapshots', async t => {
  const { dir, mkdir, write, serve, close, state } = await fixture(t);
  await close();
  const file = join(dir, 'partner.toml');
  const base = 'name="Example"\nworkspace="home"\nprompts.persona="persona.md"\n';
  const configure = (paths?: string[]) => writeFileSync(file, base + (paths
    ? '[manuscripts]\noffline_sources = ' + JSON.stringify(paths) + '\n' : ''));
  configure();
  const config = await loadConfig(file);
  assert.equal(config.manuscripts, undefined);
  const { get } = await serve(manuscriptAccess(config));
  const parent = '纸城', child = '纸城/夜航', other = 'Archive/Vol 2';
  mkdir(child); mkdir(other);
  write(child + '/页.md', 'one');
  write(other + '/page.txt', 'two');
  await get(sources, 404);
  configure([parent, child, other]);
  assert.deepEqual((await loadConfig(file)).manuscripts?.offline_sources, [parent, child, other]);
  const [a, b, c] = (await get(sources)).sources;
  assert.deepEqual([a.path, b.path, c.path], [parent, child, other]);
  const first = (await get(index(a.id))).documents[0];
  const nested = (await get(index(b.id))).documents[0];
  const second = (await get(index(c.id))).documents[0];
  assert.equal((await get(read(b.id, nested))).body, 'one');
  configure([parent]);
  await get(index(b.id), 404);
  await get(read(b.id, nested), 404);
  assert.equal((await get(read(a.id, first))).body, 'one');
  const moved = 'Archive/新 卷';
  renameSync(join(dir, 'home', other), join(dir, 'home', moved));
  configure([moved]);
  assert.deepEqual((await get(sources)).sources, [{ ...c, path: moved }]);
  await get(read(a.id, first), 404);
  assert.equal((await get(read(c.id, second))).body, 'two');
  for (const route of [sources, index(c.id), read(c.id, second)]) {
    configure([moved]);
    state.beforeReturn = () => configure([]);
    await get(route, 404);
    state.beforeReturn = undefined;
    configure([moved]);
    state.beforeSend = () => configure(['Archive/旧 卷']);
    await get(route, 403);
    state.beforeSend = undefined;
  }
  for (const disabled of [[], undefined]) {
    configure(disabled);
    for (const route of [sources, index(c.id), read(c.id, second)]) await get(route, 404);
  }
  for (const invalid of ['offline_sources=["private"', 'offline_sources="private"', '"private"=1']) {
    writeFileSync(file, base + '[manuscripts]\n' + invalid);
    await assert.rejects(loadConfig(file), error => !String(error).includes('private'));
    await get(sources, 503);
    await get(read(c.id, second), 503);
  }
  writeFileSync(file, base.replace('"home"', '"different"') + '[manuscripts]\noffline_sources=["纸城"]');
  await get(sources, 503);
  await get(index(a.id), 503);
  unlinkSync(file);
  await get(sources, 503);
  configure([moved]);
  await get(read(c.id, second));
});

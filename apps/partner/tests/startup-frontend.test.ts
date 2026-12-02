import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as connectTcp } from 'node:net';
import { copyFile, mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { prepareFrontend, runFrontendCommand } from '../runtime/startup-frontend.ts';
import { authMarkerHash, authMarkerPath } from '../runtime/frontend-contract.ts';
import { loadConfig } from '../runtime/config.ts';

const one = '1'.repeat(40); const two = '2'.repeat(40); const three = '3'.repeat(40);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const contracts = { 'dist/index.js': digest('contract'), [authMarkerPath]: authMarkerHash };
const notices = ['lamplit-app-Apache-2.0.txt', 'lamplit-app-IMPORTS.md', 'NotoSansSC-OFL-1.1.txt'];

async function makeFrontendArchive(root: string, revision: string): Promise<string> {
  const source = join(root, 'source');
  await mkdir(join(source, 'browser'), { recursive: true });
  await mkdir(join(source, 'contracts/dist'), { recursive: true });
  await mkdir(join(source, 'licenses'), { recursive: true });
  await writeFile(join(source, 'browser/index.html'), 'browser');
  await writeFile(join(source, 'contracts/dist/index.js'), 'contract');
  await writeFile(join(source, 'contracts', authMarkerPath), 'export const CFL_BROWSER_HOST_AUTH_PROTOCOL = "better-auth";\n');
  const licenses: Record<string, string> = {};
  for (const name of notices) { await writeFile(join(source, 'licenses', name), 'license'); licenses[name] = digest('license'); }
  await writeFile(join(source, 'manifest.json'), JSON.stringify({ revision, browser: { 'index.html': digest('browser') }, contracts, licenses }));
  const archive = join(root, 'fixture.tar.gz');
  execFileSync('tar', ['--format=ustar', '-czf', archive, '-C', source, 'manifest.json', 'browser', 'contracts', 'licenses']);
  return archive;
}

test('startup downloads and verifies the selected App, reuses cache offline, and rejects unsafe or incompatible archives', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-frontend-test-'));
  const cache = join(root, 'cache'); let latest = one; let downloads = 0; let fail = '';
  const npmrc = join(root, 'npmrc');
  await writeFile(npmrc, '//code.sfang.space/api/packages/LamplitIsles/npm/:_authToken=synthetic-token\n');
  const buildArchive = async (revision: string, cwd: string) => {
    const archive = join(cwd, 'built.tar.gz');
    const source = join(cwd, 'fixture');
    await mkdir(join(source, 'browser/assets'), { recursive: true });
    await mkdir(join(source, 'contracts/dist'), { recursive: true });
    await mkdir(join(source, 'licenses'), { recursive: true });
    const contract = fail === 'contracts' || fail === 'new-incompatible' ? 'changed' : 'contract';
    const marker = fail === 'marker' ? 'wrong' : 'export const CFL_BROWSER_HOST_AUTH_PROTOCOL = "better-auth";\n';
    await writeFile(join(source, 'browser/index.html'), revision);
    await writeFile(join(source, 'browser/assets/app.js'), `asset ${revision}`);
    await writeFile(join(source, 'contracts/dist/index.js'), contract);
    await writeFile(join(source, 'contracts', authMarkerPath), marker);
    const licenses: Record<string, string> = {};
    for (const notice of notices) {
      if (fail === `missing:${notice}` || fail === 'no-notices') continue;
      await writeFile(join(source, 'licenses', notice), 'license'); licenses[notice] = digest('license');
    }
    await writeFile(join(source, 'manifest.json'), JSON.stringify({ revision: fail === 'revision' ? one : revision, browser: { 'index.html': digest(fail === 'integrity' ? 'wrong' : revision), 'assets/app.js': digest(`asset ${revision}`) }, contracts: { 'dist/index.js': digest(contract), [authMarkerPath]: digest(marker) }, licenses }));
    if (fail === 'link') await symlink('../../escape', join(source, 'browser/link'));
    const transform = fail === 'traversal' ? ['--transform=s,^browser/index.html$,../escape,'] : [];
    execFileSync('tar', ['--format=ustar', ...transform, '-czf', archive, '-C', source, 'manifest.json', 'browser', 'contracts', 'licenses']);
    return archive;
  };
  const execute = async (command: string, args: string[], cwd: string, _home: string, _timeout: number, input?: string) => {
    assert.equal(command, 'curl');
    assert.match(input ?? '', /^header = "Authorization: token synthetic-token"\n$/u);
    assert.equal(args.includes('--location'), false);
    assert.equal(args.includes('--disable'), true);
    assert.equal(args.join(' ').includes('synthetic-token'), false);
    const url = args.at(-1)!; const output = args[args.indexOf('--output') + 1]!;
    assert.ok(url.startsWith('https://code.sfang.space/'));
    if (['302', '401', '404'].includes(fail)) return fail;
    if (url.includes('/api/v1/packages/LamplitIsles?')) {
      if (fail === 'resolve') throw new Error('offline');
      if (fail === 'json') { await writeFile(output, '{'); return '200'; }
      if (fail === 'pagination' && new URL(url).searchParams.get('page') === '1') {
        await writeFile(output, JSON.stringify(Array.from({ length: 50 }, (_, i) => ({ type: 'generic', name: `other-${i}` })))); return '200';
      }
      const version = fail === 'missing-id' ? 'bad' : latest;
      const older = { type: 'generic', name: 'lamplit-app', version, created_at: '2026-01-01T00:00:00Z' };
      const newest = { ...older, version: three, created_at: '2026-01-02T00:00:00Z' };
      await writeFile(output, JSON.stringify(['contracts-only', 'new-incompatible', 'empty-files', 'wrong-file', 'malformed-file', 'mixed-files'].includes(fail) ? [older, newest] : [older]));
      return '200';
    }
    const revision = /\/generic\/lamplit-app\/([a-f0-9]{40})\//u.exec(url)?.[1];
    assert.ok(revision);
    if (url.endsWith('/files')) {
      if (fail === 'contracts-only' && revision === three) { await writeFile(output, JSON.stringify([{ name: `lamplit-contracts-${revision}.tar.gz` }])); return '200'; }
      if (fail === 'mixed-files' && revision === three) { await writeFile(output, JSON.stringify([{ name: `lamplit-contracts-${revision}.tar.gz` }, { name: 'unexpected.tar.gz' }])); return '200'; }
      if (revision === three && ['empty-files', 'wrong-file', 'malformed-file'].includes(fail)) {
        await writeFile(output, JSON.stringify(fail === 'empty-files' ? [] : fail === 'wrong-file' ? [{ name: 'unrelated.tar.gz' }] : [{ name: 42 }]));
        return '200';
      }
      const archive = await buildArchive(revision, cwd);
      const sha256 = createHash('sha256').update(await readFile(archive)).digest('hex');
      await writeFile(output, JSON.stringify([{ name: `lamplit-app-${revision}.tar.gz`, sha256: fail === 'missing-digest' ? undefined : fail === 'digest' ? '0'.repeat(64) : sha256 }]));
      return '200';
    }
    downloads++;
    assert.equal(url, `https://code.sfang.space/api/packages/LamplitIsles/generic/lamplit-app/${revision}/lamplit-app-${revision}.tar.gz`);
    if (fail === 'download') return '404';
    if (fail === 'corrupt') { await writeFile(output, 'not gzip'); return '200'; }
    await copyFile(join(cwd, 'built.tar.gz'), output);
    return '200';
  };
  const opts = { cache, execute, npmrc, expectedContracts: contracts };
  try {
    const first = await prepareFrontend('latest', import.meta.url, opts);
    assert.equal(await readFile(join(first, 'index.html'), 'utf8'), one);
    assert.equal(await prepareFrontend(one, import.meta.url, opts), first);
    assert.equal(downloads, 1);
    const vendor = join(root, 'package/vendor');
    await mkdir(join(vendor, 'runtime'), { recursive: true });
    await writeFile(join(vendor, 'source.json'), JSON.stringify({ contracts }));
    assert.equal(await prepareFrontend(one, pathToFileURL(join(vendor, 'runtime/cli.mjs')).href, { cache, execute, npmrc }), first);
    const sourceRoot = join(root, 'checkout');
    await mkdir(join(sourceRoot, '.generated/shared-app'), { recursive: true });
    await writeFile(join(sourceRoot, '.generated/shared-app/source.json'), JSON.stringify({ contracts }));
    assert.equal(await prepareFrontend(one, pathToFileURL(join(sourceRoot, 'apps/partner/runtime/cli.ts')).href, { cache, execute, npmrc }), first);
    latest = two;
    const second = await prepareFrontend('latest', import.meta.url, opts);
    assert.equal(await readFile(join(second, 'index.html'), 'utf8'), two);
    fail = 'contracts-only'; assert.equal(await prepareFrontend('latest', import.meta.url, opts), second);
    await assert.rejects(prepareFrontend(three, import.meta.url, opts), /browser archive is not published/);
    for (const invalid of ['empty-files', 'wrong-file', 'malformed-file', 'mixed-files']) {
      fail = invalid;
      await assert.rejects(prepareFrontend('latest', import.meta.url, opts), /Invalid App package file metadata/);
      await assert.rejects(prepareFrontend(three, import.meta.url, opts), /Invalid App package file metadata/);
    }
    fail = 'pagination'; assert.equal(await prepareFrontend('latest', import.meta.url, opts), second);
    fail = 'resolve'; await assert.rejects(prepareFrontend('latest', import.meta.url, opts), /request failed/);
    assert.equal(await prepareFrontend(one, import.meta.url, opts), first);
    for (const failure of ['json', 'missing-id']) {
      fail = failure; await assert.rejects(prepareFrontend('latest', import.meta.url, opts));
    }
    fail = ''; latest = 'A'.repeat(40);
    await assert.rejects(prepareFrontend('latest', import.meta.url, opts), /No published App browser archive/);
    latest = three; fail = 'download';
    await assert.rejects(prepareFrontend('latest', import.meta.url, opts), /HTTP 404/);
    assert.equal((await readdir(cache)).includes(three), false);
    latest = two; fail = 'new-incompatible';
    await assert.rejects(prepareFrontend('latest', import.meta.url, opts), /contracts differ/);
    for (const status of ['302', '401', '404']) {
      fail = status; await assert.rejects(prepareFrontend('latest', import.meta.url, opts), new RegExp(`HTTP ${status}`));
    }
    latest = three;
    for (const invalid of ['main', 'a'.repeat(39), 'A'.repeat(40)]) await assert.rejects(prepareFrontend(invalid, import.meta.url, opts), /full lowercase commit SHA/);
    for (const [failure, pattern] of [['download', /HTTP 404/], ['digest', /SHA-256 mismatch/], ['missing-digest', /Invalid SHA-256 metadata/], ['corrupt', /SHA-256 mismatch/], ['revision', /invalid revision/], ['integrity', /browser integrity mismatch/], ['contracts', /contracts differ/], ['marker', /protocol marker/i], ['link', /Unsupported frontend archive entry/], ['traversal', /Unsafe frontend archive path/]] as const) {
      fail = failure; await assert.rejects(prepareFrontend(three, import.meta.url, opts), pattern);
    }
    for (const missing of ['no-notices', ...notices.map(notice => `missing:${notice}`)]) {
      fail = missing; await assert.rejects(prepareFrontend(three, import.meta.url, opts), /required license notice missing/);
      assert.equal((await readdir(cache)).includes(three), false);
    }
    assert.equal((await readdir(cache)).some(name => name.startsWith('.stage-')), false);
    await rm(npmrc);
    assert.equal(await prepareFrontend(one, import.meta.url, opts), first, 'verified fixed cache requires no credential or network');
    await assert.rejects(prepareFrontend(three, import.meta.url, opts), /credentials/);
    await writeFile(npmrc, '');
    await assert.rejects(prepareFrontend(three, import.meta.url, opts), /Missing npm App package credential/);
    await writeFile(npmrc, '//code.sfang.space/api/packages/one/npm/:_authToken=one-token\n//code.sfang.space/api/packages/two/npm/:_authToken=two-token\n');
    await assert.rejects(prepareFrontend(three, import.meta.url, opts), error => /Conflicting npm App package credentials/.test(String(error)) && !String(error).includes('one-token') && !String(error).includes('two-token'));
    fail = ''; latest = two;
    await writeFile(npmrc, '//code.sfang.space/api/packages/other/npm/:_authToken=synthetic-token\n');
    assert.equal(await prepareFrontend('latest', import.meta.url, opts), second);
    await writeFile(npmrc, '//code.sfang.space/api/packages/one/npm/:_authToken=other-token\n//code.sfang.space/api/packages/LamplitIsles/npm/:_authToken=synthetic-token\n');
    assert.equal(await prepareFrontend('latest', import.meta.url, opts), second);
    fail = '';
    const cachedRoot = join(cache, one);
    const cachedManifestPath = join(cachedRoot, 'manifest.json');
    const cachedManifest = JSON.parse(await readFile(cachedManifestPath, 'utf8'));
    await rm(join(cachedRoot, 'licenses', notices[0]!)); delete cachedManifest.licenses[notices[0]!];
    await writeFile(cachedManifestPath, JSON.stringify(cachedManifest));
    await assert.rejects(prepareFrontend(one, import.meta.url, opts), /required license notice missing/);
    await writeFile(join(cachedRoot, 'licenses', notices[0]!), 'license'); cachedManifest.licenses[notices[0]!] = digest('license');
    await writeFile(cachedManifestPath, JSON.stringify(cachedManifest));
    await writeFile(join(first, 'index.html'), 'corrupt');
    await assert.rejects(prepareFrontend(one, import.meta.url, opts), /integrity mismatch/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('download subprocess environment excludes service secrets and timeout reaps the child', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-frontend-process-'));
  process.env.CFL_TEST_SECRET = 'must-not-leak';
  try {
    const output = await runFrontendCommand(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({secret: process.env.CFL_TEST_SECRET, home: process.env.HOME}))'], root, root, 3000);
    assert.deepEqual(JSON.parse(output), { home: root });
    await assert.rejects(runFrontendCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], root, root, 100), /timed out/);
  } finally { delete process.env.CFL_TEST_SECRET; await rm(root, { recursive: true, force: true }); }
});

test('cold startup uses the isolated curl process for package discovery, metadata and archive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-frontend-cold-'));
  const oldPath = process.env.PATH, oldSecret = process.env.CFL_TEST_SECRET;
  try {
    const bin = join(root, 'bin'), npmrc = join(root, 'npmrc');
    await mkdir(bin);
    const archive = await makeFrontendArchive(root, one);
    const archiveHash = createHash('sha256').update(await readFile(archive)).digest('hex');
    const requests = join(root, 'requests.jsonl'), response = join(root, 'response');
    await writeFile(response, '200');
    const script = `#!/usr/bin/env node
import { readFileSync, writeFileSync, appendFileSync, copyFileSync } from 'node:fs';
const args = process.argv.slice(2), input = readFileSync(0, 'utf8');
if (input !== 'header = "Authorization: token fixture-token"\\n' || args.includes('--location') || args.join(' ').includes('fixture-token') || process.env.CFL_TEST_SECRET) process.exit(21);
const url = args.at(-1), out = args[args.indexOf('--output') + 1];
if (!url.startsWith('https://code.sfang.space/')) process.exit(22);
appendFileSync(${JSON.stringify(requests)}, JSON.stringify({url, args}) + '\\n');
const status = readFileSync(${JSON.stringify(response)}, 'utf8');
if (status !== '200') { writeFileSync(out, 'unavailable'); process.stdout.write(status); process.exit(0); }
if (url.includes('/api/v1/packages/LamplitIsles?')) writeFileSync(out, JSON.stringify([{type:'generic',name:'lamplit-app',version:${JSON.stringify(one)},created_at:'2026-01-01T00:00:00Z'}]));
else if (url.endsWith('/files')) writeFileSync(out, JSON.stringify([{name:${JSON.stringify(`lamplit-app-${one}.tar.gz`)},sha256:${JSON.stringify(archiveHash)}}]));
else copyFileSync(${JSON.stringify(archive)}, out);
process.stdout.write('200');`;
    await writeFile(join(bin, 'curl'), script, { mode: 0o755 });
    await writeFile(npmrc, '//code.sfang.space/api/packages/other/npm/:_authToken=fixture-token\n');
    process.env.PATH = `${bin}:${oldPath}`; process.env.CFL_TEST_SECRET = 'do-not-forward';
    const cache = join(root, 'cache');
    const result = await prepareFrontend('latest', import.meta.url, { cache, npmrc, expectedContracts: contracts });
    assert.equal(await readFile(join(result, 'index.html'), 'utf8'), 'browser');
    const entries = (await readFile(requests, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { url: string; args: string[] });
    assert.equal(entries.length, 3);
    assert.match(entries[0]!.url, /\/api\/v1\/packages\/LamplitIsles\?/u);
    assert.match(entries[1]!.url, /\/files$/u);
    assert.match(entries[2]!.url, /\/api\/packages\/LamplitIsles\/generic\//u);
    assert.ok(entries.every(entry => !entry.args.join(' ').includes('fixture-token')));
    for (const status of ['302', '401', '404']) {
      await writeFile(response, status);
      await assert.rejects(prepareFrontend('latest', import.meta.url, { cache, npmrc, expectedContracts: contracts }), new RegExp(`HTTP ${status}`));
    }
    await rm(npmrc);
    assert.equal(await prepareFrontend(one, import.meta.url, { cache, npmrc, expectedContracts: contracts }), result);
    assert.equal((await readFile(requests, 'utf8')).trim().split('\n').length, 6);
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldSecret === undefined) delete process.env.CFL_TEST_SECRET; else process.env.CFL_TEST_SECRET = oldSecret;
    await rm(root, { recursive: true, force: true });
  }
});

test('real curl confines package credentials and rejects cross-origin redirects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-frontend-proxy-'));
  const keys = ['HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS'] as const;
  const old = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const sockets = new Set<import('node:stream').Duplex>();
  const paths: string[] = [], tunnels: string[] = [];
  let authenticated = true, status = 200, faultAt: 'listing' | 'archive' = 'listing';
  let origin: ReturnType<typeof createHttpsServer> | undefined, proxy: ReturnType<typeof createHttpServer> | undefined;
  try {
    const archive = await makeFrontendArchive(root, one), bytes = await readFile(archive);
    const archiveHash = createHash('sha256').update(bytes).digest('hex');
    const cert = join(root, 'cert.pem'), key = join(root, 'key.pem'), npmrc = join(root, 'npmrc');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=code.sfang.space', '-addext', 'subjectAltName=DNS:code.sfang.space', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    await writeFile(npmrc, '//code.sfang.space/api/packages/LamplitIsles/npm/:_authToken=fixture-token\n');
    origin = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, (request, response) => {
      paths.push(request.url ?? ''); authenticated &&= request.headers.authorization === 'token fixture-token';
      const fault = status !== 200 && (faultAt === 'listing' || request.url?.startsWith('/api/packages/'));
      if (fault && status === 302) { response.writeHead(302, { location: 'https://elsewhere.invalid/stolen' }).end(); return; }
      if (fault) { response.writeHead(status).end(); return; }
      if (request.url?.startsWith('/api/v1/packages/LamplitIsles?')) response.end(JSON.stringify([{ type: 'generic', name: 'lamplit-app', version: one, created_at: '2026-01-01T00:00:00Z' }]));
      else if (request.url?.endsWith('/files')) response.end(JSON.stringify([{ name: `lamplit-app-${one}.tar.gz`, sha256: archiveHash }]));
      else response.end(bytes);
    });
    origin.listen(0, '127.0.0.1'); await once(origin, 'listening');
    const port = (origin.address() as { port: number }).port;
    proxy = createHttpServer();
    proxy.on('connect', (request, socket, head) => {
      tunnels.push(request.url ?? ''); sockets.add(socket); socket.on('close', () => sockets.delete(socket));
      if (request.url !== 'code.sfang.space:443') { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
      const upstream = connectTcp(port, '127.0.0.1'); sockets.add(upstream); upstream.on('close', () => sockets.delete(upstream));
      upstream.on('error', () => socket.destroy()); socket.on('error', () => upstream.destroy());
      upstream.once('connect', () => { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head.length) upstream.write(head); socket.pipe(upstream).pipe(socket); });
    });
    proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening');
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    process.env.HTTPS_PROXY = proxyUrl; process.env.https_proxy = proxyUrl;
    process.env.NO_PROXY = ''; process.env.no_proxy = ''; process.env.SSL_CERT_FILE = cert; delete process.env.NODE_EXTRA_CA_CERTS;
    const cache = join(root, 'cache');
    const browser = await prepareFrontend('latest', import.meta.url, { cache, npmrc, expectedContracts: contracts });
    assert.equal(await readFile(join(browser, 'index.html'), 'utf8'), 'browser');
    assert.equal(paths.length, 3); assert.equal(authenticated, true);
    for (const code of [302, 401, 404]) {
      status = code;
      await assert.rejects(prepareFrontend('latest', import.meta.url, { cache, npmrc, expectedContracts: contracts }), new RegExp(`HTTP ${code}`));
    }
    status = 302; faultAt = 'archive';
    await assert.rejects(prepareFrontend('latest', import.meta.url, { cache: join(root, 'redirect-cache'), npmrc, expectedContracts: contracts }), /HTTP 302/);
    assert.equal(paths.length, 9);
    assert.equal(authenticated, true);
    assert.ok(tunnels.every(target => target === 'code.sfang.space:443'));
  } finally {
    for (const key of keys) { if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key]; }
    for (const socket of sockets) socket.destroy();
    if (proxy) await new Promise<void>(resolve => proxy!.close(() => resolve()));
    if (origin) await new Promise<void>(resolve => origin!.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('a signal between preparation steps prevents every subsequent subprocess', async () => {
  for (const stopAfter of [1, 2]) {
    const root = await mkdtemp(join(tmpdir(), 'cfl-frontend-cancel-'));
    const cache = join(root, 'cache'), npmrc = join(root, 'npmrc');
    await writeFile(npmrc, '//code.sfang.space/api/packages/LamplitIsles/npm/:_authToken=synthetic-token\n');
    const calls: string[] = [];
    const execute = async (command: string, args: string[]) => {
      calls.push(`${command} ${args.slice(0, 2).join(' ')}`);
      if (calls.length === stopAfter) process.emit(stopAfter % 2 ? 'SIGTERM' : 'SIGINT');
      if (calls.length === 1) await writeFile(args[args.indexOf('--output') + 1]!, JSON.stringify([{ type: 'generic', name: 'lamplit-app', version: one, created_at: '2026-01-01T00:00:00Z' }]));
      return '200';
    };
    try {
      await assert.rejects(prepareFrontend('latest', import.meta.url, { cache, execute, npmrc, expectedContracts: contracts }), /interrupted/);
      assert.equal(calls.length, stopAfter, `no command after step ${stopAfter}`);
      assert.deepEqual(await readdir(cache), []);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('shutdown terminates and reaps an active download child', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-frontend-shutdown-'));
  const marker = join(root, 'pid');
  const module = fileURLToPath(new URL('../runtime/startup-frontend.ts', import.meta.url));
  const build = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000)`;
  const script = `import { runFrontendCommand } from ${JSON.stringify(pathToFileURL(module).href)}; try { await runFrontendCommand(process.execPath, ['-e', ${JSON.stringify(build)}], ${JSON.stringify(root)}, ${JSON.stringify(root)}, 10000); } catch (e) { if (!String(e).includes('shutdown')) throw e; }`;
  const parent = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' });
  try {
    let pid = 0;
    for (let attempt = 0; attempt < 100 && !pid; attempt++) {
      try { pid = Number(await readFile(marker, 'utf8')); } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
    }
    assert.ok(pid, 'build child started');
    const exited = once(parent, 'exit'); parent.kill('SIGTERM');
    const [code] = await exited; assert.equal(code, 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally { parent.kill('SIGKILL'); await rm(root, { recursive: true, force: true }); }
});

test('frontend TOML accepts only latest or a full lowercase commit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-frontend-config-')); const path = join(root, 'partner.toml');
  try {
    const base = 'name = "Test"\nprompts = { persona = "persona.md" }\n';
    await writeFile(path, base); assert.equal((await loadConfig(path)).frontend, undefined);
    for (const selector of ['latest', one]) { await writeFile(path, `${base}frontend = "${selector}"\n`); assert.equal((await loadConfig(path)).frontend, selector); }
    for (const selector of ['main', 'abc', one.toUpperCase().replace('1', 'A')]) { await writeFile(path, `${base}frontend = "${selector}"\n`); await assert.rejects(loadConfig(path)); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

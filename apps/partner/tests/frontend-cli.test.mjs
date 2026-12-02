import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as connectTcp, createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { fixture, eventually } from './fixture.ts';
import { seedSmokeFrontend, smokeHtml, smokeRevision } from '../../../scripts/smoke-frontend.mjs';

test('source CLI serves selected cache by default and fails when latest is unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-frontend-cli-'));
  let f;
  try {
    f = await fixture();
    const cache = join(root, 'cache');
    await seedSmokeFrontend(cache);
    await writeFile(join(root, '.npmrc'), '//code.sfang.space/api/packages/LamplitIsles/npm/:_authToken=synthetic-token\n');
    const bin = join(root, 'bin'); await mkdir(bin);
    const curl = join(bin, 'curl');
    await writeFile(curl, `#!/bin/sh\ncat >/dev/null\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = --output ]; then output="$2"; shift 2; else url="$1"; shift; fi\ndone\ncase "$url" in\n  */files) printf '%s' '[{"name":"lamplit-app-${smokeRevision}.tar.gz","sha256":"${'0'.repeat(64)}"}]' > "$output" ;;\n  *) printf '%s' '[{"type":"generic","name":"lamplit-app","version":"${smokeRevision}","created_at":"2026-01-01T00:00:00Z"}]' > "$output" ;;\nesac\nprintf 200\n`, { mode: 0o755 });
    const reserve = createServer(); reserve.listen(0, '127.0.0.1'); await once(reserve, 'listening');
    const port = reserve.address().port; await new Promise(done => reserve.close(done));
    const marker = `CFL_SMOKE_HTTP_OK_${randomUUID()}`;
    const config = join(root, 'partner.toml');
    const base = `name = "Mica"\nprompts = { persona = ${JSON.stringify(f.config.prompts.persona)} }\nstate = ${JSON.stringify(f.directory)}\nworkspace = ${JSON.stringify(f.workspace)}\nport = ${port}\n[codex]\ncommand = ${JSON.stringify(f.config.codex.command)}\nhome = ${JSON.stringify(f.config.codex.home)}\n`;
    const start = () => spawn(process.execPath, [join(import.meta.dirname, '../runtime/cli.ts'), 'serve', config], {
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, TMPDIR: process.env.TMPDIR, XDG_CACHE_HOME: cache, ...f.appServer.env, NODE_OPTIONS: `--import=${pathToFileURL(join(import.meta.dirname, '../../../scripts/artifact-smoke-probe.mjs')).href}`, CFL_SMOKE_PROBE_PORT: String(port), CFL_SMOKE_PROBE_MARKER: marker, CFL_SMOKE_PROBE_HTML: smokeHtml }, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const killGroup = child => { try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } };
    for (const selector of ['', 'frontend = "latest"\n', `frontend = "${smokeRevision}"\n`]) {
      await writeFile(config, selector + base);
      const child = start(); const closed = once(child, 'close'); let output = ''; let errors = '';
      child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { errors += chunk; });
      try {
        await eventually(async () => { if (child.exitCode !== null || child.signalCode !== null) throw new Error(errors); return output.split('\n').includes(marker); }, 15000);
        assert.match(output, new RegExp(`Frontend App ${smokeRevision}`));
      } finally {
        child.kill('SIGTERM'); const timer = setTimeout(() => killGroup(child), 10000);
        try { const [code] = await closed; assert.equal(code, 0, errors); } finally { clearTimeout(timer); }
      }
    }
    await writeFile(curl, '#!/bin/sh\necho offline >&2\nexit 1\n', { mode: 0o755 });
    await writeFile(config, base);
    const child = start(); let errors = ''; child.stderr.on('data', chunk => { errors += chunk; });
    const timer = setTimeout(() => killGroup(child), 10000);
    try { const [code] = await once(child, 'close'); assert.notEqual(code, 0); assert.match(errors, /Frontend startup failed:.*request failed/s); }
    finally { clearTimeout(timer); }
  } finally { try { await f?.close(); } finally { await rm(root, { recursive: true, force: true }); } }
});

test('source CLI prepares cold Forgejo packages and rejects unsafe or unavailable startup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-frontend-cli-real-'));
  let f, origin, proxy;
  const sockets = new Set(), requests = [], tunnels = [];
  let mode = 'normal', authorized = true;
  const newer = '2'.repeat(40), token = 'synthetic-cli-token';
  try {
    f = await fixture();
    const seed = join(root, 'seed'); await seedSmokeFrontend(seed);
    const directory = join(seed, 'lamplitisles/codex-for-love/frontend', smokeRevision), archive = join(root, 'app.tar.gz');
    execFileSync('tar', ['--format=ustar', '-czf', archive, '-C', directory, 'manifest.json', 'browser', 'contracts', 'licenses']);
    const bytes = await readFile(archive), sha256 = createHash('sha256').update(bytes).digest('hex');
    const cert = join(root, 'cert.pem'), key = join(root, 'key.pem'), npmrc = join(root, 'npmrc');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=code.sfang.space', '-addext', 'subjectAltName=DNS:code.sfang.space', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const validNpmrc = `//code.sfang.space/api/packages/LamplitIsles/npm/:_authToken=${token}\n`;
    await writeFile(npmrc, validNpmrc);
    origin = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, (request, response) => {
      const path = request.url ?? ''; requests.push(path);
      authorized &&= request.headers.authorization === `token ${token}`;
      if (path.startsWith('/api/v1/packages/LamplitIsles?')) {
        response.end(JSON.stringify([
          { type: 'generic', name: 'lamplit-app', version: newer, created_at: '2026-02-01T00:00:00Z' },
          { type: 'generic', name: 'lamplit-app', version: smokeRevision, created_at: '2026-01-01T00:00:00Z' },
        ]));
      } else if (path.endsWith(`/${newer}/files`)) {
        response.end(JSON.stringify([{ name: mode === 'invalid' ? 'wrong.tar.gz' : `lamplit-contracts-${newer}.tar.gz` }]));
      } else if (path.endsWith(`/${smokeRevision}/files`)) {
        response.end(JSON.stringify([{ name: `lamplit-app-${smokeRevision}.tar.gz`, sha256: mode === 'checksum' ? '0'.repeat(64) : sha256 }]));
      } else if (path.endsWith(`lamplit-app-${smokeRevision}.tar.gz`)) {
        if (mode === 'redirect') response.writeHead(302, { location: 'https://elsewhere.invalid/stolen' }).end();
        else response.end(bytes);
      } else response.writeHead(404).end();
    });
    origin.listen(0, '127.0.0.1'); await once(origin, 'listening');
    const originPort = origin.address().port;
    proxy = createHttpServer();
    proxy.on('connect', (request, socket, head) => {
      tunnels.push(request.url); sockets.add(socket); socket.on('close', () => sockets.delete(socket));
      if (request.url !== 'code.sfang.space:443') { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
      const upstream = connectTcp(originPort, '127.0.0.1'); sockets.add(upstream); upstream.on('close', () => sockets.delete(upstream));
      upstream.on('error', () => socket.destroy()); socket.on('error', () => upstream.destroy());
      upstream.once('connect', () => { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head.length) upstream.write(head); socket.pipe(upstream).pipe(socket); });
    });
    proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening');
    const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
    const reserve = createServer(); reserve.listen(0, '127.0.0.1'); await once(reserve, 'listening');
    const port = reserve.address().port; await new Promise(done => reserve.close(done));
    const marker = `CFL_SMOKE_HTTP_OK_${randomUUID()}`, config = join(root, 'partner.toml');
    const base = `name = "Mica"\nprompts = { persona = ${JSON.stringify(f.config.prompts.persona)} }\nstate = ${JSON.stringify(f.directory)}\nworkspace = ${JSON.stringify(f.workspace)}\nport = ${port}\n[codex]\ncommand = ${JSON.stringify(f.config.codex.command)}\nhome = ${JSON.stringify(f.config.codex.home)}\n`;
    const run = async (selector, cache, expectedError, offline = false) => {
      await writeFile(config, `frontend = "${selector}"\n${base}`);
      const child = spawn(process.execPath, [join(import.meta.dirname, '../runtime/cli.ts'), 'serve', config], {
        env: { PATH: process.env.PATH, HOME: root, TMPDIR: process.env.TMPDIR, XDG_CACHE_HOME: cache, npm_config_userconfig: npmrc, ...f.appServer.env,
          HTTPS_PROXY: offline ? 'http://127.0.0.1:1' : proxyUrl, https_proxy: offline ? 'http://127.0.0.1:1' : proxyUrl,
          NO_PROXY: '', no_proxy: '', SSL_CERT_FILE: cert,
          NODE_OPTIONS: `--import=${pathToFileURL(join(import.meta.dirname, '../../../scripts/artifact-smoke-probe.mjs')).href}`,
          CFL_SMOKE_PROBE_PORT: String(port), CFL_SMOKE_PROBE_MARKER: marker, CFL_SMOKE_PROBE_HTML: smokeHtml },
        detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const closed = once(child, 'close'); let output = '', errors = '';
      child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { errors += chunk; });
      const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } };
      try {
        if (expectedError) {
          const timer = setTimeout(killGroup, 15000);
          try { const [code] = await closed; assert.notEqual(code, 0); assert.match(errors, expectedError); }
          finally { clearTimeout(timer); }
        } else {
          await eventually(async () => { if (child.exitCode !== null || child.signalCode !== null) throw new Error(errors); return output.split('\n').includes(marker); }, 15000);
          assert.match(output, new RegExp(`Frontend App ${smokeRevision}`));
          child.kill('SIGTERM'); const timer = setTimeout(killGroup, 10000);
          try { const [code] = await closed; assert.equal(code, 0, errors); } finally { clearTimeout(timer); }
        }
        assert.equal((output + errors).includes(token), false);
      } finally { killGroup(); }
    };
    const latestCache = join(root, 'latest-cache'), fixedCache = join(root, 'fixed-cache');
    await run('latest', latestCache);
    assert.equal(requests.length, 4);
    assert.ok(requests[1].endsWith(`/${newer}/files`));
    await run(smokeRevision, fixedCache);
    assert.equal(requests.length, 6);
    await rm(npmrc);
    await run(smokeRevision, fixedCache, undefined, true);
    assert.equal(requests.length, 6, 'verified fixed cache does not read credentials or use network');
    await run('latest', join(root, 'missing-cache'), /credentials/);
    await writeFile(npmrc, '//code.sfang.space/api/packages/one/npm/:_authToken=first\n//code.sfang.space/api/packages/two/npm/:_authToken=second\n');
    await run('latest', join(root, 'conflict-cache'), /Conflicting npm App package credentials/);
    await writeFile(npmrc, validNpmrc);
    mode = 'invalid'; const beforeInvalid = requests.length;
    await run('latest', join(root, 'invalid-cache'), /Invalid App package file metadata/);
    assert.equal(requests.length - beforeInvalid, 2, 'invalid newest package never falls back');
    mode = 'redirect'; await run(smokeRevision, join(root, 'redirect-cache'), /HTTP 302/);
    mode = 'checksum'; await run(smokeRevision, join(root, 'checksum-cache'), /SHA-256 mismatch/);
    assert.equal(authorized, true);
    assert.ok(tunnels.every(target => target === 'code.sfang.space:443'));
  } finally {
    for (const socket of sockets) socket.destroy();
    if (proxy) await new Promise(done => proxy.close(done));
    if (origin) await new Promise(done => origin.close(done));
    try { await f?.close(); } finally { await rm(root, { recursive: true, force: true }); }
  }
});

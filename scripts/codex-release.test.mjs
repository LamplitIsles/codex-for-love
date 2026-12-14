import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import test from 'node:test';
import { prepareCodex } from '../apps/partner/runtime/startup-codex.ts';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
test('verified Codex archive is cached offline, and corrupt files trigger a verified replacement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-codex-test-'));
  let server;
  try {
    const source = join(root, 'source'), cache = join(root, 'cache'), archive = join(root, 'release.tar.gz');
    await mkdir(join(source, 'bin'), { recursive: true }); await mkdir(join(source, 'licenses'));
    const files = {};
    for (const name of ['bin/codex-app-server', 'bin/codex-code-mode-host', 'licenses/LICENSE', 'provenance.json']) {
      const bytes = Buffer.from(name === 'provenance.json' ? JSON.stringify({ release: 'v0.177.4-test', upstream_tag: 'rust-v0.177.4', target: 'x86_64-unknown-linux-musl' }) : name); await writeFile(join(source, name), bytes); files[name] = hash(bytes);
    }
    execFileSync('tar', ['--format=ustar', '-czf', archive, '-C', source, ...Object.keys(files)]);
    let downloads = 0;
    const bytes = await readFile(archive);
    server = createServer((request, response) => { downloads++; if (request.url !== '/release.tar.gz') return response.writeHead(404).end(); response.end(bytes); });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const pin = { release: 'v0.177.4-test', version: '0.177.4', digest: hash(bytes), files };
    const download = async (_url, destination) => { const response = await fetch(`http://127.0.0.1:${server.address().port}/release.tar.gz`); assert.equal(response.status, 200); await writeFile(destination, Buffer.from(await response.arrayBuffer())); };
    const [candidate, concurrent] = await Promise.all([
      prepareCodex({ cache, pin, download }),
      prepareCodex({ cache, pin, download }),
    ]);
    assert.equal(concurrent, candidate);
    await prepareCodex({ cache, pin, download: async () => { throw Error('offline'); } });
    assert.equal(downloads, 1);
    for (const name of ['codex-app-server', 'codex-code-mode-host']) {
      const executable = join(candidate, 'bin', name);
      await chmod(executable, 0o610); // Correct bytes, but only the group can execute.
      await assert.rejects(prepareCodex({ cache, pin, download: async () => { throw Error('offline'); } }), /offline/);
      const before = downloads;
      await prepareCodex({ cache, pin, download });
      assert.equal(downloads, before + 1);
      assert.equal((await stat(executable)).mode & 0o100, 0o100);
    }
    await writeFile(join(candidate, 'bin/codex-app-server'), 'corrupt');
    await prepareCodex({ cache, pin, download }); assert.equal(downloads, 4);
    await writeFile(join(candidate, 'bin/codex-app-server'), 'corrupt');
    await assert.rejects(prepareCodex({ cache, pin, download: async () => { throw Error('offline'); } }), /offline/);
    await assert.rejects(prepareCodex({ cache, pin: { ...pin, digest: '0'.repeat(64) }, download }), /SHA-256 mismatch/);
    await assert.rejects(prepareCodex({ cache, pin: { ...pin, version: '0.171.0' }, download }), /provenance mismatch/);
    const unsafe = join(root, 'unsafe.tar.gz');
    execFileSync('tar', ['--format=ustar', '-czf', unsafe, '-C', source, '--transform=s@^provenance.json$@../provenance.json@', ...Object.keys(files)]);
    await assert.rejects(prepareCodex({ cache, pin: { ...pin, digest: hash(await readFile(unsafe)) }, download: async (_url, dest) => cp(unsafe, dest) }), /Unexpected Codex archive entry/);
  } finally { if (server) await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }); }
});

test('Codex uses App npmrc credentials only for a cold cache and refuses redirects and leaked diagnostics', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-codex-auth-'));
  const previous = process.env.PATH;
  t.after(async () => { process.env.PATH = previous; await rm(root, { recursive: true, force: true }); });
  const npmrc = join(root, 'npmrc'), cache = join(root, 'cache');
  const source = join(root, 'source'), archive = join(root, 'archive');
  await mkdir(source);
  const release = 'v0.177.4-test';
  const data = JSON.stringify({ release, upstream_tag: 'rust-v0.177.4', target: 'x86_64-unknown-linux-musl' });
  await writeFile(join(source, 'provenance.json'), data);
  execFileSync('tar', ['--format=ustar', '-czf', archive, '-C', source, 'provenance.json']);
  const pin = { release, version: '0.177.4', digest: hash(await readFile(archive)), files: { 'provenance.json': hash(data) } };
  const options = { cache, pin, npmrc };
  const status = join(root, 'status'), calls = join(root, 'calls');
  await writeFile(join(root, 'curl'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2), input = fs.readFileSync(0, 'utf8');
const value = flag => args[args.indexOf(flag) + 1];
fs.appendFileSync(${JSON.stringify(calls)}, 'called\\n');
if (input !== 'header = "Authorization: token fixture-token"\\n' ||
    value('--max-time') !== '900' || value('--connect-timeout') !== '30' ||
    value('--speed-time') !== '60' || value('--speed-limit') !== '1024' ||
    args[0] !== '--disable' || args.includes('--location') || args.join(' ').includes('fixture-token') ||
    args.at(-1) !== 'https://code.sfang.space/api/packages/LamplitIsles/generic/codex-build/${release}/codex-linux-x64-musl.tar.gz') process.exit(21);
const status = fs.readFileSync(${JSON.stringify(status)}, 'utf8');
if (status === 'error') { console.error(input); process.exit(1); }
fs.copyFileSync(${JSON.stringify(archive)}, value('--output'));
process.stdout.write(status);
`, { mode: 0o700 });
  process.env.PATH = root;
  await assert.rejects(prepareCodex(options), /credentials/);
  await writeFile(npmrc, '//code.sfang.space/api/packages/other/npm/:_authToken=other-token\n//code.sfang.space/api/packages/LamplitIsles/npm/:_authToken=fixture-token\n');
  for (const code of ['302', '401', '403', 'error', 'fixture-token']) {
    await writeFile(status, code);
    await assert.rejects(prepareCodex(options), error => {
      const message = code === 'error' ? 'request failed' : code === 'fixture-token' ? 'invalid status' : 'HTTP ' + code;
      return error.message.includes(message) && !String(error.stack + error.cause).includes('fixture-token');
    });
  }
  await writeFile(status, '200');
  const installed = await prepareCodex(options);
  await rm(npmrc);
  assert.equal(await prepareCodex(options), installed);
  assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 6);
});

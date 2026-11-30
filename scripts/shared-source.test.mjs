import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import { copyFileSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPin, readDigest, hashes, unpackContracts, downloadContracts } from './shared-source.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
test('source and independently recorded archive digest have distinct strict formats', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfl-pin-'));
  try {
    const path = join(directory, 'pin');
    await writeFile(path, 'a'.repeat(40)); assert.equal(await readPin(path), 'a'.repeat(40));
    await assert.rejects(readDigest(path), /SHA-256/);
    await writeFile(path, 'b'.repeat(64)); assert.equal(await readDigest(path), 'b'.repeat(64));
    await assert.rejects(readPin(path), /full lowercase commit SHA/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('published contracts require trusted bytes, matching source, exports and notices', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-contract-artifact-')); const pin = 'a'.repeat(40);
  try {
    const pkg = join(root, 'package'); await mkdir(join(pkg, 'dist'), { recursive: true }); await mkdir(join(pkg, 'licenses'));
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@lamplit/contracts', exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } }, dependencies: { typebox: '1.3.34' }, license: 'Apache-2.0' }));
    await writeFile(join(pkg, 'lamplit-source.json'), JSON.stringify({ revision: pin }));
    await writeFile(join(pkg, 'LICENSE'), 'license'); await writeFile(join(pkg, 'licenses/chord-1.0.0-MIT.txt'), 'chord');
    await writeFile(join(pkg, 'dist/index.js'), 'contract'); await writeFile(join(pkg, 'dist/index.d.ts'), 'types');
    await writeFile(join(pkg, 'dist/cfl-browser-host-auth.js'), 'export const CFL_BROWSER_HOST_AUTH_PROTOCOL = "better-auth";\n');
    const archive = join(root, 'artifact.tgz'); const dest = join(root, 'out');
    const pack = () => execFileSync('tar', ['-czf', archive, '-C', root, 'package']);
    const unpack = async (expectedPin = pin, digest) => { await rm(dest, { recursive: true, force: true }); await mkdir(dest); return unpackContracts(archive, dest, expectedPin, digest ?? sha(await readFile(archive))); };
    pack(); const digest = sha(await readFile(archive));
    const first = await unpack(pin, digest); assert.deepEqual(first, await hashes(pkg)); assert.deepEqual(await unpack(pin, digest), first);
    const downloaded = join(root, 'downloaded.tgz');
    const previousToken = process.env.FORGEJO_PACKAGES_TOKEN; process.env.FORGEJO_PACKAGES_TOKEN = 'fixture-token';
    try {
      downloadContracts(pin, downloaded, (command, args, options) => {
        assert.equal(command, 'curl');
        assert.equal(args.at(-1), `https://code.sfang.space/api/packages/LamplitIsles/generic/lamplit-app/${pin}/lamplit-contracts-${pin}.tar.gz`);
        assert.equal(args.includes('fixture-token'), false);
        assert.equal(options.input, 'header = "Authorization: token fixture-token"\n');
        assert.equal(options.env.FORGEJO_PACKAGES_TOKEN, undefined);
        assert.deepEqual(args.slice(args.indexOf('--proto'), args.indexOf('--proto') + 4), ['--proto', '=https', '--proto-redir', '=https']);
        assert.equal(args[args.indexOf('--max-filesize') + 1], '134217728');
        copyFileSync(archive, args[args.indexOf('--output') + 1]);
      });
      await rm(dest, { recursive: true, force: true }); await mkdir(dest);
      assert.deepEqual(await unpackContracts(downloaded, dest, pin, digest), first);
      await assert.rejects(unpackContracts(downloaded, dest, pin, 'b'.repeat(64)), /SHA-256 mismatch/);
      assert.throws(() => downloadContracts(pin, downloaded, () => { throw new Error('fixture-token'); }), /App contracts download failed/);
      process.env.FORGEJO_PACKAGES_TOKEN = 'bad\nheader = "injected"';
      assert.throws(() => downloadContracts(pin, downloaded), /Invalid FORGEJO_PACKAGES_TOKEN/);
      delete process.env.FORGEJO_PACKAGES_TOKEN;
      assert.throws(() => downloadContracts(pin, downloaded), /Missing FORGEJO_PACKAGES_TOKEN/);
    } finally { if (previousToken === undefined) delete process.env.FORGEJO_PACKAGES_TOKEN; else process.env.FORGEJO_PACKAGES_TOKEN = previousToken; }
    await assert.rejects(unpack(pin, 'b'.repeat(64)), /SHA-256 mismatch/);
    await assert.rejects(unpack('b'.repeat(40), digest), /source revision mismatch/);
    await rm(join(pkg, 'dist/index.d.ts')); pack(); await assert.rejects(unpack(), /ENOENT/);
    await writeFile(join(pkg, 'dist/index.d.ts'), 'types'); await rm(join(pkg, 'licenses/chord-1.0.0-MIT.txt')); pack(); await assert.rejects(unpack(), /ENOENT/);
    await writeFile(join(pkg, 'licenses/chord-1.0.0-MIT.txt'), 'chord');
    await writeFile(join(pkg, 'dist/cfl-browser-host-auth.js'), 'old marker'); pack();
    await assert.rejects(unpack(), /Better Auth browser-host protocol marker/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('curl retains authorization only on same-origin HTTPS redirects', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cfl-contract-https-'));
  const servers = []; const seen = [];
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key'), '-out', join(dir, 'cert'), '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
    const tls = { key: await readFile(join(dir, 'key')), cert: await readFile(join(dir, 'cert')) };
    const listen = async handler => { const server = createServer(tls, handler); servers.push(server); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return server.address().port; };
    const other = await listen((req, res) => { seen.push(['other', req.headers.authorization]); res.end('fixture'); });
    const port = await listen((req, res) => {
      seen.push([req.url, req.headers.authorization]);
      if (req.url === '/same') res.writeHead(302, { Location: '/end' }).end();
      else if (req.url === '/cross') res.writeHead(302, { Location: `https://127.0.0.1:${other}/end` }).end();
      else if (req.url === '/insecure') res.writeHead(302, { Location: 'http://127.0.0.1/' }).end();
      else if (req.url === '/denied') res.writeHead(401).end('fixture-token');
      else res.end('fixture');
    });
    const moduleUrl = new URL('./shared-source.mjs', import.meta.url).href;
    const script = `import {downloadContracts} from ${JSON.stringify(moduleUrl)}; import {execFileSync} from 'node:child_process';
downloadContracts('a'.repeat(40), process.argv[1], (command,args,options) => { args[args.length-1]=process.argv[2]; args.splice(1,0,'--cacert',process.argv[3]); execFileSync(command,args,options); });`;
    const run = path => promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, join(dir, 'out'), `https://127.0.0.1:${port}/${path}`, join(dir, 'cert')], { env: { ...process.env, FORGEJO_PACKAGES_TOKEN: 'fixture-token', NO_PROXY: '127.0.0.1' } });
    await run('same'); await run('cross');
    await assert.rejects(run('insecure'), /App contracts download failed/);
    await assert.rejects(run('denied'), error => /App contracts download failed/.test(error.stderr) && !error.stderr.includes('fixture-token'));
    assert.deepEqual(seen, [['/same', 'token fixture-token'], ['/end', 'token fixture-token'], ['/cross', 'token fixture-token'], ['other', undefined], ['/insecure', 'token fixture-token'], ['/denied', 'token fixture-token']]);
  } finally { await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve)))); await rm(dir, { recursive: true, force: true }); }
});

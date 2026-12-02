import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../runtime/cli.ts', import.meta.url));

test('CLI removes session import and retains Post asset commands', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-cli-test-'));
  const payload = Buffer.from('synthetic asset');
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.headers.authorization !== 'Bearer test-only-token') { res.writeHead(401).end(); return; }
    if (req.method === 'POST' && req.url === '/assets') {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      if (!Buffer.concat(chunks).equals(payload) || req.headers['content-type'] !== 'text/plain') { res.writeHead(400).end(); return; }
      res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ asset_id: 'synthetic-id', status: 'available', mime: 'text/plain', name: 'file.txt', size: payload.length, download_path: '/assets/synthetic-id' }));
    } else if (req.method === 'GET' && req.url === '/assets/synthetic-id') res.writeHead(200, { 'content-type': 'text/plain' }).end(payload);
    else res.writeHead(404).end();
  });
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing test listener');
    const persona = join(root, 'persona.md'), config = join(root, 'partner.toml'), source = join(root, 'source.txt'), destination = join(root, 'saved.txt');
    await writeFile(persona, 'synthetic persona'); await writeFile(source, payload);
    await writeFile(join(root, 'credentials.json'), JSON.stringify({ post: 'test-only-token' }), { mode: 0o600 });
    await writeFile(config, `name = "Mica"\nstate = ${JSON.stringify(root)}\nworkspace = ${JSON.stringify(root)}\nprompts = { persona = ${JSON.stringify(persona)} }\n[post]\nendpoint = "http://127.0.0.1:${address.port}"\nagent_id = "synthetic"\n`);
    const help = await run(process.execPath, [cli, '--help']);
    assert.doesNotMatch(help.stdout, /import-session/u);
    for (const command of ['serve', 'asset-fetch', 'asset-upload', 'import-stickers', 'migrate-relationship-journal']) assert.match(help.stdout, new RegExp(command, 'u'));
    await assert.rejects(run(process.execPath, [cli, 'import-session', config, '--managed-native']), /Unknown command/u);
    const uploaded = await run(process.execPath, [cli, 'asset-upload', config, source, 'text/plain']);
    assert.equal(JSON.parse(uploaded.stdout).asset_id, 'synthetic-id');
    await run(process.execPath, [cli, 'asset-fetch', config, 'synthetic-id', 'text/plain', destination]);
    assert.deepEqual(await readFile(destination), payload);
    assert.deepEqual(seen, ['POST /assets', 'GET /assets/synthetic-id']);
  } finally {
    server.closeAllConnections(); if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

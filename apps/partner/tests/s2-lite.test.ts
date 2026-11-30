import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startS2Lite } from '../runtime/s2-lite.ts';

test('managed lite uses a private persistent root and closes its own listener', async () => {
  if (process.platform !== 'linux' || process.arch !== 'x64') return;
  const root = await mkdtemp(join(tmpdir(), 'cfl-lite-test-'));
  const binary = join(root, 'fake-s2.mjs');
  await writeFile(binary, `#!${process.execPath}\nimport http from 'node:http';\nimport {writeFileSync,existsSync} from 'node:fs';\nimport {join} from 'node:path';\nconst dir=process.argv[process.argv.indexOf('--local-root')+1];\nconst port=Number(process.argv[process.argv.indexOf('--port')+1]);\nwriteFileSync(join(dir,'pid'),String(process.pid));\nif(!existsSync(join(dir,'marker')))writeFileSync(join(dir,'marker'),'retained');\nconst server=http.createServer((req,res)=>{res.writeHead(req.url==='/health'?200:404).end()});\nserver.listen(port,'127.0.0.1');\nprocess.on('SIGTERM',()=>server.close(()=>process.exit(0)));\n`, { mode: 0o700 });
  try {
    const first = await startS2Lite(root, binary);
    const pid = Number(await readFile(join(root, 'chat-sync/s2/pid'), 'utf8'));
    assert.equal((await fetch(`${first.config.accountBase!.replace('/v1', '')}/health`)).status, 200);
    await first.stop(); assert.equal(first.alive(), false);
    assert.throws(() => process.kill(pid, 0), /ESRCH/u);
    const second = await startS2Lite(root, binary);
    assert.equal(await readFile(join(root, 'chat-sync/s2/marker'), 'utf8'), 'retained');
    await second.stop();
  } finally { await rm(root, { recursive: true, force: true }); }
});

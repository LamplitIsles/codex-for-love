import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

type Probe = { type: string; cursor?: string; before?: string | null; reason?: string };
type Fixture = { process: ChildProcess; probes: Probe[]; stderr: string };
type RecordItem = { body: string; seq_num: number; timestamp: number };

for (const mode of ['pending', 'accepted', 'cancel'] as const) test(`confirmed checkpoint survives ${mode} and validates remote on reopen`, { timeout: 45_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-checkpoint-crash-'));
  const records: RecordItem[] = [], live = new Set<ServerResponse>(), children: Fixture[] = [];
  const waiting = new Set<{ resolve(): void; response: ServerResponse }>();
  let hold = true, held = 0, writes = 0;
  const send = (response: ServerResponse, start: number) => {
    const part = records.slice(start);
    if (part.length) response.write(`event: batch\ndata: ${JSON.stringify({ records: part, tail: { seq_num: records.length, timestamp: 1 } })}\n\n`);
  };
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (request.method === 'POST' && (url.pathname.endsWith('/basins') || url.pathname.endsWith('/streams'))) {
        response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return;
      }
      if (url.pathname.endsWith('/tail')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ tail: { seq_num: records.length, timestamp: 1 } })); return;
      }
      if (url.pathname.endsWith('/records') && request.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { match_seq_num: number; records: Array<{ body: string }> };
        const containsPage = body.records.some(record => (JSON.parse(record.body) as { args: { messageId: string } }).args.messageId === 'page-2');
        const gate = () => new Promise<void>(resolve => { held++; waiting.add({ resolve, response }); });
        writes++;
        if (hold && containsPage && mode !== 'accepted') await gate();
        if (response.destroyed) return;
        if (body.match_seq_num !== records.length) { response.writeHead(412).end(); return; }
        const start = records.length;
        for (const item of body.records) records.push({ ...item, seq_num: records.length, timestamp: 1 });
        if (hold && containsPage && mode === 'accepted') await gate();
        if (response.destroyed) return;
        for (const client of live) send(client, start);
        if (!response.destroyed) response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      if (url.pathname.endsWith('/records') && request.method === 'GET') {
        const start = Number(url.searchParams.get('seq_num') ?? 0);
        if (request.headers.accept?.includes('text/event-stream')) {
          response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }); response.flushHeaders(); send(response, start);
          if (url.searchParams.get('wait') === '0') response.end('data: [DONE]\n\n');
          else { live.add(response); response.on('close', () => live.delete(response)); }
          return;
        }
        const count = Number(url.searchParams.get('count') ?? 100);
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ records: records.slice(start, start + count) })); return;
      }
      response.writeHead(404).end();
    } catch { if (!response.headersSent) response.writeHead(500); response.end(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const waitUntil = async (condition: () => boolean) => {
    const deadline = Date.now() + 15_000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`Timed out: ${JSON.stringify(children.map(child => ({ probes: child.probes, stderr: child.stderr })))}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const start = () => {
    const process = spawn(globalThis.process.execPath, [fileURLToPath(new URL('./s2-checkpoint-feed-fixture.mjs', import.meta.url)), base, root], { stdio: ['ignore', 'pipe', 'pipe'] });
    const child: Fixture = { process, probes: [], stderr: '' }; children.push(child);
    let buffer = '';
    process.stdout!.on('data', chunk => {
      buffer += chunk.toString();
      for (;;) {
        const end = buffer.indexOf('\n'); if (end < 0) break;
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        if (line.startsWith('PROBE ')) child.probes.push(JSON.parse(line.slice(6)) as Probe);
      }
    });
    process.stderr!.on('data', chunk => { child.stderr = (child.stderr + chunk.toString()).slice(-3000); });
    return child;
  };
  const stop = async (child: Fixture, signal: NodeJS.Signals) => {
    const exited = once(child.process, 'exit'); child.process.kill(signal);
    await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error('Child did not close')), 5000))]);
  };
  const release = () => { for (const item of waiting) { item.response.destroy(); item.resolve(); } waiting.clear(); };
  try {
    const first = start();
    await waitUntil(() => first.probes.some(p => p.type === 'checkpoint' && p.before === 'page-2')
      && first.probes.some(p => p.type === 'older' && p.cursor === 'page-2') && first.probes.some(p => p.type === 'live')
      && first.probes.some(p => p.type === 'page-iterator') && held > 0);
    assert.deepEqual(first.probes.filter(p => p.type === 'older').map(p => p.cursor), ['page-1', 'page-2']);
    assert.ok(!first.probes.some(p => p.type === 'checkpoint' && p.before === null), 'pending page does not advance');
    await stop(first, mode === 'cancel' ? 'SIGTERM' : 'SIGKILL');
    if (mode === 'cancel') assert.ok(first.probes.some(p => p.type === 'closed'), 'actual pending iterator does not block close');
    release();
    if (mode === 'accepted') hold = false;
    const second = start();
    await waitUntil(() => second.probes.some(p => p.type === 'older' && p.cursor === 'page-2'));
    assert.deepEqual(second.probes.filter(p => p.type === 'older').map(p => p.cursor), ['page-2'], 'completed page is skipped');
    hold = false; release();
    await waitUntil(() => second.probes.some(p => p.type === 'checkpoint' && p.before === null));
    assert.ok(!second.probes.some(p => p.type === 'invalid'));
    await stop(second, 'SIGTERM');
    const third = start();
    await waitUntil(() => third.probes.some(p => p.type === 'ready'));
    assert.deepEqual(third.probes.filter(p => p.type === 'older'), [], 'completed backfill is not read again');
    await stop(third, 'SIGTERM');

    const db = new DatabaseSync(join(root, 'history.sqlite'), { readOnly: true });
    const anchor = (db.prepare('SELECT s2_position FROM chat_sync_checkpoints').get() as { s2_position: number }).s2_position;
    db.close();
    const saved = records.map(record => ({ ...record }));
    const previousWrites = writes;
    records.splice(anchor);
    const truncated = start(); await waitUntil(() => truncated.probes.some(p => p.type === 'conflict'));
    if (truncated.process.exitCode === null) await once(truncated.process, 'exit');
    assert.equal(writes, previousWrites, 'truncated anchor fails before starting writer');
    records.splice(0, records.length, ...saved.map(record => ({ ...record })));
    records[anchor]!.body += ' ';
    const replaced = start(); await waitUntil(() => replaced.probes.some(p => p.type === 'conflict'));
    if (replaced.process.exitCode === null) await once(replaced.process, 'exit');
    assert.equal(writes, previousWrites, 'replaced anchor fails before starting writer');
  } finally {
    hold = false; release();
    const exits = children.flatMap(({ process }) => {
      if (process.exitCode !== null || process.signalCode !== null) return [];
      const exited = once(process, 'exit'); process.kill('SIGKILL'); return [exited];
    });
    await Promise.allSettled(exits);
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

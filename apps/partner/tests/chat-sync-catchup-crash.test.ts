import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

type Probe = { type: string; ids?: string[]; before?: string | null; newerMessageId?: string | null; newerAfter?: string;
  nextAfter?: string; hasMore?: boolean; count?: number; limit?: number; reason?: string };
type Fixture = { process: ChildProcess; probes: Probe[]; stderr: string };
type RecordItem = { body: string; seq_num: number; timestamp: number };

test('offline newer pages resume at the pending page while older progress is preserved', { timeout: 45_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-catchup-crash-'));
  const records: RecordItem[] = [], listeners = new Set<ServerResponse>(), children: Fixture[] = [];
  const waiting = new Set<{ resolve(): void; response: ServerResponse }>();
  let blocked = 'old-1', held = 0;
  const physical = { pages: 0, maxRecords: 0, maxBytes: 0, maxSseBytes: 0 };
  const send = (response: ServerResponse, start: number) => {
    const part = records.slice(start);
    if (part.length) {
      const payload = JSON.stringify({ records: part, tail: { seq_num: records.length, timestamp: 1 } });
      physical.maxSseBytes = Math.max(physical.maxSseBytes, Buffer.byteLength(payload));
      response.write(`event: batch\ndata: ${payload}\n\n`);
    }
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
        const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { match_seq_num: number; records: Array<{ body: string }> };
        if (blocked && body.records.some(item => (JSON.parse(item.body) as { args: { messageId: string } }).args.messageId === blocked)) {
          await new Promise<void>(resolve => { held++; waiting.add({ resolve, response }); });
        }
        if (response.destroyed) return;
        if (body.match_seq_num !== records.length) { response.writeHead(412).end(); return; }
        const start = records.length;
        for (const item of body.records) records.push({ ...item, seq_num: records.length, timestamp: 1 });
        for (const client of listeners) send(client, start);
        response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return;
      }
      if (url.pathname.endsWith('/records') && request.method === 'GET') {
        const start = Number(url.searchParams.get('seq_num') ?? 0);
        if (request.headers.accept?.includes('text/event-stream')) {
          response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }); response.flushHeaders(); send(response, start);
          if (url.searchParams.get('wait') === '0') response.end('data: [DONE]\n\n');
          else { listeners.add(response); response.on('close', () => listeners.delete(response)); }
          return;
        }
        const count = Number(url.searchParams.get('count') ?? 100);
        const page = records.slice(start, start + count), payload = JSON.stringify({ records: page });
        physical.pages++; physical.maxRecords = Math.max(physical.maxRecords, page.length);
        physical.maxBytes = Math.max(physical.maxBytes, Buffer.byteLength(payload));
        response.writeHead(200, { 'content-type': 'application/json' }).end(payload); return;
      }
      response.writeHead(404).end();
    } catch { if (!response.headersSent) response.writeHead(500); response.end(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const waitUntil = async (condition: () => boolean) => {
    const deadline = Date.now() + 20_000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`Timed out: ${JSON.stringify({ held, blocked, remote: records.map(record => (JSON.parse(record.body) as { args: { messageId: string } }).args.messageId), children: children.map(child => ({ probes: child.probes, stderr: child.stderr })) })}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const start = (append: number) => {
    const process = spawn(globalThis.process.execPath, [fileURLToPath(new URL('./s2-catchup-feed-fixture.mjs', import.meta.url)), base, root],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...globalThis.process.env, S2_APPEND_GAP: String(append) } });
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
  const stop = async (child: Fixture, signal: NodeJS.Signals) => { const exited = once(child.process, 'exit'); child.process.kill(signal); await exited; };
  const release = () => { for (const item of waiting) { item.response.destroy(); item.resolve(); } waiting.clear(); };
  try {
    const first = start(0);
    await waitUntil(() => held > 0 && first.probes.some(p => p.type === 'checkpoint' && p.newerMessageId === 'old-2' && p.before));
    const oldBefore = first.probes.find(p => p.type === 'checkpoint')!.before;
    await stop(first, 'SIGKILL'); release();
    blocked = 'new-1'; const beforeHeld = held;
    const second = start(1);
    await waitUntil(() => held > beforeHeld && second.probes.some(p => p.type === 'live')
      && second.probes.some(p => p.type === 'checkpoint' && p.newerMessageId === 'new-0'));
    const transition = second.probes.find(p => p.type === 'checkpoint' && p.newerMessageId === 'old-2' && JSON.parse(p.newerAfter!).turnId === 'fixture-turn-3')!;
    assert.equal(transition.before, oldBefore, 'newer transition preserves the older cursor');
    const forward = second.probes.find(p => p.type === 'checkpoint' && p.newerMessageId === 'new-0')!;
    const anchor = JSON.parse(forward.newerAfter!) as { turnCursor?: string; turnId?: string; itemId?: string };
    assert.equal(anchor.turnId, 'fixture-turn-3'); assert.equal(anchor.itemId, 'new-0'); assert.ok(anchor.turnCursor);
    assert.deepEqual(second.probes.filter(p => p.type === 'newer').flatMap(p => p.ids ?? []), ['new-0', 'new-1']);
    assert.ok(second.probes.some(p => p.type === 'older'), 'old pages can advance between newer pages');
    await stop(second, 'SIGKILL'); release(); blocked = '';
    const third = start(2);
    await waitUntil(() => third.probes.some(p => p.type === 'complete') || third.probes.some(p => p.type === 'invalid'));
    assert.ok(!third.probes.some(p => p.type === 'invalid'), third.stderr);
    assert.deepEqual(third.probes.filter(p => p.type === 'newer').flatMap(p => p.ids ?? []), ['new-1', 'new-2', 'new-3', 'new-4', 'new-5'], 'only the pending newer page is reread');
    assert.ok(third.probes.filter(p => p.type === 'older').flatMap(p => p.ids ?? []).every(id => ['old-1', 'old-0'].includes(id)));
    assert.deepEqual(third.probes.find(p => p.type === 'complete')?.ids, ['old-0', 'old-1', 'old-2', 'new-0', 'new-1', 'new-2', 'new-3', 'new-4', 'new-5', 'live']);
    const reads = children.flatMap(child => child.probes.filter(p => p.type === 'native-page'));
    assert.ok(reads.length > 0 && reads.every(p => p.count! <= p.limit! && p.limit! <= 8), 'native item reads remain bounded');
    assert.ok(physical.pages > 0 && physical.maxRecords <= 1, 'physical confirmation reads are limited to one large record per page');
    console.log(JSON.stringify({ fixture: 'catchup-physical', historyPages: reads.length, historyMaxRows: Math.max(...reads.map(p => p.count!)), ...physical }));
    await stop(third, 'SIGTERM');
  } finally {
    blocked = ''; release();
    const exits = children.flatMap(({ process }) => {
      if (process.exitCode !== null || process.signalCode !== null) return [];
      const exited = once(process, 'exit'); process.kill('SIGKILL'); return [exited];
    });
    await Promise.allSettled(exits);
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

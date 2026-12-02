import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createS2Records } from '../runtime/s2-records.ts';

type Identity = [string, number | null];
type Probe = { type: string; olderCalls?: number; rows?: Identity[]; confirmed?: Identity[]; failure?: string;
  since?: string; target?: string; events?: Array<[string, string, number | null, string]> };
type ProcessFixture = { process: ChildProcess; probes: Probe[]; stderr: string };
type RecordItem = { body: string; seq_num: number; timestamp: number };

for (const mode of ['before', 'accepted', 'overlap'] as const) test(`S2 feed recovers a killed writer: ${mode}`, { timeout: 35_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-s2-feed-crash-'));
  const records: RecordItem[] = [], live = new Set<ServerResponse>();
  const pending = new Set<{ resolve(): void; response: ServerResponse }>();
  const children: ProcessFixture[] = [];
  let hold = true, posts = 0, heldPosts = 0;
  const gateAt = mode === 'overlap' ? 4 : 2;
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
        posts++;
        const waitForRelease = () => new Promise<void>(resolve => { heldPosts++; pending.add({ resolve, response }); });
        if (hold && posts >= gateAt && mode !== 'accepted') await waitForRelease();
        if (response.destroyed) return;
        if (body.match_seq_num !== records.length) { response.writeHead(412).end(); return; }
        const start = records.length;
        for (const item of body.records) records.push({ ...item, seq_num: records.length, timestamp: 1 });
        for (const client of live) send(client, start);
        if (hold && posts >= gateAt && mode === 'accepted') await waitForRelease();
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
  const identities = (): Identity[] => records.map(record => {
    const event = JSON.parse(record.body) as { args: { messageId: string; segmentIndex?: number } };
    return [event.args.messageId, event.args.segmentIndex ?? null];
  });
  const waitUntil = async (condition: () => boolean) => {
    const deadline = Date.now() + 15_000;
    while (!condition()) { if (Date.now() > deadline) throw new Error(`Timed out waiting for isolated S2 fixture: ${JSON.stringify(children.map(child => ({ probes: child.probes, stderr: child.stderr })))}`); await new Promise(resolve => setTimeout(resolve, 20)); }
  };
  const startChild = () => {
    const process = spawn(globalThis.process.execPath, [fileURLToPath(new URL('./s2-crash-feed-fixture.mjs', import.meta.url)), base, root],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...globalThis.process.env, S2_TEST_OVERLAP: mode === 'overlap' ? '1' : '0' } });
    const fixture: ProcessFixture = { process, probes: [], stderr: '' }; children.push(fixture);
    let buffer = '';
    process.stdout!.on('data', chunk => {
      buffer += chunk.toString();
      for (;;) {
        const end = buffer.indexOf('\n'); if (end < 0) break;
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        if (line.startsWith('PROBE ')) fixture.probes.push(JSON.parse(line.slice(6)) as Probe);
      }
    });
    process.stderr!.on('data', chunk => { fixture.stderr = (fixture.stderr + chunk.toString()).slice(-4000); });
    return fixture;
  };
  const state = (child: ProcessFixture) => child.probes.find(probe => probe.type === 'state');
  const nextPageCalls = (child: ProcessFixture) => child.probes.filter(probe => probe.type === 'older').length;
  const reader = createS2Records({ basin: 'fixture', token: 'fixture', basinBase: base, lite: true }, 'crash-fixture');
  const normalize = (value: unknown): unknown => Array.isArray(value) ? value.map(normalize) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, item]) => [key, normalize(item)])) : value;
  const wireDigest = (event: unknown) => createHash('sha256').update(JSON.stringify(normalize(event))).digest('hex');
  const expected: Identity[] = [...(mode === 'overlap' ? [['overlap-A', null], ['overlap-B', null]] as Identity[] : []), ['recent', null],
    ['page-1', null], ['reply', 0], ['reply', 1], ['live', null], ['page-2', null]];
  try {
    const first = startChild();
    await waitUntil(() => Boolean(state(first)) && nextPageCalls(first) === 1 && heldPosts > 0);
    assert.equal(state(first)?.failure, undefined, first.stderr);
    assert.equal(state(first)?.olderCalls, 1, 'a pending page does not read the following older page');
    assert.deepEqual(state(first)?.rows?.map(row => row[0]), [...(mode === 'overlap' ? ['overlap-A', 'overlap-B'] : []), 'page-1', 'reply', 'reply', 'recent', 'live']);
    const before = identities();
    assert.deepEqual(before[0], [mode === 'overlap' ? 'overlap-A' : 'recent', null]);
    if (mode !== 'accepted') assert.deepEqual(before, expected.slice(0, mode === 'overlap' ? 3 : 1));
    else assert.ok(before.length > 1 && before.length < expected.length);
    for (const event of state(first)?.confirmed ?? []) assert.ok(before.some(row => JSON.stringify(row) === JSON.stringify(event)));
    let previousBoundary: Awaited<ReturnType<typeof reader.tailBoundary>>;
    if (mode === 'accepted') {
      previousBoundary = await reader.tailBoundary();
      assert.ok(previousBoundary);
    }
    const killed = once(first.process, 'exit'); first.process.kill('SIGKILL'); await killed;
    for (const item of pending) { item.response.destroy(); item.resolve(); } pending.clear();
    await new Promise(resolve => setTimeout(resolve, 200));
    const second = startChild();
    await waitUntil(() => Boolean(state(second)) && nextPageCalls(second) >= 1);
    assert.equal(state(second)?.failure, undefined, second.stderr);
    assert.ok(state(second)!.olderCalls! >= 1, 'reopen rechecks the pending page rather than trusting optimistic rows');
    for (const row of state(first)?.rows ?? []) assert.ok(state(second)?.rows?.some(candidate => JSON.stringify(candidate) === JSON.stringify(row)));
    for (const event of state(second)?.confirmed ?? []) assert.ok(identities().some(row => JSON.stringify(row) === JSON.stringify(event)));
    if (previousBoundary) assert.equal(await reader.verifyBoundary(previousBoundary.boundary), true);
    hold = false; for (const item of pending) item.resolve(); pending.clear();
    await waitUntil(() => identities().length >= expected.length);
    assert.deepEqual(identities(), expected, 'all rows and segments reach S2 once, including the interleaved live event');
    await waitUntil(() => second.probes.some(probe => probe.type === 'proof'));
    const proof = second.probes.find(probe => probe.type === 'proof')!;
    assert.equal(proof.target, mode === 'overlap' ? 'e7' : 'e5');
    if (mode === 'overlap') {
      assert.equal(proof.since, 'e3');
      assert.deepEqual(proof.events?.map(([, id, segment]) => [id, segment]), expected.slice(3, -1));
      assert.ok(!proof.events?.some(([, id]) => id === 'overlap-A' || id === 'overlap-B'),
        'already-confirmed overlap precedes the last checkpoint and does not produce new events');
    }
    const boundary = await reader.tailBoundary(); assert.ok(boundary);
    const confirmedTail = proof.events?.at(-1); assert.ok(confirmedTail);
    const corresponding = records.find(record => {
      const event = JSON.parse(record.body) as { seqNum: number };
      return `e${event.seqNum}` === confirmedTail[0];
    });
    assert.ok(corresponding); assert.equal(confirmedTail[3], wireDigest(JSON.parse(corresponding.body)));
    assert.equal(await reader.verifyBoundary(boundary.boundary), true);
    const exited = once(second.process, 'exit'); second.process.kill('SIGTERM'); await exited;
    const saved = records.map(record => ({ ...record }));
    records.pop();
    assert.equal(await reader.verifyBoundary(boundary.boundary), false, 'truncating the physical boundary invalidates the proof');
    records.splice(0, records.length, ...saved.map(record => ({ ...record })));
    records.at(-1)!.body = JSON.stringify({ ...JSON.parse(records.at(-1)!.body), args: { changed: true } });
    assert.equal(await reader.verifyBoundary(boundary.boundary), false, 'replacing the boundary record invalidates the proof');
    records.splice(0, records.length, ...saved.map(record => ({ ...record })));
    records[0]!.body = JSON.stringify({ ...JSON.parse(records[0]!.body), args: { changed: true } });
    assert.equal(await reader.verifyBoundary(boundary.boundary), true, 'a later matching boundary does not detect an earlier silent rewrite');
  } finally {
    hold = false; for (const item of pending) item.resolve();
    const exits = children.flatMap(({ process }) => {
      if (process.exitCode !== null || process.signalCode !== null) return [];
      const exited = once(process, 'exit'); process.kill('SIGKILL'); return [exited];
    });
    await Promise.allSettled(exits);
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

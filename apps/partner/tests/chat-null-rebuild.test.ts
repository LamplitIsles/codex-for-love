import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ChatMessage, ChatView } from '@lamplit/contracts';
import type { ChatChange } from '@lamplit/contracts/server';
import type { SyncChatBackend } from '../runtime/chat.ts';
import { openChatSyncWriter } from '../runtime/chat-sync-writer.ts';
import { createS2Records } from '../runtime/s2-records.ts';
import { confirmChatPage, confirmChatWindow } from '../runtime/chat-sync-confirm.ts';
import { readChatSyncRecent, type ChatSyncScope } from '../runtime/chat-sync-recent.ts';
import { createChatPublisher } from '../runtime/chat-sync-publisher.ts';
import { startChatSyncFeed } from '../runtime/chat-sync-feed.ts';
import { nativeFixture, transientProgress } from './chat-sync-progress-fixture.ts';

test('confirmed old projection rebuilds and the feed continues on the same log and boundary', { timeout: 40_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cfl-null-'));
  const records: Array<{ body: string; seq_num: number; timestamp: number }> = [];
  const live = new Set<ServerResponse>();
  const send = (response: ServerResponse, start: number) => {
    const part = records.slice(start);
    if (part.length) response.write(`event: batch\ndata: ${JSON.stringify({ records: part, tail: { seq_num: records.length, timestamp: 1 } })}\n\n`);
  };
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (request.method === 'POST' && (url.pathname.endsWith('/basins') || url.pathname.endsWith('/streams'))) { response.writeHead(200).end('{}'); return; }
      if (url.pathname.endsWith('/tail')) { response.writeHead(200).end(JSON.stringify({ tail: { seq_num: records.length, timestamp: 1 } })); return; }
      if (url.pathname.endsWith('/records') && request.method === 'POST') {
        const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { match_seq_num: number; records: Array<{ body: string }> };
        if (body.match_seq_num !== records.length) { response.writeHead(412).end(); return; }
        const start = records.length;
        for (const item of body.records) records.push({ ...item, seq_num: records.length, timestamp: 1 });
        for (const client of live) send(client, start);
        response.writeHead(200).end('{}'); return;
      }
      if (url.pathname.endsWith('/records') && request.method === 'GET') {
        const start = Number(url.searchParams.get('seq_num') ?? 0);
        if (request.headers.accept?.includes('text/event-stream')) {
          response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }); response.flushHeaders(); send(response, start);
          if (url.searchParams.get('wait') === '0') response.end('data: [DONE]\n\n');
          else { live.add(response); response.on('close', () => live.delete(response)); }
        } else response.writeHead(200).end(JSON.stringify({ records: records.slice(start, start + Number(url.searchParams.get('count') ?? 100)) }));
        return;
      }
      response.writeHead(404).end();
    } catch { if (!response.headersSent) response.writeHead(500); response.end(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const config = { basin: 'fixture', token: 'fixture', basinBase: base, accountBase: base, lite: true };
  const reader = createS2Records(config, 'null-fixture');
  const waitFor = async (condition: () => boolean) => { const deadline = Date.now() + 12000; while (!condition()) { if (Date.now() > deadline) throw new Error('Timed out waiting for fixture'); await new Promise(resolve => setTimeout(resolve, 25)); } };
  let writer: Awaited<ReturnType<typeof openChatSyncWriter>> | undefined;
  let feed: Awaited<ReturnType<typeof startChatSyncFeed>> | undefined;
  try {
    const child = spawn(process.execPath, ['--import', fileURLToPath(new URL('./fixtures/chat-null/register.mjs', import.meta.url)), fileURLToPath(new URL('./fixtures/chat-null/old-writer.mjs', import.meta.url)), base, root], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = ''; child.stderr!.on('data', chunk => { stderr += String(chunk); });
    const [code] = await once(child, 'exit'); assert.equal(code, 0, stderr);
    const storeDir = join(root, 'null-fixture');
    const filesBefore = await readdir(storeDir);
    const eventlog = filesBefore.find(name => /^eventlog@.*\.db$/u.test(name));
    assert.ok(eventlog);
    const originalLog = await stat(join(storeDir, eventlog));
    const prior = structuredClone(records);
    const boundary = await reader.tailBoundary(); assert.ok(boundary);
    assert.equal(boundary.event.seqNum, 2);
    assert.equal(JSON.parse(prior[0]!.body).args.text, '前\u0000后 🌿');
    assert.equal(JSON.parse(prior[1]!.body).args.text, 'First\u0000 suffix.\n');
    writer = await openChatSyncWriter(config, 'null-fixture', root);
    const filesAfter = await readdir(storeDir);
    assert.equal((await stat(join(storeDir, eventlog))).ino, originalLog.ino);
    assert.ok(filesBefore.every(file => filesAfter.includes(file)), 'old state and event log are retained');
    assert.ok(filesAfter.filter(file => /^state.*\.db$/u.test(file)).length >= 2, 'new schema gets a separate state database');
    assert.deepEqual(records, prior); assert.equal(await reader.verifyBoundary(boundary.boundary), true);
    const signal = AbortSignal.timeout(12000);
    await confirmChatPage(writer, reader, 's', ['old-input', 'old-reply'], signal);
    await confirmChatWindow(writer, reader, 's', ['old-input', 'old-reply'].map((id, i) => JSON.stringify(['s', id, i === 0 ? -1 : 0])), signal);
    const scope = { sessionId: 's', generation: 'g', writer, recentReady: true } as unknown as ChatSyncScope;
    const recent = await readChatSyncRecent(async () => scope);
    assert.deepEqual(recent?.rows.map(row => row.text), ['前后 🌿', 'First suffix.\n']);
    const input: ChatMessage = { id: 'old-input', role: 'user', text: '前\u0000后 🌿', createdAt: 1, operationId: null, turnId: 'turn' };
    const reply: ChatMessage = { id: 'old-reply', role: 'agent', text: 'First\u0000 suffix.\n', createdAt: 1, operationId: null, turnId: 'turn' };
    const publisher = createChatPublisher(writer.store, 's');
    publisher.publish(input, 'a0'); publisher.publish(reply, 'a1');
    assert.throws(() => publisher.publish({ ...input, text: '前changed后 🌿' }, 'a0'), /source changed/);
    assert.throws(() => publisher.publish({ ...reply, text: 'First changed suffix.\n' }, 'a1'), /reply changed/);
    assert.deepEqual(records, prior);
    const nextInput: ChatMessage = { ...input, id: 'new-input', text: 'new\u0000输入' };
    const nextReply: ChatMessage = { ...reply, id: 'new-reply', text: 'New\u0000 reply.\n' };
    let listener: ((change: ChatChange) => void) | undefined;
    const scopeId = Symbol('fixture');
    let view = { sessionId: 's', activeTurnId: 'turn', messages: [input, reply] } as ChatView;
    const backend = { subscribeSync(fn: typeof listener) { listener = fn; return { scope: scopeId, close() {} }; }, async readSync() { return view; }, nativeSync: nativeFixture([[input, reply]]) } as unknown as SyncChatBackend;
    let failure: string | undefined;
    const progress = transientProgress('g');
    progress.advance = async (expected, change) => (progress.checkpoint = { ...expected, ...change });
    progress.confirm = (ids, currentSignal) => confirmChatPage(writer!, reader, 's', ids, currentSignal);
    progress.verify = (proof, currentSignal) => reader.verifyBoundary(proof, currentSignal);
    feed = await startChatSyncFeed(backend, writer, 's', 'g', reason => { failure = reason; }, progress);
    await waitFor(() => progress.checkpoint.newer !== null || failure !== undefined);
    assert.equal(failure, undefined);
    view = { ...view, messages: [input, reply, nextInput, nextReply] };
    listener?.({ type: 'update', scope: scopeId });
    await waitFor(() => records.length >= 4 || failure !== undefined);
    assert.equal(failure, undefined);
    await waitFor(() => (writer!.store.query({ query: 'SELECT id FROM chat_rows', bindValues: [] }) as unknown[]).length === 4);
    assert.deepEqual(records.slice(0, 2), prior);
    assert.equal(await reader.verifyBoundary(boundary.boundary), true);
    assert.deepEqual(records.map(record => JSON.parse(record.body).args.messageId), ['old-input', 'old-reply', 'new-input', 'new-reply']);
    assert.deepEqual(records.slice(2).map(record => JSON.parse(record.body).args.text), ['new\u0000输入', 'New\u0000 reply.\n']);
    await confirmChatPage(writer, reader, 's', ['new-input', 'new-reply'], signal);
  } finally {
    await feed?.close(); await writer?.close();
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

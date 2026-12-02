#!/usr/bin/env node
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const root = process.argv[process.argv.indexOf('--local-root') + 1];
mkdirSync(root, { recursive: true });
const snapshot = join(root, 'fake-controller-streams.json');
let saved = {};
try { saved = JSON.parse(readFileSync(snapshot, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const streams = new Map(Object.entries(saved).map(([name, records]) => [name, { records, clients: new Set() }]));
const persist = () => writeFileSync(snapshot, JSON.stringify(Object.fromEntries([...streams].map(([name, value]) => [name, value.records]))));
const stream = name => {
  if (!streams.has(name)) streams.set(name, { records: [], clients: new Set() });
  return streams.get(name);
};
function send(target, response, start) {
  const records = target.records.slice(start);
  if (records.length) response.write(`event: batch\ndata: ${JSON.stringify({ records, tail: { seq_num: target.records.length, timestamp: 1 } })}\n\n`);
}
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/health') { response.writeHead(200).end(); return; }
    if (request.method === 'POST' && (url.pathname.endsWith('/basins') || url.pathname.endsWith('/streams'))) {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return;
    }
    const match = /\/streams\/([^/]+)\/records(?:\/(tail))?$/u.exec(url.pathname);
    if (!match) { response.writeHead(404).end(); return; }
    const target = stream(match[1]);
    if (match[2]) { response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ tail: { seq_num: target.records.length, timestamp: 1 } })); return; }
    if (request.method === 'POST') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (body.match_seq_num !== target.records.length) { response.writeHead(412).end(); return; }
      const start = target.records.length;
      for (const record of body.records) target.records.push({ ...record, seq_num: target.records.length, timestamp: 1 });
      persist();
      for (const client of target.clients) send(target, client, start);
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return;
    }
    const start = Number(url.searchParams.get('seq_num') ?? 0);
    if (request.headers.accept?.includes('text/event-stream')) {
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.flushHeaders(); send(target, response, start);
      if (url.searchParams.get('wait') === '0') response.end('data: [DONE]\n\n');
      else { target.clients.add(response); response.on('close', () => target.clients.delete(response)); }
      return;
    }
    const count = Number(url.searchParams.get('count') ?? 100);
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ records: target.records.slice(start, start + count) }));
  } catch { if (!response.headersSent) response.writeHead(500); response.end(); }
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => { for (const target of streams.values()) for (const response of target.clients) response.destroy(); server.close(() => process.exit(0)); });

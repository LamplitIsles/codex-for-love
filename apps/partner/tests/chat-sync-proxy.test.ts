import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createWebServer } from '../runtime/server.ts';
import type { AuthStore } from '../runtime/auth.ts';
import type { Partner } from '../runtime/partner.ts';

test('chat sync enforces owner, session, read-only access and revokes the upstream stream', async () => {
  let upstreamUrl = '', upstreamAuthorization = '', upstreamClosed = false, upstreamFail = false;
  const upstream = createServer((req, res) => {
    upstreamUrl = req.url!; upstreamAuthorization = req.headers.authorization ?? '';
    if (upstreamFail) { res.writeHead(503).end('unavailable'); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: batch\ndata: {}\n\n');
    res.once('close', () => { upstreamClosed = true; });
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const upstreamBase = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;
  let signedIn = true, currentStore = 'session_hash';
  let ready = false, confirmed = true;
  const auth = { authorize: (req: import('node:http').IncomingMessage) => signedIn && req.headers.authorization === 'Bearer owner',
    sameOrigin: (req: import('node:http').IncomingMessage) => !req.headers.origin || req.headers.origin === 'http://owner', close() {} } as unknown as AuthStore;
  const app = createWebServer({ close: async () => {} } as Partner, '.', { auth, chatSync: {
    config: { basin: 'test-basin', token: 'test-secret', basinBase: upstreamBase, lite: true }, storeId: () => currentStore,
    confirm: async () => confirmed,
    recent: async () => ready ? { version: 1, sessionId: 's', generation: 'g', storeId: currentStore, rows: [], truncated: false } : undefined,
  } });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/sync`;
  const headers = { authorization: 'Bearer owner' };
  const query = (storeId: string, s2SeqNum: number | string, live = false) => `?args=${encodeURIComponent(JSON.stringify({ storeId, s2SeqNum, live }))}`;
  try {
    assert.equal((await fetch(base)).status, 401);
    assert.equal((await fetch(base + '/recent')).status, 401);
    assert.equal((await fetch(base + '/recent', { headers })).status, 503);
    assert.equal((await fetch(base + '/recent?x=1', { headers })).status, 400);
    ready = true;
    assert.deepEqual(await (await fetch(base + '/recent', { headers })).json(), { version: 1, sessionId: 's', generation: 'g', storeId: 'session_hash', rows: [], truncated: false });
    assert.equal((await fetch(base, { method: 'HEAD', headers })).status, 200);
    confirmed = false; assert.equal((await fetch(base, { method: 'HEAD', headers })).status, 503); confirmed = true;
    assert.equal((await fetch(base, { method: 'POST', headers })).status, 405);
    assert.equal((await fetch(base + query('another', 0), { headers })).status, 403);
    assert.equal((await fetch(base + query('session_hash', Number.MAX_SAFE_INTEGER), { headers })).status, 403);
    assert.equal((await fetch(base + '?args=bad', { headers })).status, 400);
    assert.equal((await fetch(base + query('session_hash', 0) + '&args=x', { headers })).status, 400);
    assert.equal((await fetch(base, { headers: { ...headers, origin: 'http://other' } })).status, 403);
    const response = await fetch(base + query('session_hash', 4, true), { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(upstreamUrl, /\/streams\/session_hash\/records\?seq_num=5&clamp=true$/u);
    assert.equal(upstreamAuthorization, 'Bearer test-secret');
    const reader = response.body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /event: batch/u);
    currentStore = 'new_session';
    const closed = reader.read();
    assert.equal((await closed).done, true);
    for (let i = 0; i < 30 && !upstreamClosed; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(upstreamClosed, true);
    upstreamFail = true;
    assert.equal((await fetch(base + query('new_session', 'from-start'), { headers })).status, 502);
    const upstreamParams = new URL(upstreamUrl, upstreamBase).searchParams;
    assert.equal(upstreamParams.get('seq_num'), '0'); assert.equal(upstreamParams.get('wait'), '0'); assert.equal(upstreamParams.get('clamp'), 'true');
    signedIn = false;
    assert.equal((await fetch(base, { method: 'HEAD', headers })).status, 401);
  } finally {
    await app.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});

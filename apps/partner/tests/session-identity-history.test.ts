import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture } from './fixture.ts';
import { fixtureImage } from './panels-seed.ts';
import { createWebServer } from './web-server.ts';
import { Store } from '../runtime/store.ts';

test('file and image intake and sticker discovery remain available while chat history is stalled', async () => {
  const f = await fixture(), partner = await f.createPartner();
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const origin = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const sessionId = partner.currentSessionId(), original = Store.prototype.allMessages;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  Store.prototype.allMessages = async function () { await gate; return original.call(this); };
  const headers = { origin, 'content-type': 'application/json' };
  const request = (path: string, init: RequestInit = {}) => fetch(origin + path, { ...init, signal: AbortSignal.timeout(2000) });
  try {
    const manifest = { sessionId, operationId: crypto.randomUUID(), files: [{ id: 'file', name: 'empty.txt', mediaType: 'text/plain', size: 0 }] };
    const reserved = await request('/api/chat/file-operations', { method: 'POST', headers, body: JSON.stringify(manifest) });
    assert.equal(reserved.status, 200);
    const status = await request(`/api/chat/file-operations/${manifest.operationId}`, { headers });
    assert.equal(status.status, 200);
    const missing = await request(`/api/chat/file-operations/${crypto.randomUUID()}`, { headers });
    assert.equal(missing.status, 404);
    const root = `/api/chat/file-operations/${manifest.operationId}`;
    assert.equal((await request(`${root}/files/file`, { method: 'PUT', headers: { origin, 'content-type': 'application/octet-stream' }, body: '' })).status, 204);
    const completed = await request(`${root}/complete`, { method: 'POST', headers: { origin } });
    assert.equal(completed.status, 200);
    const attachmentId = (await completed.json()).files[0].ref.attachmentId as string;
    const download = await request(`/api/chat/files/${attachmentId}`, { headers });
    assert.equal(download.status, 200); assert.equal(await download.text(), '');
    const jpeg = Buffer.from([255, 216, 255, 217]).toString('base64');
    const image = { sessionId, operationId: crypto.randomUUID(), images: [{ id: 'image', order: 0, name: 'image.png', mediaType: 'image/png', original: fixtureImage.toString('base64'), preview: jpeg, model: jpeg }] };
    assert.equal((await request('/api/chat/images', { method: 'POST', headers, body: JSON.stringify(image) })).status, 200);
    assert.equal((await request('/api/chat/images', { method: 'POST', headers, body: JSON.stringify({ ...image, sessionId: 'wrong' }) })).status, 403);
    assert.equal((await request(`/api/stickers/search?sessionId=${encodeURIComponent(sessionId)}&query=x&limit=1`, { headers })).status, 200);
  } finally {
    release(); Store.prototype.allMessages = original; await app.close(); await partner.close(); await f.close();
  }
});

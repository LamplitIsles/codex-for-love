import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, eventually } from './fixture.ts';
import { fixtureImage } from './panels-seed.ts';
import { createWebServer } from './web-server.ts';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { nativeSyncReader } from './native-sync-reader-fixture.ts';

test('authenticated image upload echoes exact draft identities and rejects another session', async () => {
  const f = await fixture(), partner = await f.createPartner();
  const app = createWebServer(partner, join(f.directory, 'assets'), { authorize: async request => request.headers.authorization === 'test-owner' });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const origin = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const sessionId = (await partner.snapshot()).sessionId;
  const input = { sessionId, operationId: crypto.randomUUID(), images: ['draft-a', 'draft-b'].map((id, order) => ({
    id, order, name: 'same.png', mediaType: 'image/png', original: fixtureImage.toString('base64'),
    preview: Buffer.from([255, 216, 255, 217]).toString('base64'), model: Buffer.from([255, 216, 255, 217]).toString('base64'),
  })) };
  const post = (body: unknown, authorization = 'test-owner') => fetch(`${origin}/api/chat/images`, { method: 'POST', headers: { origin, authorization, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post(input, 'foreign')).status, 401);
    assert.equal((await post({ ...input, sessionId: 'foreign' })).status, 403);
    assert.equal((await post({ ...input, images: [input.images[0], { ...input.images[1], id: input.images[0]!.id }] })).status, 400);
    const response = await post(input); assert.equal(response.status, 200);
    const result = await response.json() as { sessionId: string; operationId: string; images: Array<{ id: string; order: number; ref: { attachmentId: string } }> };
    assert.equal(result.sessionId, sessionId); assert.equal(result.operationId, input.operationId);
    assert.deepEqual(result.images.map(({ id, order }) => ({ id, order })), [{ id: 'draft-a', order: 0 }, { id: 'draft-b', order: 1 }]);
    assert.equal(new Set(result.images.map(item => item.ref.attachmentId)).size, 2);
    assert.equal((await partner.snapshot()).messages.length, 0);
  } finally { await app.close(); await f.close(); }
});

test('unfinished images stay hidden and explicit image failures survive restart', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  let partner = await f.createPartner();
  let reader: Awaited<ReturnType<typeof nativeSyncReader>> | undefined;
  try {
    await partner.submit(crypto.randomUUID(), 'pending image');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    const image = { type: 'imageGeneration', id: 'unfinished-image', status: 'in_progress', revisedPrompt: 'fixture', result: '', failure: null, savedPath: null };
    const failed = { ...image, id: 'failed-image' };
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/started', item: image },
      { method: 'item/started', item: failed }, { method: 'item/completed', item: { ...failed, status: 'failed' } }] });
    await eventually(async () => (await partner.snapshot()).results.some(result => result.timeline.some(slot => slot.itemId === failed.id && slot.imageState === 'failed')));
    assert.deepEqual((await createCodexChatBackend(partner).read()).messages.filter(message => message.imageState).map(message => message.imageState), ['failed']);
    await partner.close(); partner = await f.createPartner();
    assert.deepEqual((await createCodexChatBackend(partner).read()).messages.filter(message => message.imageState).map(message => message.imageState), ['failed']);
    reader = await nativeSyncReader(partner);
    await f.streamCommand({ action: 'fail' });
    await eventually(async () => (await createCodexChatBackend(partner).read()).activeTurnId === null);
    await eventually(async () => reader!.rows().some(row => JSON.parse(row.renderJson).imageState === 'failed'));
    assert.deepEqual(reader.rows().flatMap(row => JSON.parse(row.renderJson).imageState ?? []), ['failed']);
  } finally { await reader?.close(); await partner.close(); await f.close(); }
});

test('an unobserved in-progress image snapshot does not claim a recorded start position', async () => {
  const f = await fixture();
  const turn = { id: 'historical-active', status: 'inProgress', itemsView: 'full', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'native-user', clientId: 'input', content: [{ type: 'text', text: 'input' }] },
    { type: 'imageGeneration', id: 'unobserved', status: 'in_progress', revisedPrompt: 'fixture', result: '', failure: null, savedPath: null },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: 2, active: turn.id, turns: [turn] }));
  const partner = await f.createPartner();
  try {
    const view = await createCodexChatBackend(partner).read();
    assert.equal(view.messages.some(message => message.imageState), false);
  } finally { await partner.close(); await f.close(); }
});

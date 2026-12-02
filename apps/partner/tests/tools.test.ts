import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { openChat } from '@lamplit/contracts/client';
import type { ChatMessage, ChatView } from '@lamplit/contracts';
import { fixture, eventually } from './fixture.ts';
import { createWebServer } from './web-server.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';
import { rollDice } from '../runtime/tools/dice-core.ts';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { nativeSyncReader } from './native-sync-reader-fixture.ts';

async function finishedTurn(partner: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['createPartner']>>, operationId: string, image = false) {
  const reader = await nativeSyncReader(partner); let result: { turnId: string; messages: ChatMessage[] } | undefined;
  try {
    await eventually(async () => {
      if ((await partner.snapshot()).typing) return false;
      const rows = reader.rows(), source = rows.find(row => row.messageId === operationId);
      if (!source?.turnId) return false;
      const messages = rows.filter(row => row.turnId === source.turnId).map(row => ({
        id: row.messageId, role: row.role, text: row.text, createdAt: row.createdAt, turnId: row.turnId,
        operationId: row.role === 'user' ? row.messageId : null, ...JSON.parse(row.renderJson),
      } as ChatMessage));
      if (!messages.some(message => image ? !!message.images?.length : message.role === 'agent' && !!message.text)) return false;
      result = { turnId: source.turnId, messages }; return true;
    });
    return result!;
  } finally { await reader.close(); }
}

test('retired snapshot and invalidation endpoints return 404', async () => {
  const f = await fixture(); const partner = await f.createPartner();
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  try {
    for (const path of ['/api/session', '/api/session?before=1', '/api/session?after=1', '/api/events']) {
      assert.equal((await fetch(url + path)).status, 404);
    }
  } finally { await app.close(); await f.close(); }
});

test('a disconnected chat view does not cancel an active native turn', async () => {
  const f = await fixture(); const partner = await f.createPartner();
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  let view: ChatView | undefined;
  const connect = () => openChat(new WebSocket(url.replace('http:', 'ws:') + '/api/chat/socket'), next => { view = next; }, () => {});
  let client = await connect();
  try {
    await f.holdProvider(true); await client.submit({ operationId: randomUUID(), text: 'keep working' }).catch(() => {});
    await eventually(async () => !!view?.activeTurnId);
    const active = view!.activeTurnId;
    client.close(); view = undefined; client = await connect();
    await eventually(async () => view?.activeTurnId === active);
    assert.equal(view!.activeTurnId, active);
  } finally { client.close(); await app.close(); await f.close(); }
});


test('native image creation and editing persist assistant attachments through refresh', async () => {
  const f = await fixture(); const partner = await f.createPartner();
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  try {
    const firstId = randomUUID(); await partner.submit(firstId, 'generate image of a quiet room');
    // An image can appear before its turn ends; each following send needs a new turn.
    const firstTurn = await finishedTurn(partner, firstId, true);
    const firstRef = firstTurn.messages.find(message => message.images?.length)!.images![0]!;
    const first = { id: firstRef.attachmentId, name: firstRef.name, url: `/api/images/${firstRef.attachmentId}` };
    assert.equal(first.name.startsWith('image-image-item-'), true);
    const firstResponse = await fetch(`${url}${first.url}`);
    assert.equal(firstResponse.headers.get('content-type'), 'image/png');
    assert.equal((await firstResponse.arrayBuffer()).byteLength > 0, true);
    const attachmentRoot = partnerPaths(f.workspace).attachments;
    assert.match((await readFile(join(attachmentRoot, `${first.id}.png`))).toString('base64'), /^iVBOR/);
    assert.doesNotMatch(JSON.stringify(firstTurn.messages.find(message => message.id === firstId)), /base64/);
    await partner.historyIdle();
    const library = await (await fetch(`${url}/api/conversation-images?limit=1`)).json() as { images: Array<{ url: string; filename: string; path?: string }> };
    assert.equal(library.images.length, 1);
    assert.equal(library.images[0]?.filename, first.name);
    assert.match(library.images[0]?.url ?? '', /^\/api\/conversation-images\//);
    assert.doesNotMatch(JSON.stringify(library), /attachments/);
    const script = fileURLToPath(new URL('../runtime/companion-mcp.ts', import.meta.url));
    const mcp = new Client({ name: 'test', version: '1.0.0' }); await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [script, f.workspace], stderr: 'ignore' }));
    try {
      const result = await mcp.callTool({ name: 'list_photos', arguments: { limit: 1 } }) as { content: Array<{ text: string }> };
      const page = JSON.parse((result.content[0] as { text: string }).text) as { images: Array<{ filename: string; path: string; directory: string }> };
      assert.deepEqual(page.images.map((image) => image.filename), library.images.map((image) => image.filename));
      assert.equal(page.images[0]?.path, join(attachmentRoot, `${first.id}.png`)); assert.equal(page.images[0]?.directory, attachmentRoot);
    } finally { await mcp.close(); }

    const secondId = randomUUID(); await partner.submit(secondId, 'edit image with a candle');
    const secondTurn = await finishedTurn(partner, secondId, true);
    const secondRef = secondTurn.messages.find(message => message.images?.length)!.images![0]!;
    assert.notEqual(secondRef.attachmentId, first.id);
    for (let index = 0; index < 4; index += 1) {
      const id = randomUUID(); await partner.submit(id, `generate image ${index}`);
      await finishedTurn(partner, id, true);
    }
    await partner.historyIdle();
    const omittedLibrary = await (await fetch(`${url}/api/conversation-images`)).json() as { images: unknown[]; nextCursor?: string };
    assert.equal(omittedLibrary.images.length, 5); assert.ok(omittedLibrary.nextCursor);
    await partner.close();
    const reopened = await f.createPartner();
    assert.equal((await finishedTurn(reopened, firstId, true)).messages.find(message => message.images?.length)!.images![0]!.attachmentId, first.id);
    assert.equal((await finishedTurn(reopened, secondId, true)).messages.find(message => message.images?.length)!.images![0]!.attachmentId, secondRef.attachmentId);
    assert.equal((await reopened.conversationImages()).images.length, 5);
  } finally { await app.close(); await f.close(); }
});

test('event projection and restart reuse saved generated attachments', async t => {
  const f = await fixture(); let partner = await f.createPartner();
  try {
    const firstId = randomUUID();
    await partner.submit(firstId, 'generate image of a quiet room');
    const firstTurn = await finishedTurn(partner, firstId, true);
    const first = firstTurn.messages.find(message => message.images?.length)!.images![0]!;
    await partner.historyIdle();

    const followupId = randomUUID();
    await partner.submit(followupId, 'follow-up text after the image');
    const followupTurn = await finishedTurn(partner, followupId);
    assert.notEqual(followupTurn.turnId, firstTurn.turnId);
    assert.match(followupTurn.messages.find(message => message.role === 'agent' && message.text)?.text ?? '', /^fixture reply/);
    await partner.historyIdle();
    const requestOffset = (await f.requests()).length;
    await partner.snapshot();
    await partner.snapshot();
    const repeated = (await f.requests()).slice(requestOffset);
    const historyCalls = repeated.filter(request => ['thread/turns/list', 'thread/items/list', 'thread/items/read'].includes(String(request.method)));
    t.diagnostic(`two settled snapshots made ${historyCalls.length} native history calls`);
    assert.equal(historyCalls.length, 0);

    for (const name of await readdir(join(f.directory, 'native-images'))) await unlink(join(f.directory, 'native-images', name));
    await partner.close();
    partner = await f.createPartner();
    const restored = await finishedTurn(partner, firstId, true);
    assert.equal((await partner.snapshot()).storageError, false);
    assert.equal(restored.messages.find(message => message.images?.length)!.images![0]!.attachmentId, first.attachmentId);
    const restoredImage = await partner.image(first.attachmentId);
    assert.ok(restoredImage && restoredImage.data.byteLength > 0);
  } finally { await partner.close(); await f.close(); }
});


test('dice validation happens before random drawing', () => {
  assert.deepEqual(rollDice({ count: 2, sides: 6, modifier: -1, label: '判断' }, () => 4),
    { count: 2, sides: 6, rolls: [4, 4], modifier: -1, total: 7, label: '判断' });
  assert.throws(() => rollDice({ sides: 6, count: 0 }, () => { throw new Error('should not draw'); }), /count/);
});

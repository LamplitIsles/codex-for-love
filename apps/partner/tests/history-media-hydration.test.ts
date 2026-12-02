import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CodexAppServerClient } from '@jaminzhou/codex-app-server-client';
import { fixture } from './fixture.ts';
import { fixtureImage } from './panels-seed.ts';
import { createWebServer } from './web-server.ts';

for (const fault of ['turn-empty', 'turn-cycle', 'item-empty', 'item-cycle'] as const) test(`invalid ${fault} continuation keeps partial media private`, { timeout: 20000 }, async () => {
  const f = await fixture();
  const historical = join(f.workspace, '.lamplit', 'historical-media', 'known.png');
  await mkdir(join(f.workspace, '.lamplit', 'historical-media'), { recursive: true });
  await writeFile(historical, fixtureImage);
  const user = (id: string, image = false) => ({ type: 'userMessage', id: `${id}-user`, clientId: `${id}-source`, content: image
    ? [{ type: 'text', text: 'synthetic' }, { type: 'localImage', path: historical }] : [{ type: 'text', text: 'synthetic' }] });
  const voice = (id: string) => ({ type: 'mcpToolCall', id, server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
    result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: 'a'.repeat(64) }) }] } });
  const hidden = (n: number) => ({ type: 'commandExecution', id: `hidden-${n}`, status: 'failed', command: 'synthetic', cwd: f.workspace,
    processId: null, source: 'agent', commandActions: [], aggregatedOutput: 'synthetic', exitCode: 1, durationMs: 1 });
  const prior = { id: 'prior', status: 'completed', startedAt: 1700000000, items: [user('prior', true), voice('prior-voice')] };
  const added = { id: 'added', status: 'completed', startedAt: 1700000001, items: [user('added'), ...Array.from({ length: 24 }, (_, i) => hidden(i)), voice('added-voice')] };
  const last = { id: 'last', status: 'completed', startedAt: 1700000002, items: [user('last')] };
  const save = (turns: object[]) => writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100 }));
  const original = CodexAppServerClient.prototype.call;
  const call = original as unknown as (this: InstanceType<typeof CodexAppServerClient>, method: string, ...args: unknown[]) => Promise<unknown>;
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  let app: ReturnType<typeof createWebServer> | undefined;
  const mcp = new Client({ name: 'media-broken-cursor', version: '1' });
  let brokenCalls = 0;
  const observedCursors = new Set<string>();
  try {
    await save([prior]); partner = await f.createPartner(); await partner.historyIdle();
    const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
    const photos = await partner.conversationImages({});
    assert.equal(photos.images.length, 1);
    assert.equal((await partner.conversationMedia(session, 'voice')).items.length, 1);
    await partner.close(); partner = undefined;
    await save([prior, added, last]);
    CodexAppServerClient.prototype.call = async function (this: InstanceType<typeof CodexAppServerClient>, method: unknown, ...args: unknown[]) {
      const params = args[0] as { cursor?: string; turnId?: string; sortDirection?: string };
      if (method === 'thread/turns/list' && fault.startsWith('turn-') && params.sortDirection === 'asc') {
        const cursor = params.cursor;
        const mapping: Record<string, { native: string; anchor: string; next: string }> = {
          'turn:0:exclusive': { native: 'turn:0:exclusive', anchor: 'cycle:anchor-a', next: 'cycle:a' },
          'cycle:anchor-a': { native: 'turn:1:inclusive', anchor: 'cycle:anchor-a', next: 'cycle:a' },
          'cycle:a': { native: 'turn:1:exclusive', anchor: 'cycle:anchor-b', next: 'cycle:b' },
          'cycle:anchor-b': { native: 'turn:2:inclusive', anchor: 'cycle:anchor-b', next: 'cycle:b' },
          'cycle:b': { native: 'turn:0:exclusive', anchor: 'cycle:anchor-a', next: 'cycle:a' },
        };
        const mapped = cursor && mapping[cursor];
        if (mapped) {
          brokenCalls++;
          observedCursors.add(cursor);
          const page = await call.call(this, method, { ...params, cursor: mapped.native }, ...args.slice(1)) as { data: unknown[]; nextCursor: string | null; backwardsCursor: string | null };
          return { ...page, data: fault === 'turn-empty' ? [] : page.data, nextCursor: mapped.next, backwardsCursor: fault === 'turn-empty' ? null : mapped.anchor };
        }
      }
      if (method === 'thread/items/list' && fault.startsWith('item-') && params.turnId === 'added' && params.sortDirection === 'asc') {
        const cursor = params.cursor;
        const mapped = cursor === 'item:7:exclusive' ? { native: 'item:7:exclusive', next: 'cycle:a' }
          : cursor === 'cycle:a' ? { native: 'item:15:exclusive', next: 'cycle:b' }
          : cursor === 'cycle:b' ? { native: 'item:7:exclusive', next: 'cycle:a' } : undefined;
        if (mapped) {
          brokenCalls++;
          if (cursor) observedCursors.add(cursor);
          const page = await call.call(this, method, { ...params, cursor: mapped.native }, ...args.slice(1)) as { data: unknown[]; nextCursor: string | null; backwardsCursor: string | null };
          return { ...page, data: fault === 'item-empty' ? [] : page.data, nextCursor: mapped.next, backwardsCursor: fault === 'item-empty' ? null : page.backwardsCursor };
        }
      }
      return call.call(this, method as string, ...args);
    } as typeof original;
    partner = await f.createPartner();
    await partner.historyIdle();
    assert.ok(brokenCalls > 0 && brokenCalls < 30, `bounded invalid continuation calls: ${brokenCalls}`);
    if (fault.endsWith('cycle')) assert.ok(observedCursors.has('cycle:a') && observedCursors.has('cycle:b'));
    assert.equal(await partner.historyStore.chatSyncGeneration(session), generation);
    assert.deepEqual((await partner.conversationImages({})).images, photos.images);
    app = createWebServer(partner, join(f.directory, 'assets'));
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    const origin = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    assert.notEqual((await fetch(`${origin}/api/conversation-media?sessionId=${session}&kind=voice`)).status, 200);
    const photoResponse = await fetch(origin + photos.images[0]!.url);
    assert.equal(photoResponse.status, 200);
    assert.deepEqual(Buffer.from(await photoResponse.arrayBuffer()), fixtureImage);
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../runtime/companion-mcp.ts', import.meta.url)), f.workspace], stderr: 'ignore' }));
    assert.equal((await mcp.callTool({ name: 'list_conversation_media', arguments: { kind: 'voice' } })).isError, true);
    assert.notEqual((await mcp.callTool({ name: 'list_photos', arguments: {} })).isError, true);
  } finally {
    CodexAppServerClient.prototype.call = original;
    await mcp.close().catch(() => {}); await app?.close(); await partner?.close(); await f.close();
  }
});

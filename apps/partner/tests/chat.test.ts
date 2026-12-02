import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fixture, eventually } from './fixture.ts';
import { createWebServer } from './web-server.ts';
import { openChat } from '@lamplit/contracts/client';
import type { ChatView } from '@lamplit/contracts';
import { nativeSyncReader } from './native-sync-reader-fixture.ts';

for (const rounds of [16, 31]) for (const advance of [0, 11]) test(`native sync publishes ${rounds} rounds and ${advance} new rounds without manual older`, async () => {
  const f = await fixture();
  const turns = Array.from({ length: rounds }, (_, i) => ({
    id: `history-turn-${i}`, status: 'completed', startedAt: 1700000000 + i, completedAt: 1700000000 + i,
    error: null, items: [
      { type: 'userMessage', id: `history-user-${i}`, clientId: `history-input-${i}`, content: [{ type: 'text', text: `human ${i}` }] },
      { type: 'agentMessage', id: `history-agent-${i}`, text: `partner ${i}`, phase: 'final_answer' },
    ],
  }));
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: 100, turns }));
  const partner = await f.createPartner(), reader = await nativeSyncReader(partner);
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const port = (app.server.address() as { port: number }).port;
  let view: ChatView | undefined;
  const connect = () => openChat(new WebSocket(`ws://127.0.0.1:${port}/api/chat/socket`), value => { view = value; }, () => {});
  let client = await connect();
  try {
    await eventually(async () => !!view && turns.every((_, i) => reader.rows().some(row => row.messageId === `history-agent-${i}`)));
    assert.equal(view!.before, null);
    const sent: string[] = [];
    for (let i = 0; i < advance; i++) {
      const id = crypto.randomUUID(); sent.push(id);
      await partner.submit(id, `new message ${i}`);
      await eventually(async () => (await f.nativeState()).turns.some((turn: { status: string; items: Array<{ clientId?: string }> }) =>
        turn.status === 'completed' && turn.items.some(item => item.clientId === id)));
    }
    await eventually(async () => sent.every(id => reader.rows().some(row => row.messageId === id)));
    client.close(); view = undefined; client = await connect();
    await eventually(async () => !!view); assert.equal(view!.before, null);
    const rows = reader.rows(), historical = rows.filter(row => row.messageId.startsWith('history-'));
    assert.deepEqual(historical.map(row => row.text), turns.flatMap((_, i) => [`human ${i}`, `partner ${i}`]));
    assert.deepEqual(rows.filter(row => sent.includes(row.messageId)).map(row => row.messageId), sent);
    assert.equal(new Set(rows.map(row => JSON.stringify([row.messageId, row.segmentIndex]))).size, rows.length);
  } finally { client.close(); await reader.close(); await app.close(); await f.close(); }
});

test('real Node host and official SDK: completed messages, duplicate admission, steer, stop and rehydrate', async () => {
  const f = await fixture(); await f.holdProvider(true);
  const partner = await f.createPartner();
  const reader = await nativeSyncReader(partner);
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const port = (app.server.address() as { port: number }).port;
  let view: ChatView | undefined;
  let client = await openChat(new WebSocket(`ws://127.0.0.1:${port}/api/chat/socket`), value => { view = value; }, () => {});
  try {
    const input = { operationId: crypto.randomUUID(), text: 'shared Codex protocol' };
    await client.submit(input).catch(() => {}); await client.submit(input).catch(() => {});
    await assert.rejects(client.submit({ ...input, text: 'identity conflict' }));
    await eventually(async () => (await f.requests()).filter(r => r.method === 'turn/start').length === 1);
    assert.equal(view?.messages.filter(m => m.role === 'agent').length, 0);
    const steer = { operationId: crypto.randomUUID(), text: 'additional input' }; await client.submit(steer).catch(() => {});
    await eventually(async () => (await f.requests()).some(r => r.method === 'turn/steer'));
    assert.equal((await client.stop('stale-turn')).stopped, false);
    client.close(); await f.holdProvider(false);
    await eventually(async () => (await partner.snapshot()).results.some(r => r.status === 'completed'));
    client = await openChat(new WebSocket(`ws://127.0.0.1:${port}/api/chat/socket`), value => { view = value; }, () => {});
    await eventually(async () => reader.rows().some(row => row.role === 'agent'));
    assert.equal((await client.lookup(input.operationId))?.state, 'submitted');
    await eventually(async () => view?.activeTurnId === null);
    assert.equal(view!.messages.some(m => m.text === '回复完成'), false);
    const old = view?.activeTurnId;
    await f.holdProvider(true); await client.submit({ operationId: crypto.randomUUID(), text: 'stop me' }).catch(() => {});
    await eventually(async () => !!view?.activeTurnId);
    assert.equal((await client.stop(old ?? 'old-turn')).stopped, false);
    const target = view!.activeTurnId!;
    assert.equal((await client.stop(target)).stopped, true);
    await eventually(async () => reader.rows().some(row => row.turnId === target && row.role === 'notice' && row.text === '已停止回复'));
  } finally { client.close(); await reader.close(); await app.close(); await f.close(); }
});

test('an unobstructed streaming reply reaches native sync before the turn completes', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner(), reader = await nativeSyncReader(partner);
  try {
    await partner.submitNativeDelivery({ operationId: crypto.randomUUID(), text: 'synthetic input' });
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    const itemId = (await f.nativeState()).streamingItem as string;
    await f.streamCommand({ action: 'advance', text: 'First sentence.\n' });
    await eventually(async () => reader.rows().some(row => row.messageId === itemId));
    assert.ok((await f.nativeState()).active);
    const first = reader.rows().filter(row => row.messageId === itemId);
    assert.equal(first.map(row => row.text).join(''), 'First sentence.\n');
    await f.streamCommand({ action: 'complete', text: 'First sentence.\nSecond sentence.' });
    await eventually(async () => reader.rows().filter(row => row.messageId === itemId).map(row => row.text).join('') === 'First sentence.\nSecond sentence.');
    assert.equal(reader.rows().filter(row => row.messageId === itemId)[0]!.orderKey, first[0]!.orderKey);
  } finally { await reader.close(); await partner.close(); await f.close(); }
});


test('each completed message appears while running; consumed input and terminal outcomes survive reconnect', async () => {
  const f = await fixture();
  f.appServer.env.FAKE_CHAT_PHASE_FIXTURE = 'true';
  await f.chatPhase('partial');
  let partner = await f.createPartner();
  let reader = await nativeSyncReader(partner);
  let app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  let port = (app.server.address() as { port: number }).port;
  let view: ChatView | undefined;
  const connect = () => openChat(new WebSocket(`ws://127.0.0.1:${port}/api/chat/socket`), value => { view = value; }, () => {});
  let client = await connect();
  try {
    for (const ending of ['finish', 'fail', 'stop'] as const) {
      await f.chatPhase('partial');
      const input = { operationId: crypto.randomUUID(), text: `phase fixture ${ending}` };
      await client.submit(input).catch(() => {});
      await eventually(async () => !!view?.activeTurnId && view.messages.some(m => m.operationId === input.operationId && m.turnId !== null));
      const turnId = view!.activeTurnId!;
      assert.equal((await client.lookup(input.operationId))?.state, 'submitted');
      assert.equal(view!.messages.filter(m => m.turnId === turnId && m.role === 'agent').length, 0);
      await f.chatPhase('message-completed');
      await eventually(async () => !!view?.messages.some(m => m.turnId === turnId && m.text === 'completed commentary'));
      assert.equal(view!.activeTurnId, turnId);
      assert.equal(view!.messages.filter(m => m.turnId === turnId && m.role === 'agent' && m.textState === 'complete').length, 1);
      assert.equal(view!.messages.some(m => m.text.startsWith('unfinished') && m.textState === 'complete'), false);
      const completedId = view!.messages.find(m => m.turnId === turnId && m.text === 'completed commentary')!.id;
      await eventually(async () => !!view?.messages.some(m => m.turnId === turnId && m.imageState === 'failed'));
      await eventually(async () => (await partner.snapshot()).results.some(r => r.turnId === turnId && r.status === 'failed'));
      assert.equal(view!.messages.some(m => m.turnId === turnId && m.role === 'notice'), false);
      client.close(); view = undefined; client = await connect();
      await eventually(async () => !!view?.messages.some(m => m.id === completedId));
      assert.equal(view!.activeTurnId, turnId);
      if (ending === 'stop') assert.equal((await client.stop(turnId)).stopped, true);
      else await f.chatPhase(ending);
      const status = ending === 'fail' ? '回复失败' : '已停止回复';
      await eventually(async () => view?.activeTurnId === null);
      await eventually(async () => reader.rows().some(row => row.messageId === completedId)
        && (ending === 'finish' || reader.rows().some(row => row.turnId === turnId && row.role === 'notice' && row.text === status)));
      if (ending === 'finish') {
        const native = (await f.nativeState()).turns.find((turn: { id: string }) => turn.id === turnId);
        const failed = native.items.find((item: { type: string; status?: string }) => item.type === 'imageGeneration' && item.status === 'failed');
        const answer = native.items.find((item: { type: string; phase?: string }) => item.type === 'agentMessage' && item.phase === 'final_answer');
        assert.ok(failed && answer);
        assert.ok(native.items.indexOf(failed) < native.items.indexOf(answer));
        const failedId = `image:${createHash('sha256').update(JSON.stringify([turnId, failed.id])).digest('hex')}`;
        await eventually(async () => reader.rows().some(row => row.messageId === failedId) && reader.rows().some(row => row.messageId === answer.id));
        assert.ok(reader.rows().find(row => row.messageId === failedId)!.orderKey < reader.rows().find(row => row.messageId === answer.id)!.orderKey);
      }
      if (ending === 'finish') assert.equal(reader.rows().some(row => row.turnId === turnId && row.role === 'notice'), false);
      assert.equal((await client.lookup(input.operationId))?.state, 'submitted');
      assert.equal('recovery' in view!, false);
      const messages = reader.rows().filter(row => row.turnId === turnId && row.role === 'agent' && !!row.text);
      assert.equal(new Set(messages.map(row => row.messageId)).size, ending === 'finish' ? 2 : 1);
      assert.ok(messages.some(row => row.messageId === completedId));
      assert.equal(messages.some(row => row.text.startsWith('unfinished')), false);
      client.close(); view = undefined;
      if (ending === 'stop') {
        await reader.close(); await app.close(); await partner.close();
        partner = await f.createPartner();
        reader = await nativeSyncReader(partner);
        app = createWebServer(partner, join(f.directory, 'assets'));
        app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
        port = (app.server.address() as { port: number }).port;
      }
      client = await connect();
      await eventually(async () => view?.activeTurnId === null);
      await eventually(async () => reader.rows().some(row => row.messageId === completedId));
      if (ending === 'finish') assert.equal(reader.rows().some(row => row.turnId === turnId && row.role === 'notice'), false);
      else await eventually(async () => reader.rows().some(row => row.turnId === turnId && row.role === 'notice' && row.text === status));
      assert.equal(new Set(reader.rows().filter(row => row.turnId === turnId && row.role === 'agent' && !!row.text).map(row => row.messageId)).size, ending === 'finish' ? 2 : 1);
    }
  } finally { client.close(); await reader.close(); await app.close(); await f.close(); }
});

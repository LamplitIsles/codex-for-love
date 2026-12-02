import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fixture } from './fixture.ts';

const voice = (id: string, digit: string) => ({ type: 'mcpToolCall', id, server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
  result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: digit.repeat(64) }) }] } });

test('native media frontier survives an unchanged long restart and finds a voice beyond hidden items', async t => {
  const f = await fixture(); f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  const hidden = (index: number) => ({ type: 'commandExecution', id: `hidden-${index}`, status: 'failed', command: 'synthetic', cwd: f.workspace,
    processId: null, source: 'agent', commandActions: [], aggregatedOutput: 'synthetic', exitCode: 1, durationMs: 1 });
  const turn = { id: 'long-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'user', clientId: 'source', content: [{ type: 'text', text: 'synthetic' }] },
    ...Array.from({ length: 300 }, (_, i) => hidden(i)),
    { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'synthetic' }, voice('voice-first', 'a'),
  ] };
  const turns: object[] = [turn];
  const save = () => writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 10 }));
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  try {
    await save(); partner = await f.createPartner(); await partner.historyIdle();
    const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
    assert.equal((await partner.conversationMedia(session, 'voice')).items.length, 1);
    await partner.close(); partner = undefined;
    let offset = (await f.requests()).length;
    partner = await f.createPartner(); await partner.historyIdle();
    const restart = (await f.requests()).slice(offset);
    assert.equal((await partner.conversationMedia(session, 'voice')).items.length, 1);
    assert.ok(restart.filter(row => row.method === 'thread/items/list').length <= 3, 'unchanged restart must not expand the long turn');
    assert.equal((await partner.historyStore.mediaScanState(session, generation)).complete, true);
    await partner.close(); partner = undefined;
    turn.items.push(...Array.from({ length: 8 }, (_, i) => hidden(300 + i)), voice('voice-later', 'b'));
    turns.push({ id: 'new-turn', status: 'completed', startedAt: 1700000001, items: [
      { type: 'userMessage', id: 'new-user', clientId: 'new-source', content: [{ type: 'text', text: 'synthetic' }] },
    ] });
    await save(); offset = (await f.requests()).length;
    partner = await f.createPartner(); await partner.historyIdle();
    const result = await partner.conversationMedia(session, 'voice');
    assert.equal(result.items.length, 2);
    assert.equal((await partner.historyStore.mediaScanState(session, generation)).latest?.turnId, 'new-turn');
    t.diagnostic(JSON.stringify({ restartItems: restart.filter(row => row.method === 'thread/items/list').length,
      changedItems: (await f.requests()).slice(offset).filter(row => row.method === 'thread/items/list').length }));
  } finally { await partner?.close(); await f.close(); }
});

test('an unreadable native turn anchor does not replace the generation', async () => {
  const { CodexAppServerClient } = await import('@jaminzhou/codex-app-server-client');
  const f = await fixture();
  const turn = { id: 'saved-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'saved-user', clientId: 'saved-source', content: [{ type: 'text', text: 'synthetic' }] },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 10 }));
  let partner = await f.createPartner();
  const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
  await partner.historyIdle(); await partner.close();
  const original = CodexAppServerClient.prototype.call;
  const call = original as unknown as (this: InstanceType<typeof CodexAppServerClient>, method: string, ...args: unknown[]) => Promise<unknown>;
  CodexAppServerClient.prototype.call = async function (this: InstanceType<typeof CodexAppServerClient>, method: unknown, ...args: unknown[]) {
    if (method === 'thread/turns/list' && (args[0] as { cursor?: string }).cursor) throw new Error('synthetic native temporarily unavailable');
    return call.call(this, method as string, ...args);
  } as typeof original;
  try {
    partner = await f.createPartner(); await partner.historyIdle();
    assert.equal(await partner.historyStore.chatSyncGeneration(session), generation);
    await assert.rejects(partner.conversationMedia(session, 'voice'), /unavailable/);
  } finally { CodexAppServerClient.prototype.call = original; await partner.close(); await f.close(); }
});

test('native media finishes when the S2 service is unavailable', async () => {
  const { createChatSyncController } = await import('../runtime/chat-sync-controller.ts');
  const { join } = await import('node:path');
  const f = await fixture();
  const turn = { id: 'media-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'user', clientId: 'source', content: [{ type: 'text', text: 'synthetic' }] },
    voice('voice', 'a'),
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 10 }));
  const partner = await f.createPartner(), controller = createChatSyncController(partner, f.directory, join(f.directory, 'missing-s2'), { verifyBinary: false });
  try {
    await partner.historyIdle();
    assert.equal(controller.storeId(), undefined);
    const result = await partner.conversationMedia(partner.historySession(), 'voice');
    assert.equal(result.items.length, 1);
    const operationId = crypto.randomUUID();
    await partner.submitNativeDelivery({ operationId, text: 'synthetic' });
    const { eventually } = await import('./fixture.ts');
    await eventually(async () => (await partner.lookupNativeDelivery(operationId))?.state === 'submitted');
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start').length, 1);
  } finally { await controller.close?.(); await partner.close(); await f.close(); }
});

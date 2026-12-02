import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { openChat } from '@lamplit/contracts/client';
import type { ChatView } from '@lamplit/contracts';
import { fixture, eventually } from './fixture.ts';
import { createWebServer } from './web-server.ts';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { Store } from '../runtime/store.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';
import { stageTestFiles } from './file-fixture.ts';
import { fixtureImage } from './panels-seed.ts';
import { readMediaIndexPage, readMediaIndexView } from '../runtime/media-index.ts';
import { nativeSyncReader } from './native-sync-reader-fixture.ts';
import { CodexAppServerClient } from '@jaminzhou/codex-app-server-client';

function traceItemPageCallers() {
  const original = CodexAppServerClient.prototype.call;
  const call = original as unknown as (this: CodexAppServerClient, method: string, ...args: unknown[]) => Promise<unknown>;
  const callers: string[] = [];
  CodexAppServerClient.prototype.call = function (this: CodexAppServerClient, method: string, ...args: unknown[]) {
    if (method === 'thread/items/list') callers.push((new Error().stack ?? '').split('\n').filter(line => line.includes('/runtime/')).slice(0, 4).join(' | '));
    return call.call(this, method, ...args);
  } as typeof original;
  return { callers, restore() { CodexAppServerClient.prototype.call = original; } };
}

test('native summary completion preserves the finalized source and permits the next turn', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_TURN_COMPLETED_SUMMARY = 'true';
  const partner = await f.createPartner();
  try {
    const first = crypto.randomUUID(); await partner.submit(first, 'synthetic');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'complete', text: 'synthetic' });
    await eventually(async () => !(await partner.snapshot()).typing);
    const observed = (await f.requests()).find(row => row.fixtureCompletionView === 'summary');
    assert.equal(observed?.fixtureCompletionItems, 1);
    const reader = await nativeSyncReader(partner);
    try { await eventually(async () => reader.rows().some(row => row.messageId === first)); }
    finally { await reader.close(); }
    const second = crypto.randomUUID(); await partner.submit(second, 'synthetic');
    await eventually(async () => (await f.requests()).some(row => row.method === 'turn/start' && (row.params as { clientUserMessageId?: string }).clientUserMessageId === second));
  } finally { await partner.close(); await f.close(); }
});

test('an accepted receipt remains consumed after its live observed identity is released', async t => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const operationId = crypto.randomUUID(), add = Set.prototype.add;
  let observed: Set<unknown> | undefined;
  Set.prototype.add = function <T>(this: Set<T>, value: T): Set<T> {
    if (value === operationId && (new Error().stack ?? '').includes('at acknowledgeInputIds ')) observed = this as Set<unknown>;
    return add.call(this, value);
  };
  const partner = await f.createPartner();
  try {
    await partner.submitNativeDelivery({ operationId, text: 'synthetic accepted input' });
    await eventually(async () => (await partner.lookupNativeDelivery(operationId))?.state === 'submitted' && !!observed);
    Set.prototype.add = add;
    assert.equal(observed!.delete(operationId), true);
    const active = (await partner.snapshot()).cancellable[0]; assert.ok(active);
    const before = (await f.requests()).length;
    assert.deepEqual(await partner.chatStop(active), { stopped: true });
    const attempt = await partner.historyStore.deliveryAttempt(operationId, partner.historySession());
    assert.equal(attempt?.state, 'accepted');
    assert.equal((await partner.historyStore.pendingMessages()).some(row => row.id === operationId), false);
    const later = (await f.requests()).slice(before);
    assert.equal(later.filter(row => row.method === 'turn/start' || row.method === 'turn/steer').length, 0);
    const pages = later.filter(row => row.method === 'thread/items/list' && (row.params as { turnId?: string }).turnId === active);
    t.diagnostic(`stop interval also observed ${pages.length} native item pages from concurrent work`);
    assert.ok(pages.every(row => Number((row.params as { limit?: number }).limit) <= 8));
  } finally { Set.prototype.add = add; await partner.close(); await f.close(); }
});

test('a late native item with no verified visible rows does not expand its turn', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const hidden = { type: 'reasoning', id: 'late-hidden-item', summary: [], content: [] };
  const turn = { id: 'late-hidden-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'late-hidden-user', clientId: 'late-hidden-source', content: [{ type: 'text', text: 'synthetic' }] }, hidden,
    { type: 'agentMessage', id: 'late-hidden-answer', phase: 'final_answer', text: 'synthetic' },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 100, active: null }));
  const partner = await f.createPartner(), reader = await nativeSyncReader(partner);
  try {
    const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => reader.rows().length === 2);
    const initial = reader.rows().map(row => row.messageId);
    await partner.historyIdle();
    const offset = (await f.requests()).length, version = partner.historyEventVersion();
    await f.streamCommand({ action: 'event', notification: { method: 'item/completed', params: { threadId: session, turnId: turn.id, completedAtMs: Date.now(), item: hidden } } });
    await eventually(async () => partner.historyEventVersion() > version); await partner.historyFence(); await partner.historyIdle();
    const requests = (await f.requests()).slice(offset);
    assert.equal(requests.filter(row => row.method === 'thread/items/list' || row.method === 'thread/items/read').length, 0);
    assert.equal(await partner.historyStore.chatSyncGeneration(session), generation);
    assert.deepEqual(reader.rows().map(row => row.messageId), initial);
  } finally { await reader.close(); await partner.close(); await f.close(); }
});

for (const tampered of [false, true]) test(`a restarted active ${tampered ? 'tampered' : 'proven'} unknown delivery reconciles at the native terminal boundary`, async t => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const input = { operationId: crypto.randomUUID(), text: 'committed active input' };
  const prior = { id: 'prior-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'prior-user', clientId: 'prior-input', content: [{ type: 'text', text: 'prior' }] },
    { type: 'agentMessage', id: 'prior-answer', text: 'prior reply', phase: 'final_answer' },
  ] };
  const save = (turns: object[], active: string | null) => writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 10, active }));
  await save([prior], null);
  try {
    let historyId = '';
    for (let restart = 0; restart < 2; restart++) {
      const partner = await f.createPartner(), app = createWebServer(partner, join(f.directory, 'assets'));
      app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
      let view: ChatView | undefined;
      const client = await openChat(new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`), next => { view = next; }, () => {});
      try {
        await eventually(async () => !!view);
        assert.equal(view!.before, null);
        if (!restart) historyId = await partner.historyStore.chatSyncGeneration(view!.sessionId);
        else {
          assert.equal(await partner.historyStore.chatSyncGeneration(view!.sessionId), historyId);
          assert.equal((await partner.historyStore.deliveryAttempt(input.operationId, view!.sessionId))?.state, 'unknown');
          assert.equal((await partner.snapshot()).typing, true);
          const before = (await f.requests()).length;
          await f.streamCommand({ action: 'complete', text: 'finished after restart' });
          await eventually(async () => partner.historyActiveTurn() === null); await partner.historyFence();
          if (tampered) {
            assert.equal((await partner.historyStore.deliveryAttempt(input.operationId, view!.sessionId))?.state, 'unknown');
            assert.equal(view!.messages.some(message => message.id === input.operationId), false);
            assert.equal(await partner.historyStore.inputSegment(input.operationId), undefined);
            await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, JSON.stringify({ historyContentOverrides: { [input.operationId]: [{ type: 'text', text: input.text }] } }));
            await eventually(async () => (await partner.lookupNativeDelivery(input.operationId))?.state === 'submitted');
          } else await eventually(async () => (await partner.historyStore.deliveryAttempt(input.operationId, view!.sessionId))?.state === 'accepted');
          const reader = await nativeSyncReader(partner);
          try {
            await eventually(async () => reader.rows().some(row => row.messageId === input.operationId)
              && reader.rows().some(row => row.text === 'finished after restart'));
            assert.deepEqual(reader.rows().filter(row => row.turnId === 'active-turn').map(row => row.text), [input.text, 'finished after restart']);
          } finally { await reader.close(); }
          const later = (await f.requests()).slice(before);
          t.diagnostic(`after terminal: ${later.filter(row => row.method === 'thread/turns/list').length} turn pages, ${later.filter(row => row.method === 'thread/items/list').length} item pages`);
          assert.ok(later.filter(row => row.method === 'thread/items/list').every(row => Number((row.params as { limit?: number }).limit) <= 8));
          assert.equal(later.filter(row => row.method === 'turn/start' || row.method === 'turn/steer').length, 0);
        }
      } finally { client.close(); await app.close(); await partner.close(); }
      if (!restart) {
        const store = new Store(partnerPaths(f.workspace).database);
        try { assert.equal((await store.reserveNativeDelivery(input, 'thread-fake', 'test-owner'))?.delivery.state, 'unknown'); }
        finally { await store.close(); }
        await save([prior, { id: 'active-turn', status: 'inProgress', startedAt: 1700000001, items: [
          { type: 'userMessage', id: 'active-user', clientId: input.operationId, content: [{ type: 'text', text: tampered ? 'changed' : input.text }] },
        ] }], 'active-turn');
        f.appServer.env.FAKE_RESUME_ACTIVE = 'true';
      }
    }
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start' || row.method === 'turn/steer').length, 0);
  } finally { await f.close(); }
});

test('restart reconciles a proven terminal unknown delivery into native sync without replay', async () => {
  const f = await fixture();
  const input = { operationId: crypto.randomUUID(), text: 'native committed before the local receipt' };
  const turns = [{ id: 'prior-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'prior-user', clientId: 'prior-input', content: [{ type: 'text', text: 'prior' }] },
    { type: 'agentMessage', id: 'prior-answer', text: 'prior reply', phase: 'final_answer' },
  ] }];
  const save = () => writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 10 }));
  await save();
  try {
    let historyId = '';
    for (let restart = 0; restart < 2; restart++) {
      const partner = await f.createPartner(), app = createWebServer(partner, join(f.directory, 'assets'));
      app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
      let view: ChatView | undefined;
      const client = await openChat(new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`), next => { view = next; }, () => {});
      const reader = await nativeSyncReader(partner);
      try {
        await eventually(async () => !!view);
        assert.equal(view!.before, null);
        await eventually(async () => reader.rows().some(row => row.messageId === 'prior-answer'));
        if (restart) {
          assert.equal(await partner.historyStore.chatSyncGeneration(view!.sessionId), historyId);
          await eventually(async () => reader.rows().some(row => row.messageId === 'committed-answer'));
          assert.deepEqual(reader.rows().filter(row => row.turnId === 'committed-turn').map(row => row.text), [input.text, 'committed reply']);
        } else historyId = await partner.historyStore.chatSyncGeneration(view!.sessionId);
      } finally { await reader.close(); client.close(); await app.close(); await partner.close(); }
      if (!restart) {
        // Recreate a crash after native commit and before the local accepted transition.
        const store = new Store(partnerPaths(f.workspace).database);
        try { assert.equal((await store.reserveNativeDelivery(input, 'thread-fake', 'test-owner'))?.delivery.state, 'unknown'); }
        finally { await store.close(); }
        turns.push({ id: 'committed-turn', status: 'completed', startedAt: 1700000001, items: [
          { type: 'userMessage', id: 'committed-user', clientId: input.operationId, content: [{ type: 'text', text: input.text }] },
          { type: 'agentMessage', id: 'committed-answer', text: 'committed reply', phase: 'final_answer' },
        ] });
        await save();
      }
    }
    const store = new Store(partnerPaths(f.workspace).database);
    try { assert.deepEqual(await store.deliveryAttempt(input.operationId, 'thread-fake'), { attempt: 1, state: 'accepted' }); }
    finally { await store.close(); }
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start' || row.method === 'turn/steer').length, 0);
  } finally { await f.close(); }
});

test('restart serves Chord while tampered, absent and active native deliveries remain unknown', async () => {
  const f = await fixture();
  const tampered = { operationId: crypto.randomUUID(), text: 'original' };
  const absent = { operationId: crypto.randomUUID(), text: 'never proven' };
  const active = { operationId: crypto.randomUUID(), text: 'still active' };
  const prior = { id: 'prior-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'prior-user', clientId: 'prior-input', content: [{ type: 'text', text: 'prior' }] },
    { type: 'agentMessage', id: 'prior-answer', text: 'prior reply', phase: 'final_answer' },
  ] };
  const save = (turns: object[]) => writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 10 }));
  await save([prior]);
  try {
    for (let restart = 0; restart < 2; restart++) {
      const partner = await f.createPartner(), app = createWebServer(partner, join(f.directory, 'assets'));
      app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
      let view: ChatView | undefined;
      const client = await openChat(new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`), next => { view = next; }, () => {});
      try {
        await eventually(async () => !!view);
        assert.equal(view!.before, null);
        if (restart) for (const input of [tampered, absent, active]) {
          assert.deepEqual(await partner.historyStore.deliveryAttempt(input.operationId, 'thread-fake'), { attempt: 1, state: 'unknown' });
        }
      } finally { client.close(); await app.close(); await partner.close(); }
      if (!restart) {
        const store = new Store(partnerPaths(f.workspace).database);
        try {
          for (const input of [tampered, absent, active]) assert.equal((await store.reserveNativeDelivery(input, 'thread-fake', 'test-owner'))?.delivery.state, 'unknown');
        } finally { await store.close(); }
        await save([prior, { id: 'tampered-turn', status: 'completed', startedAt: 1700000001, items: [
          { type: 'userMessage', id: 'tampered-user', clientId: tampered.operationId, content: [{ type: 'text', text: 'changed' }] },
          { type: 'agentMessage', id: 'tampered-answer', text: 'reply', phase: 'final_answer' },
        ] }, { id: 'active-turn', status: 'inProgress', startedAt: 1700000002, items: [
          { type: 'userMessage', id: 'active-user', clientId: active.operationId, content: [{ type: 'text', text: active.text }] },
        ] }]);
      }
    }
    const store = new Store(partnerPaths(f.workspace).database);
    try { for (const input of [tampered, absent, active]) assert.deepEqual(await store.deliveryAttempt(input.operationId, 'thread-fake'), { attempt: 1, state: 'unknown' }); }
    finally { await store.close(); }
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start' || row.method === 'turn/steer').length, 0);
  } finally { await f.close(); }
});

test('a foreign-session native source cannot block the current Chord session or claim its delivery', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_RESUME_ACTIVE = 'true';
  const paths = partnerPaths(f.workspace), foreign = { operationId: crypto.randomUUID(), text: 'synthetic foreign input' };
  await mkdir(paths.managedRoot, { recursive: true });
  const store = new Store(paths.database);
  try { assert.equal((await store.reserveNativeDelivery(foreign, 'foreign-thread', 'test-owner'))?.delivery.state, 'unknown'); }
  finally { await store.close(); }
  const turn = { id: 'foreign-source-turn', status: 'inProgress', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'foreign-user-item', clientId: foreign.operationId, content: [{ type: 'text', text: foreign.text }] },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], active: turn.id, next: 10 }));
  const partner = await f.createPartner(), app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  let view: ChatView | undefined;
  const client = await openChat(new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`), next => { view = next; }, () => {});
  try {
    await eventually(async () => !!view);
    assert.equal(view!.sessionId, 'thread-fake');
    assert.equal(view!.messages.some(message => message.id === foreign.operationId), false);
    assert.equal((await partner.historyStore.deliveryAttempt(foreign.operationId, 'foreign-thread'))?.state, 'unknown');
    assert.equal(await partner.historyStore.inputSegment(foreign.operationId), undefined);
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start' || row.method === 'turn/steer').length, 0);
    const currentId = crypto.randomUUID();
    await client.submit({ operationId: currentId, text: 'synthetic current input' }).catch(() => undefined);
    await eventually(async () => (await client.lookup(currentId))?.state === 'submitted');
    await eventually(async () => view?.messages.some(message => message.id === currentId) === true);
    assert.equal((await f.requests()).filter(row => row.method === 'turn/steer').length, 1);
    assert.equal((await partner.historyStore.deliveryAttempt(foreign.operationId, 'foreign-thread'))?.state, 'unknown');
  } finally { client.close(); await app.close(); await partner.close(); await f.close(); }
});

test('restart proves a terminal delivery with its original staged file and image', async () => {
  const f = await fixture(); let partner = await f.createPartner();
  const operationId = crypto.randomUUID(), sessionId = (await partner.snapshot()).sessionId;
  try {
    const files = await stageTestFiles(partner, sessionId, operationId, [{ id: 'note', name: 'note.txt', mediaType: 'text/plain', bytes: Buffer.from('owned fixture') }]);
    const jpeg = Buffer.from([255, 216, 255, 217]).toString('base64');
    const images = await partner.uploadImages({ sessionId, operationId, images: [{ id: 'image', order: 0, name: 'image.png', mediaType: 'image/png', original: fixtureImage.toString('base64'), preview: jpeg, model: jpeg }] });
    const input = { operationId, text: 'attachment proof', files: files.files.map(file => file.ref), images: images.images.map(image => image.ref) };
    await partner.submitNativeDelivery(input);
    await eventually(async () => (await f.nativeState()).turns.some((turn: { status: string; items: Array<{ clientId?: string }> }) => turn.status === 'completed' && turn.items.some(item => item.clientId === operationId)));
    await partner.close();
    // Model the lost receipt commit while retaining the actual staged and native payloads.
    const db = new DatabaseSync(partnerPaths(f.workspace).database);
    try { assert.equal(db.prepare("UPDATE delivery_attempts SET state='unknown' WHERE operation_id=? AND attempt=1").run(operationId).changes, 1); }
    finally { db.close(); }
    const before = (await f.requests()).filter(row => row.method === 'turn/start' || row.method === 'turn/steer').length;
    partner = await f.createPartner();
    const reader = await nativeSyncReader(partner);
    try {
      await eventually(async () => reader.rows().some(row => row.messageId === operationId));
      const message = reader.rows().find(row => row.messageId === operationId)!;
      const render = JSON.parse(message.renderJson);
      assert.equal(message.text, input.text);
      assert.equal(render.files?.[0]?.attachmentId, input.files[0]?.attachmentId);
      assert.equal(render.images?.[0]?.attachmentId, input.images[0]?.attachmentId);
    } finally { await reader.close(); await partner.close(); }
    const store = new Store(partnerPaths(f.workspace).database);
    try { assert.deepEqual(await store.deliveryAttempt(operationId, sessionId), { attempt: 1, state: 'accepted' }); }
    finally { await store.close(); }
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start' || row.method === 'turn/steer').length, before);
  } finally { await partner.close(); await f.close(); }
});

test('active input stays in live view and becomes append-only history after terminal reconciliation', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_TIMELINE_USER_START = 'true';
  const partner = await f.createPartner(), app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  let view: ChatView | undefined;
  const client = await openChat(new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`), next => { view = next; }, () => {});
  const reader = await nativeSyncReader(partner);
  try {
    await eventually(async () => !!view);
    assert.equal(view!.before, null);
    const operationId = crypto.randomUUID();
    await partner.submit(operationId, 'first input');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'advance', text: 'partial' });
    await eventually(async () => view?.streamingReply?.text === 'partial' || view?.messages.some(message => message.text === 'partial') === true);
    const steer = crypto.randomUUID();
    await partner.submit(steer, 'steered input');
    await eventually(async () => (await partner.snapshot()).messages.some(message => message.id === steer));
    await f.streamCommand({ action: 'next' });
    await f.streamCommand({ action: 'complete', text: 'finished' });
    await eventually(async () => reader.rows().length === 4);
    assert.deepEqual(reader.rows().map(row => row.text), ['first input', 'partial', 'steered input', 'finished']);
  } finally { await reader.close(); client.close(); await app.close(); await f.close(); }
});

test('a reminder and its reply retain their shared facts without a wake projection', async () => {
  const f = await fixture();
  const occurrence = 'alarm:reminder-id:1700000000123';
  const turns = [{ id: 'wake-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'wake-user', clientId: occurrence, content: [{ type: 'text', text: '[Partner self-set reminder; not from the Human or Keet]\nremember this' }] },
    { type: 'agentMessage', id: 'wake-reply', text: 'I remembered.', phase: 'final_answer' },
  ] }];
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 10 }));
  const partner = await f.createPartner(), reader = await nativeSyncReader(partner);
  try {
    await eventually(async () => reader.rows().length === 2);
    const reply = reader.rows().find(row => row.messageId === 'wake-reply');
    const reminder = reader.rows().find(row => row.messageId === occurrence);
    assert.equal(JSON.parse(reply!.renderJson).wake, undefined);
    assert.equal(reply?.turnId, 'wake-turn');
    assert.deepEqual(JSON.parse(reminder!.renderJson).source, { kind: 'reminder', occurrenceId: occurrence, reminderId: 'reminder-id' });
    assert.equal(reminder?.turnId, 'wake-turn');
  } finally { await reader.close(); await partner.close(); await f.close(); }
});

test('a later input in the same long turn removes reminder attribution', async () => {
  const f = await fixture();
  const occurrence = 'alarm:reminder-id:1700000000123';
  const items = [
    { type: 'userMessage', id: 'wake-user', clientId: occurrence, content: [{ type: 'text', text: '[Partner self-set reminder; not from the Human or Keet]\nsynthetic' }] },
    { type: 'agentMessage', id: 'early-reply', text: 'synthetic', phase: 'final_answer' },
    ...Array.from({ length: 101 }, (_, index) => ({ type: 'reasoning', id: `hidden-${index}`, summary: [], content: [] })),
    { type: 'userMessage', id: 'later-user', clientId: 'later-input', content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'agentMessage', id: 'later-reply', text: 'synthetic', phase: 'final_answer' },
  ];
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [{ id: 'mixed-wake-turn', status: 'completed', startedAt: 1700000000, items }], next: 10 }));
  const partner = await f.createPartner(), reader = await nativeSyncReader(partner);
  try {
    await eventually(async () => reader.rows().length === 4);
    assert.equal(JSON.parse(reader.rows().find(row => row.messageId === 'early-reply')!.renderJson).wake, undefined);
    assert.equal(JSON.parse(reader.rows().find(row => row.messageId === 'later-reply')!.renderJson).wake, undefined);
    assert.ok((await f.requests()).filter(row => row.method === 'thread/items/list').length >= 2);
  } finally { await reader.close(); await partner.close(); await f.close(); }
});

for (const terminal of ['fail', 'stop'] as const) test(`native ${terminal} creates a final notice in ordered history`, async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner(), app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  let view: ChatView | undefined;
  const client = await openChat(new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`), next => { view = next; }, () => {});
  const reader = await nativeSyncReader(partner);
  try {
    await eventually(async () => !!view);
    const id = crypto.randomUUID(); await partner.submit(id, 'terminal input');
    await eventually(async () => !!view?.activeTurnId);
    if (terminal === 'fail') await f.streamCommand({ action: 'fail' });
    else assert.equal((await client.stop(view!.activeTurnId!)).stopped, true);
    await eventually(async () => reader.rows().some(row => row.role === 'notice'));
    assert.deepEqual(reader.rows().map(row => row.role), ['user', 'notice']);
    assert.equal(reader.rows()[1]?.text, terminal === 'fail' ? '回复失败' : '已停止回复');
  } finally { await reader.close(); client.close(); await app.close(); await f.close(); }
});

test('native item locators read only requested items in stored order', async t => {
  const f = await fixture();
  f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  const turn = { id: 'located-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'located-user', clientId: 'located-source', content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'functionCallOutput', id: 'unrelated-output', name: 'synthetic', namespace: null, output: 'x'.repeat(1024 * 1024) },
    { type: 'agentMessage', id: 'located-answer', text: 'synthetic', phase: 'final_answer' },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 10 }));
  const partner = await f.createPartner();
  try {
    await partner.historyIdle();
    const before = (await f.requests()).length;
    const items = await partner.historyItems('located-turn', ['located-answer', 'absent', 'located-user']);
    assert.deepEqual(items.map(item => item.id), ['located-user', 'located-answer']);
    const requests = (await f.requests()).slice(before);
    const reads = requests.filter(row => row.method === 'thread/items/read');
    assert.equal(reads.length, 1);
    const responses = requests.filter(row => row.fixtureResponseMethod === 'thread/items/read');
    assert.equal(responses.length, 1);
    t.diagnostic(`native keyed response: ${String(responses[0]!.fixtureResponseBytes)} bytes; omitted item: 1048576 bytes`);
    assert.ok(Number(responses[0]!.fixtureResponseBytes) < 2048, 'unrequested 1 MiB payload must not cross the native RPC boundary');
  } finally { await partner.close(); await f.close(); }
});

test('native item cursors continue backwards and reverse inclusively at the page anchor', async () => {
  const f = await fixture();
  const turn = { id: 'cursor-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'cursor-user', clientId: 'cursor-source', content: [{ type: 'text', text: 'synthetic' }] },
    ...Array.from({ length: 18 }, (_, index) => ({ type: 'agentMessage', id: `cursor-${index}`, text: 'synthetic', phase: 'final_answer' })),
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 10 }));
  const partner = await f.createPartner();
  try {
    const recent = await partner.historyItemPage(turn.id, undefined, 'desc');
    assert.deepEqual(recent.items.map(item => item.id), Array.from({ length: 8 }, (_, index) => `cursor-${17 - index}`));
    assert.ok(recent.nextCursor && recent.backwardsCursor);
    const older = await partner.historyItemPage(turn.id, recent.nextCursor, 'desc');
    assert.equal(older.items[0]?.id, 'cursor-9');
    const reverse = await partner.historyItemPage(turn.id, recent.backwardsCursor, 'asc');
    assert.equal(reverse.items[0]?.id, 'cursor-17');
    assert.equal(reverse.nextCursor, null);
    const anchored = await partner.historyItemPage(turn.id, { type: 'item', itemId: 'cursor-8' }, 'asc');
    assert.equal(anchored.items[0]?.id, 'cursor-9');
    const anchoredReverse = await partner.historyItemPage(turn.id, { type: 'item', itemId: 'cursor-8' }, 'desc');
    assert.equal(anchoredReverse.items[0]?.id, 'cursor-7');
    await assert.rejects(partner.historyItemPage('wrong-turn', { type: 'item', itemId: 'cursor-8' }, 'asc'));
  } finally { await partner.close(); await f.close(); }
});

test('partner startup resolves source metadata without loading every message', async () => {
  const f = await fixture();
  const turns = [{ id: 'metadata-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'metadata-user', clientId: 'metadata-source', content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'agentMessage', id: 'metadata-answer', text: 'synthetic', phase: 'final_answer' },
  ] }];
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 10 }));
  const original = Store.prototype.allMessages;
  let reads = 0;
  Store.prototype.allMessages = async function () { reads++; return original.call(this); };
  try {
    const partner = await f.createPartner();
    try {
      assert.equal(reads, 0, 'startup must not load all local message identities');
      const reader = await nativeSyncReader(partner);
      try {
        await eventually(async () => reader.rows().length === 2);
        assert.deepEqual(reader.rows().map(row => row.messageId), ['metadata-source', 'metadata-answer']);
        assert.equal(reads, 0, 'native feed must not load all local message identities');
      } finally { await reader.close(); }
    } finally { await partner.close(); }
  } finally { Store.prototype.allMessages = original; await f.close(); }
});

test('terminal reply inspection stops after sufficient native evidence while backfill is held', async t => {
  const f = await fixture();
  f.appServer.env.FAKE_VOICE_COUNT = '35';
  f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  f.appServer.env.FAKE_HISTORY_COMMAND_OUTPUT_BYTES = String(2 * 1024 * 1024);
  f.appServer.env.FAKE_FAILED_COMMAND_OUTPUT = 'true';
  const partner = await f.createPartner(), original = Store.prototype.advanceMediaPage;
  const trace = traceItemPageCallers();
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  let view: ChatView | undefined;
  const client = await openChat(new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`), next => { view = next; }, () => {});
  let release!: () => void, entered!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  Store.prototype.advanceMediaPage = async function (...args) {
    if (!held && args[1].current) { held = true; entered(); await gate; }
    return original.apply(this, args);
  };
  try {
    await eventually(async () => !!view);
    const before = (await f.requests()).length;
    trace.callers.length = 0;
    await partner.submit(crypto.randomUUID(), 'send voice');
    await waiting;
    await eventually(async () => !(await partner.snapshot()).typing);
    const firstTurnId = ((await f.nativeState()).turns as Array<{ id: string }>)[0]!.id;
    const calls = (await f.requests()).slice(before);
    const pages = calls.filter(row => row.method === 'thread/items/list');
    const sizes = calls.filter(row => row.fixtureResponseMethod === 'thread/items/list' || row.fixtureResponseMethod === 'thread/items/read').map(row => Number(row.fixtureResponseBytes));
    t.diagnostic(`before backfill release: ${pages.length} item pages, ${calls.filter(row => row.method === 'thread/items/read').length} keyed reads, ${sizes.reduce((sum, size) => sum + size, 0)} response bytes`);
    const scanPages = trace.callers.filter(caller => caller.includes('scanNativeMedia') && !caller.includes('at tail ')).length;
    const contextPages = trace.callers.filter(caller => caller.includes('readNativeTextRounds') || caller.includes('nativeContextFrontier')).length;
    t.diagnostic(`caller attribution: media scan ${scanPages}, context ${contextPages}, total observed ${trace.callers.length}`);
    assert.ok(pages.every(row => Number((row.params as { limit?: number }).limit) <= 8));
    const next = crypto.randomUUID(); await client.submit({ operationId: next, text: 'synthetic next input' }).catch(() => undefined);
    await eventually(async () => (await client.lookup(next))?.state === 'submitted');
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start' && (row.params as { clientUserMessageId?: string }).clientUserMessageId === next).length, 1);
    const throughReceipt = (await f.requests()).slice(before);
    t.diagnostic(`through receipt, including concurrent consumers and in-flight requests: ${throughReceipt.filter(row => row.method === 'thread/items/list').length} item pages, ${throughReceipt.filter(row => row.fixtureResponseMethod === 'thread/items/list' || row.fixtureResponseMethod === 'thread/items/read').reduce((sum, row) => sum + Number(row.fixtureResponseBytes), 0)} response bytes`);
    release(); await partner.historyIdle();
    assert.equal(partner.historyTurns().includes(firstTurnId), false);
  } finally { release(); trace.restore(); Store.prototype.advanceMediaPage = original; client.close(); await app.close(); await partner.close(); await f.close(); }
});

test('a native terminal summary does not expand an arbitrarily long completed turn', async t => {
  const f = await fixture();
  f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_TURN_COMPLETED_SUMMARY = 'true';
  f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  const partner = await f.createPartner(), original = Store.prototype.advanceMediaPage;
  const trace = traceItemPageCallers();
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  let view: ChatView | undefined;
  const client = await openChat(new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`), next => { view = next; }, () => {});
  let release!: () => void, entered!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  try {
    await eventually(async () => !!view);
    await partner.submit(crypto.randomUUID(), 'synthetic');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    const firstTurnId = (await f.nativeState()).active as string;
    const tool = { type: 'commandExecution', id: 'terminal-tool', command: 'synthetic', cwd: f.workspace, processId: null, source: 'agent', status: 'failed', commandActions: [], aggregatedOutput: 'x'.repeat(2 * 1024 * 1024), exitCode: 1, durationMs: 1 };
    const voices = Array.from({ length: 35 }, (_, i) => ({ type: 'mcpToolCall', id: `terminal-voice-${i}`, server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: (i + 1).toString(16).padStart(64, '0') }) }] } }));
    await f.streamCommand({ action: 'timeline', entries: [tool, ...voices].map(item => ({ method: 'item/completed', item })) });
    await partner.historyFence(); await partner.historyIdle();
    trace.callers.length = 0;
    Store.prototype.advanceMediaPage = async function (...args) {
      if (!held && args[1].current) { held = true; entered(); await gate; }
      return original.apply(this, args);
    };
    const before = (await f.requests()).length;
    await f.streamCommand({ action: 'complete', text: 'synthetic final' });
    await waiting; await partner.historyFence();
    const calls = (await f.requests()).slice(before);
    assert.ok(calls.some(row => row.fixtureCompletionView === 'summary'));
    const pages = calls.filter(row => row.method === 'thread/items/list');
    const sizes = calls.filter(row => row.fixtureResponseMethod === 'thread/items/list' || row.fixtureResponseMethod === 'thread/items/read').map(row => Number(row.fixtureResponseBytes));
    t.diagnostic(`terminal summary before backfill release: ${pages.length} item pages, ${calls.filter(row => row.method === 'thread/items/read').length} keyed reads, ${sizes.reduce((sum, size) => sum + size, 0)} response bytes`);
    const scanPages = trace.callers.filter(caller => caller.includes('scanNativeMedia') && !caller.includes('at tail ')).length;
    const mediaTails = trace.callers.filter(caller => caller.includes('at tail ')).length;
    const contextPages = trace.callers.filter(caller => caller.includes('readNativeTextRounds') || caller.includes('nativeContextFrontier')).length;
    t.diagnostic(`caller attribution: media scan ${scanPages}, media tail ${mediaTails}, context ${contextPages}, total observed ${trace.callers.length}`);
    assert.ok(pages.every(row => Number((row.params as { limit?: number }).limit) <= 8));
    const next = crypto.randomUUID(); await client.submit({ operationId: next, text: 'synthetic next input' }).catch(() => undefined);
    await eventually(async () => (await client.lookup(next))?.state === 'submitted');
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start' && (row.params as { clientUserMessageId?: string }).clientUserMessageId === next).length, 1);
    const throughReceipt = (await f.requests()).slice(before);
    t.diagnostic(`through receipt, including concurrent consumers and in-flight requests: ${throughReceipt.filter(row => row.method === 'thread/items/list').length} item pages, ${throughReceipt.filter(row => row.fixtureResponseMethod === 'thread/items/list' || row.fixtureResponseMethod === 'thread/items/read').reduce((sum, row) => sum + Number(row.fixtureResponseBytes), 0)} response bytes`);
    release(); await partner.historyIdle();
    assert.equal(partner.historyTurns().includes(firstTurnId), false);
  } finally { release(); trace.restore(); Store.prototype.advanceMediaPage = original; client.close(); await app.close(); await partner.close(); await f.close(); }
});

test('held native item responses do not block a later Chord receipt after a long terminal turn', async t => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_TURN_COMPLETED_SUMMARY = 'true';
  f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  const originalSet = Map.prototype.set, turnCaches = new Set<Map<unknown, unknown>>();
  let targetTurnId = '';
  const partner = await f.createPartner(), trace = traceItemPageCallers();
  const app = createWebServer(partner, join(f.directory, 'assets'));
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  let view: ChatView | undefined;
  const receipts: Array<{ operationId: string; state: string }> = [];
  const client = await openChat(new WebSocket(`ws://127.0.0.1:${(app.server.address() as { port: number }).port}/api/chat/socket`), next => { view = next; }, () => {}, receipt => { receipts.push(receipt); });
  const controlPath = f.appServer.env.FAKE_SERVER_CONTROL!;
  const control = async (value: object) => { await writeFile(`${controlPath}.next`, JSON.stringify(value)); await rename(`${controlPath}.next`, controlPath); };
  try {
    Map.prototype.set = function (key, value) {
      if (targetTurnId && key === targetTurnId && value && typeof value === 'object'
        && (value as { id?: string }).id === targetTurnId && Array.isArray((value as { items?: unknown }).items)) turnCaches.add(this);
      return originalSet.call(this, key, value);
    };
    await eventually(async () => !!view);
    const first = crypto.randomUUID(); await client.submit({ operationId: first, text: 'synthetic first input' }).catch(() => undefined);
    await eventually(async () => (await client.lookup(first))?.state === 'submitted');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    const turnId = (await f.nativeState()).active as string; targetTurnId = turnId;
    const tool = { type: 'commandExecution', id: 'held-terminal-tool', command: 'synthetic', cwd: f.workspace, processId: null, source: 'agent', status: 'failed', commandActions: [], aggregatedOutput: 'x'.repeat(2 * 1024 * 1024), exitCode: 1, durationMs: 1 };
    const voices = Array.from({ length: 35 }, (_, i) => ({ type: 'mcpToolCall', id: `held-terminal-voice-${i}`, server: 'companion', tool: 'send_voice', arguments: {}, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ kind: 'voice', audioId: (i + 1).toString(16).padStart(64, '0') }) }] } }));
    await f.streamCommand({ action: 'timeline', entries: [tool, ...voices].map(item => ({ method: 'item/completed', item })) });
    await partner.historyFence(); await partner.historyIdle();
    const before = (await f.requests()).length; trace.callers.length = 0;
    const commandId = crypto.randomUUID();
    await control({ holdMethods: ['thread/items/list'], command: { id: commandId, action: 'complete', text: 'synthetic final' } });
    await eventually(async () => { try { return await readFile(join(f.directory, 'command-done'), 'utf8') === commandId; } catch { return false; } });
    await eventually(async () => partner.historyActiveTurn() === null);
    await eventually(async () => (await f.requests()).slice(before).filter(row => row.method === 'thread/items/list').length >= 2);
    const next = crypto.randomUUID(); await client.submit({ operationId: next, text: 'synthetic next input' }).catch(() => undefined);
    await eventually(async () => receipts.some(receipt => receipt.operationId === next && receipt.state === 'submitted'));
    assert.deepEqual(JSON.parse(await readFile(controlPath, 'utf8')).holdMethods, ['thread/items/list']);
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start' && (row.params as { clientUserMessageId?: string }).clientUserMessageId === next).length, 1);
    const held = (await f.requests()).slice(before);
    t.diagnostic(`through receipt with native item responses held: ${held.filter(row => row.method === 'thread/items/list').length} item requests, ${held.filter(row => row.fixtureResponseMethod === 'thread/items/list' || row.fixtureResponseMethod === 'thread/items/read').reduce((sum, row) => sum + Number(row.fixtureResponseBytes), 0)} response bytes; caller traces ${trace.callers.length}`);
    t.diagnostic(`held caller attribution: media ${trace.callers.filter(caller => caller.includes('scanNativeMedia')).length}, context ${trace.callers.filter(caller => caller.includes('readNativeTextRounds') || caller.includes('nativeContextFrontier')).length}`);
    await control({}); await partner.historyIdle();
    assert.equal(partner.historyTurns().includes(turnId), false);
    assert.ok(turnCaches.size > 0);
    assert.ok([...turnCaches].every(cache => !cache.has(turnId)), 'the completed native turn is released after its media pass');
    const settled = (await f.requests()).slice(before);
    t.diagnostic(`after release and history idle: ${settled.filter(row => row.method === 'thread/items/list').length} item requests, ${settled.filter(row => row.fixtureResponseMethod === 'thread/items/list' || row.fixtureResponseMethod === 'thread/items/read').reduce((sum, row) => sum + Number(row.fixtureResponseBytes), 0)} response bytes; includes media and excerpt work`);
  } finally { await control({}); Map.prototype.set = originalSet; trace.restore(); client.close(); await app.close(); await partner.close(); await f.close(); }
});

test('compact excludes a context-only turn changed offline to failed with an unchanged visible tail', async () => {
  const f = await fixture();
  f.config.codex.context_round_limit = 2;
  const turns = [
    { id: 'older-context', status: 'completed', startedAt: 1699999999, items: [
      { type: 'userMessage', id: 'older-user', content: [{ type: 'text', text: 'synthetic older' }] },
      { type: 'userMessage', id: 'older-steer', content: [{ type: 'text', text: 'synthetic older steer' }] },
      { type: 'agentMessage', id: 'older-answer', phase: 'final_answer', text: 'synthetic older answer' },
    ] },
    { id: 'context-only', status: 'completed', startedAt: 1700000000, items: [
      { type: 'userMessage', id: 'unmarked-user', content: [{ type: 'text', text: 'synthetic old marker' }] },
      { type: 'agentMessage', id: 'old-answer', phase: 'final_answer', text: 'synthetic old answer' },
    ] },
    { id: 'visible-tip', status: 'completed', startedAt: 1700000001, items: [
      { type: 'userMessage', id: 'tip-user', clientId: 'tip-source', content: [{ type: 'text', text: 'synthetic recent' }] },
      { type: 'agentMessage', id: 'tip-answer', phase: 'final_answer', text: 'synthetic answer' },
    ] },
  ];
  const save = () => writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100 }));
  await save();
  let partner = await f.createPartner();
  try {
    const sessionId = partner.historySession();
    createCodexChatBackend(partner);
    const generation = await partner.historyStore.chatSyncGeneration(sessionId);
    await partner.close(); turns[1]!.status = 'failed'; await save();
    partner = await f.createPartner();
    createCodexChatBackend(partner);
    assert.equal(await partner.historyStore.chatSyncGeneration(sessionId), generation);
    await f.holdCompaction(true, true);
    const before = (await f.requests()).length;
    await partner.compact();
    const calls = (await f.requests()).slice(before);
    assert.ok(calls.some(row => row.method === 'thread/items/list'));
    assert.ok(calls.filter(row => row.method === 'thread/items/list').every(row => Number((row.params as { limit?: number }).limit) <= 8));
    const bootstrap = JSON.parse(await readFile(join(f.workspace, '.lamplit', 'context-bootstrap.json'), 'utf8')) as { compact: string };
    assert.doesNotMatch(bootstrap.compact, /synthetic old marker/);
    assert.match(bootstrap.compact, /synthetic recent/);
    assert.match(bootstrap.compact, /synthetic older steer/);
    await f.holdCompaction(false);
  } finally { await partner.close(); await f.close(); }
});

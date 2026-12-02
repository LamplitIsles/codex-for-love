import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStorePromise } from '@livestore/livestore';
import { makeAdapter } from '@livestore/adapter-node';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { chatSchema } from '../runtime/chat-events.ts';
import { startChatSyncFeed } from '../runtime/chat-sync-feed.ts';
import { transientProgress } from './chat-sync-progress-fixture.ts';
import type { openChatSyncWriter } from '../runtime/chat-sync-writer.ts';
import { fixture, eventually } from './fixture.ts';

test('late native reply-settled refreshes sync after a held projection race', { timeout: 25_000 }, async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner();
  const store = await createStorePromise({ storeId: 'settled-fixture', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'settled-fixture', storage: { type: 'in-memory' } }) });
  let feed: Awaited<ReturnType<typeof startChatSyncFeed>> | undefined;
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reading = new Promise<void>(resolve => { entered = resolve; });
  try {
    const id = crypto.randomUUID(); await partner.submit(id, 'input');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    let delayedSettled: (() => void) | undefined, settled!: () => void;
    const observed = new Promise<void>(resolve => { settled = resolve; });
    const subscribeChat = partner.subscribeChat.bind(partner);
    partner.subscribeChat = listener => subscribeChat(event => {
      if (event.type === 'reply-settled') { delayedSettled = () => listener(event); settled(); return; }
      listener(event);
    });
    const real = createCodexChatBackend(partner);
    const history = { historyId: await partner.historyStore.chatSyncGeneration(partner.historySession()) };
    let armed = false, failure: string | undefined, failed!: () => void;
    const rejected = new Promise<void>(resolve => { failed = resolve; });
    const backend = { ...real, async readSync(signal?: AbortSignal) {
      if (armed) { armed = false; entered(); await gate; failed(); throw new Error('Chat projection changed during read'); }
      return real.readSync(signal);
    } };
    feed = await startChatSyncFeed(backend, { store } as Awaited<ReturnType<typeof openChatSyncWriter>>, partner.historySession(), history.historyId, reason => { failure = reason; }, transientProgress(history.historyId));
    const native = await f.nativeState();
    const item = native.turns.find((turn: { id: string }) => turn.id === native.active).items.find((value: { id: string }) => value.id === native.streamingItem);
    await f.streamCommand({ action: 'advance', text: 'unfinished' });
    await eventually(async () => (await real.readSync()).messages.some(message => message.id === item.id && message.text === 'unfinished'));
    await new Promise(resolve => setTimeout(resolve, 100));
    const rows = () => store.query({ query: 'SELECT messageId, displayText AS text FROM chat_rows ORDER BY orderKey, segmentIndex', bindValues: [] }) as Array<{ messageId: string; text: string }>;
    assert(!rows().some(row => row.messageId === item.id));
    armed = true;
    await f.streamCommand({ action: 'event', notification: { method: 'item/completed', params: {
      threadId: native.threadId, turnId: native.active, completedAtMs: Date.now(), item: { ...item, text: 'unfinished', phase: 'final_answer' },
    } } });
    await reading; await observed;
    release(); await rejected; await new Promise(resolve => setImmediate(resolve));
    assert(!rows().some(row => row.messageId === item.id), 'the held read failed before settled is delivered');
    assert.ok(delayedSettled); delayedSettled();
    await eventually(async () => !!failure || rows().some(row => row.messageId === item.id && row.text === 'unfinished'), 10000);
    assert.equal(failure, undefined);
    assert.equal(rows().filter(row => row.messageId === item.id).length, 1);
  } finally { release(); await feed?.close(); await store.shutdownPromise(); await partner.close(); await f.close(); }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStorePromise } from '@livestore/livestore';
import { makeAdapter } from '@livestore/adapter-node';
import type { ChatChange } from '@lamplit/contracts/server';
import type { SyncChatBackend } from '../runtime/chat.ts';
import type { ChatMessage, ChatView } from '@lamplit/contracts';
import { chatSchema } from '../runtime/chat-events.ts';
import { startChatSyncFeed } from '../runtime/chat-sync-feed.ts';
import type { openChatSyncWriter } from '../runtime/chat-sync-writer.ts';

test('history backfill and live reply use the same producer and identities', async () => {
  const store = await createStorePromise({ storeId: 'feed-fixture', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'feed-fixture', storage: { type: 'in-memory' } }) });
  let listener: ((change: ChatChange) => void) | undefined;
  const scope = Symbol('fixture');
  const msg = (id: string): ChatMessage => ({ id, role: 'user', text: id, createdAt: 1, operationId: id, turnId: 'turn' });
  let view = { sessionId: 's', messages: [msg('C'), { id: 'reply', role: 'agent', text: 'First.\n', textState: 'streaming', createdAt: 2, operationId: null, turnId: 'turn' }] } as ChatView;
  const backend = {
    subscribeSync(fn: typeof listener) { listener = fn; return { scope, close() { listener = undefined; } }; },
    async read() { return view; },
    async readSync() { return view; },
    async historySyncForSync(input: { kind: string }) {
      return input.kind === 'start' ? { kind: 'start', sessionId: 's', historyId: 'g', records: [{ message: msg('C'), orderKey: '3' }], before: 'older', head: 'head' }
        : { kind: 'older', sessionId: 's', historyId: 'g', records: ['A', 'B'].map(id => ({ message: msg(id), orderKey: id })), before: null };
    },
  } as unknown as SyncChatBackend;
  const rows = () => store.query({ query: 'SELECT messageId, text FROM chat_rows ORDER BY orderKey, segmentIndex', bindValues: [] }) as Array<{ messageId: string; text: string }>;
  let invalidated = false;
  const feed = await startChatSyncFeed(backend, { store } as Awaited<ReturnType<typeof openChatSyncWriter>>, 's', 'g', () => { invalidated = true; });
  try {
    for (let i = 0; i < 50 && rows().length < 4 && !invalidated; i++) await delay(20);
    assert.deepEqual(rows().map(row => row.messageId), ['A', 'B', 'C', 'reply']);
    view = { ...view, messages: [msg('C'), { ...view.messages[1]!, text: 'First.\nSecond.\n', textState: 'complete' }] };
    listener?.({ type: 'update', scope });
    for (let i = 0; i < 50 && rows().length < 5 && !invalidated; i++) await delay(20);
    assert.deepEqual(rows().map(row => row.text), ['A', 'B', 'C', 'First.\n', 'Second.\n']);
    assert.equal(invalidated, false);
  } finally { await feed.close(); await store.shutdownPromise(); }
});

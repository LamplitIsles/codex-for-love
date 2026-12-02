import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStorePromise } from '@livestore/livestore';
import { makeAdapter } from '@livestore/adapter-node';
import { chatSchema, chatSource, replySegmentPublished } from '../runtime/chat-events.ts';
import { assignChatWindow } from '../runtime/chat-order.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chatSyncStoreId, readChatSyncRecent, type ChatSyncScope } from '../runtime/chat-sync-recent.ts';
import { createChatPublisher } from '../runtime/chat-sync-publisher.ts';

test('shared chat events materialize identity, source, media and recent order', async () => {
  const store = await createStorePromise({ storeId: 'fixture', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'fixture', storage: { type: 'in-memory' } }) });
  try {
    const base = { sessionId: 'fixture', operationId: null, turnId: 'turn', createdAt: 1, render: {} };
    const file = { attachmentId: 'a'.repeat(64), name: 'paper.txt', mediaType: 'text/plain', size: 4, availability: 'available' };
    store.commit(chatSource({ ...base, orderKey: '01', messageId: 'user', role: 'user', text: 'hello', operationId: 'op' }));
    store.commit(replySegmentPublished({ ...base, orderKey: '02', messageId: 'reply', segmentIndex: 0, text: 'One.', render: { files: [file] } }));
    store.commit(replySegmentPublished({ ...base, orderKey: '02', messageId: 'reply', segmentIndex: 1, text: 'Two.' }));
    store.commit(chatSource({ ...base, orderKey: '03', messageId: 'media', role: 'agent', text: '', render: { files: [file] } }));
    store.commit(chatSource({ ...base, orderKey: '04', messageId: 'reminder', role: 'user', text: 'check in', render: { source: { kind: 'reminder', reminderId: 'r', occurrenceId: 'occ' } } }));
    const rows = store.query({ query: 'SELECT * FROM chat_rows ORDER BY orderKey, segmentIndex', bindValues: [] }) as Array<Record<string, string>>;
    assert.equal(rows.length, 5); assert.equal(rows[0]!.operationId, 'op');
    assert.deepEqual(rows.map(row => row.eventSeq), ['e1', 'e2', 'e3', 'e4', 'e5']);
    assert.deepEqual(rows.slice(1, 3).map(row => JSON.parse(row.id!)), [['fixture', 'reply', 0], ['fixture', 'reply', 1]]);
    assert.deepEqual(JSON.parse(rows[1]!.renderJson!).files, [file]); assert.deepEqual(JSON.parse(rows[2]!.renderJson!), {});
    assert.equal(rows[3]!.displayText, ''); assert.deepEqual(JSON.parse(rows[3]!.renderJson!).files, [file]);
    assert.equal(JSON.parse(rows[4]!.renderJson!).source.occurrenceId, 'occ');
    const recent = store.query({ query: 'SELECT messageId FROM chat_rows WHERE sessionId = ? ORDER BY orderKey DESC, segmentIndex DESC LIMIT 2', bindValues: ['fixture'] }) as Array<{ messageId: string }>;
    assert.deepEqual(recent.map(row => row.messageId), ['reminder', 'media']);
  } finally { await store.shutdownPromise(); }
});

test('publisher keeps reply segments and input identities across repeated observations', async () => {
  const store = await createStorePromise({ storeId: 'publisher-fixture', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'publisher-fixture', storage: { type: 'in-memory' } }) });
  try {
    const publisher = createChatPublisher(store, 'session');
    const file = { attachmentId: 'a'.repeat(64), name: 'paper.txt', mediaType: 'text/plain', size: 4, availability: 'available' as const };
    const reply = { id: 'reply', role: 'agent' as const, text: 'One.\nTwo.\n', textState: 'streaming' as const, createdAt: 1, operationId: null, turnId: 'turn', files: [file] };
    publisher.publish(reply, 'a1'); publisher.publish({ ...reply, textState: 'complete' }, 'a1');
    publisher.publish({ id: 'media', role: 'agent', text: '', createdAt: 2, operationId: null, turnId: 'turn', files: [file] }, 'a2');
    const input = { id: 'input', role: 'user' as const, text: 'hello', createdAt: 0, operationId: 'op', turnId: 'turn', source: { kind: 'reminder' as const, reminderId: 'r' } };
    publisher.publish(input, 'a0'); publisher.publish(input, 'a0');
    assert.throws(() => publisher.publish(input, 'wrong'), /order changed/u);
    assert.throws(() => publisher.publish({ ...input, id: 'other' }, 'a0'), /order changed/u);
    const rows = store.query({ query: 'SELECT * FROM chat_rows ORDER BY orderKey, segmentIndex', bindValues: [] }) as Array<Record<string, string>>;
    assert.deepEqual(rows.map(row => row.messageId), ['input', 'reply', 'reply', 'media']);
    assert.equal(rows[0]!.operationId, 'op'); assert.equal(JSON.parse(rows[0]!.renderJson!).source.kind, 'reminder');
    assert.deepEqual(JSON.parse(rows[1]!.renderJson!).files, [file]); assert.deepEqual(JSON.parse(rows[2]!.renderJson!), {});
    assert.equal(rows[3]!.displayText, ''); assert.deepEqual(JSON.parse(rows[3]!.renderJson!).files, [file]);
  } finally { await store.shutdownPromise(); }
});

test('recent preview reads a bounded suffix from the current ready materialization', async () => {
  const store = await createStorePromise({ storeId: 'recent-fixture', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'recent-fixture', storage: { type: 'in-memory' } }) });
  try {
    const base = { sessionId: 's', role: 'user' as const, text: 'x', turnId: null, operationId: null, createdAt: 1, render: {} };
    for (let i = 0; i < 35; i++) store.commit(chatSource({ ...base, orderKey: String(i).padStart(3, '0'), messageId: `m${i}` }));
    const scope = { sessionId: 's', generation: 'g', writer: { store }, recentReady: true } as unknown as ChatSyncScope;
    const recent = await readChatSyncRecent(async () => scope);
    assert.equal(recent?.storeId, chatSyncStoreId('s', 'g')); assert.equal(recent?.rows.length, 30);
    assert.equal(recent?.rows[0]?.messageId, 'm5'); assert.equal(recent?.rows.at(-1)?.messageId, 'm34'); assert.equal(recent?.truncated, true);
    assert.equal(Object.hasOwn(recent!.rows[0]!, 'eventSeq'), false);
    assert.equal(await readChatSyncRecent(async () => ({ ...scope, recentReady: false })), undefined);
    let calls = 0;
    assert.equal(await readChatSyncRecent(async () => ++calls === 1 ? scope : { ...scope, generation: 'changed' }), undefined);
    const large = { ...base, sessionId: 'large', text: 'x'.repeat(140 * 1024) };
    store.commit(chatSource({ ...large, orderKey: 'a0', messageId: 'old' }));
    store.commit(chatSource({ ...large, orderKey: 'a1', messageId: 'new' }));
    const largeScope = { ...scope, sessionId: 'large' };
    const limited = await readChatSyncRecent(async () => largeScope);
    assert.deepEqual(limited?.rows.map(row => row.messageId), ['new']); assert.equal(limited?.truncated, true);
    store.commit(chatSource({ ...large, orderKey: 'a2', messageId: 'oversize', text: 'x'.repeat(2 * 1024 * 1024) }));
    await assert.rejects(readChatSyncRecent(async () => largeScope), /exceeds limit/u);
  } finally { await store.shutdownPromise(); }
});

test('a recovered source receives a key between previously published neighbors', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfl-chat-order-'));
  const open = () => createStorePromise({ storeId: 'order-fixture', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'order-fixture', storage: { type: 'fs', baseDirectory: directory } }) });
  let store = await open();
  try {
    const keys = assignChatWindow(['A', 'C'], new Map());
    const common = { sessionId: 's', role: 'user' as const, text: '', turnId: null, operationId: null, createdAt: 1, render: {} };
    for (const messageId of ['A', 'C']) store.commit(chatSource({ ...common, messageId, orderKey: keys.get(messageId)! }));
    await store.shutdownPromise(); store = await open();
    const read = () => store.query({ query: 'SELECT DISTINCT messageId, orderKey FROM chat_rows WHERE sessionId = ?', bindValues: ['s'] }) as Array<{ messageId: string; orderKey: string }>;
    const stored = new Map(read().map(row => [row.messageId, row.orderKey]));
    const inserted = assignChatWindow(['A', 'B', 'C'], stored);
    store.commit(replySegmentPublished({ ...common, messageId: 'B', orderKey: inserted.get('B')!, segmentIndex: 0 }));
    const after = new Map(read().map(row => [row.messageId, row.orderKey]));
    const reused = assignChatWindow(['A', 'B', 'C'], after);
    assert.equal(reused.get('A'), keys.get('A')); assert.equal(reused.get('C'), keys.get('C'));
    assert.ok(reused.get('A')! < reused.get('B')! && reused.get('B')! < reused.get('C')!);
    store.commit(replySegmentPublished({ ...common, messageId: 'B', orderKey: reused.get('B')!, segmentIndex: 1 }));
    const rows = store.query({ query: 'SELECT messageId, orderKey FROM chat_rows WHERE sessionId = ? ORDER BY orderKey, segmentIndex', bindValues: ['s'] }) as Array<{ messageId: string; orderKey: string }>;
    assert.deepEqual(rows.map(row => row.messageId), ['A', 'B', 'B', 'C']);
    assert.equal(rows[1]!.orderKey, rows[2]!.orderKey);
    assert.throws(() => assignChatWindow(['C', 'A'], after), /order changed/u);
  } finally { await store.shutdownPromise(); await rm(directory, { recursive: true, force: true }); }
});

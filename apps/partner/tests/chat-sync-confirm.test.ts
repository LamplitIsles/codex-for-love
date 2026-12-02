import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventSequenceNumber, LiveStoreEvent } from '@livestore/common/schema';
import { confirmChatPage, confirmChatWindow } from '../runtime/chat-sync-confirm.ts';
import type { openChatSyncWriter } from '../runtime/chat-sync-writer.ts';
import type { createS2Records } from '../runtime/s2-records.ts';

function fixture(mode: 'rewind' | 'rebase' | 'mismatch', rawText = 'synthetic', boundaryText = rawText) {
  const id = JSON.stringify(['s', 'message', -1]);
  let row = { id, sessionId: 's', messageId: 'message', orderKey: 'a', segmentIndex: -1,
    createdAt: 1, turnId: 'turn', operationId: 'message', role: 'user', text: 'synthetic', renderJson: '{}', eventSeq: 'e3' };
  const event = (sequence: string, messageId = 'message') => {
    const seqNum = EventSequenceNumber.Client.fromString(sequence);
    return { name: 'v1.ChatSource', args: { sessionId: 's', messageId, orderKey: 'a', createdAt: 1,
      turnId: 'turn', operationId: 'message', role: 'user', text: rawText, render: {} }, seqNum,
    parentSeqNum: EventSequenceNumber.Client.fromGlobal(EventSequenceNumber.Global.make(seqNum.global - 1)), clientId: 'writer', sessionId: 'writer' };
  };
  let opened = 0, yielded = 0, closed = 0;
  const store = {
    query({ query, bindValues }: { query: string; bindValues: unknown[] }) {
      if (query.includes('id IN')) return [{ orderKey: row.orderKey }];
      if (query.includes('WHERE id=?')) return [row];
      return (bindValues[2] as number) < -1 ? [row] : [];
    },
    events() {
      const current = ++opened;
      return { async *[Symbol.asyncIterator]() {
        try {
          if (current === 1 && mode === 'rewind') { yielded++; yield event('e1', 'earlier'); yielded++; yield event('e2', 'earlier'); }
          else if (current === 1 && mode === 'rebase') { row = { ...row, eventSeq: 'e4r1' }; yielded++; yield event('e3', 'other'); }
          else { yielded++; yield event(row.eventSeq, mode === 'mismatch' ? 'other' : 'message'); }
        } finally { closed++; }
      } };
    },
  };
  const boundary = { position: 41, digest: 'a'.repeat(64) };
  const records = {
    async tailBoundary() { const tail = event(row.eventSeq); tail.args.text = boundaryText; return { boundary, event: LiveStoreEvent.Client.toGlobal(tail) }; },
    async verifyBoundary() { return true; },
  };
  return { store, records, boundary, counts: () => ({ opened, yielded, closed }) };
}

for (const mode of ['rewind', 'rebase'] as const) test(`confirmation retries a ${mode} without accepting the wrong event`, async () => {
  const value = fixture(mode);
  const boundary = await confirmChatPage({ store: value.store } as unknown as Awaited<ReturnType<typeof openChatSyncWriter>>,
    value.records as unknown as ReturnType<typeof createS2Records>, 's', ['message'], new AbortController().signal);
  assert.deepEqual(boundary, value.boundary);
  assert.deepEqual(value.counts(), { opened: 3, yielded: 3, closed: 3 }, 'rewound or rebased iterator closes after its first item');
});

test('confirmation rejects a different event when the materialized identity did not move', async () => {
  const value = fixture('mismatch');
  await assert.rejects(confirmChatPage({ store: value.store } as unknown as Awaited<ReturnType<typeof openChatSyncWriter>>,
    value.records as unknown as ReturnType<typeof createS2Records>, 's', ['message'], new AbortController().signal), /Confirmed chat event changed/);
});

test('preview confirmation checks only selected rows and rejects a changed confirmed event', async () => {
  const good = fixture('rewind');
  const id = JSON.stringify(['s', 'message', -1]);
  const proof = await confirmChatWindow({ store: good.store } as unknown as Awaited<ReturnType<typeof openChatSyncWriter>>,
    good.records as unknown as ReturnType<typeof createS2Records>, 's', [id], new AbortController().signal);
  assert.deepEqual(proof, good.boundary);
  assert.deepEqual(good.counts(), { opened: 3, yielded: 3, closed: 3 });
  const changed = fixture('mismatch');
  await assert.rejects(confirmChatWindow({ store: changed.store } as unknown as Awaited<ReturnType<typeof openChatSyncWriter>>,
    changed.records as unknown as ReturnType<typeof createS2Records>, 's', [id], new AbortController().signal), /Confirmed chat event changed/);
});

for (const confirm of [confirmChatPage, confirmChatWindow]) test('confirmation normalizes only row text and keeps the S2 event exact', async () => {
  const args = (value: ReturnType<typeof fixture>) => [
    { store: value.store } as unknown as Awaited<ReturnType<typeof openChatSyncWriter>>,
    value.records as unknown as ReturnType<typeof createS2Records>, 's',
    confirm === confirmChatPage ? ['message'] : [JSON.stringify(['s', 'message', -1])], new AbortController().signal,
  ] as const;
  const good = fixture('rebase', 'syn\u0000thetic');
  assert.deepEqual(await confirm(...args(good)), good.boundary);
  const changed = fixture('rebase', 'syn\u0000different');
  await assert.rejects(confirm(...args(changed)), /Confirmed chat event changed/);
  const physical = fixture('rebase', 'syn\u0000thetic', 'synthetic');
  await assert.rejects(confirm(...args(physical)), /Chat sync S2 boundary changed/);
});

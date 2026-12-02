import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReplySegmenter } from '@lamplit/contracts/reply-chunks';
import { nativeConfirmedTailChanged } from '../runtime/chat-sync-native-verify.ts';
import type { NativeSyncHistory } from '../runtime/chat.ts';

const newer = { turnCursor: 'inclusive', turnId: 'turn', itemId: 'answer', lastMessageId: 'answer' };
const signal = new AbortController().signal;
const fixture = (items: object[], status = 'completed') => ({
  async historyTurnPage() { return { turn: { id: 'turn', status }, backwardsCursor: 'inclusive', nextCursor: null }; },
  async historyItemPage() { return { items, sourceCount: items.length, nextCursor: null }; },
}) as unknown as NativeSyncHistory;

test('confirmed native tail checks only the matching terminal reply segments', async () => {
  const text = Array.from({ length: 500 }, (_, i) => `Synthetic sentence ${i}.`).join('\n');
  const segmenter = createReplySegmenter().update({ sessionId: 'session', sourceId: 'answer', attemptId: 'answer' }, text, true);
  assert.equal(segmenter.status, 'ok'); if (segmenter.status !== 'ok') return;
  const rows = segmenter.segments.slice(-30).map((segment, offset) => ({ messageId: 'answer', turnId: 'turn', role: 'agent',
    segmentIndex: segmenter.segments.length - 30 + offset, text: segment.text }));
  assert.equal(await nativeConfirmedTailChanged(fixture([{ type: 'agentMessage', id: 'answer', phase: 'final_answer', text }]), 'session', newer, rows, signal), false);
  assert.equal(await nativeConfirmedTailChanged(fixture([{ type: 'agentMessage', id: 'answer', phase: 'final_answer', text: text.replace('Synthetic sentence 499.', 'Changed sentence 499.') }]), 'session', newer, rows, signal), true);
  assert.equal(await nativeConfirmedTailChanged(fixture([{ type: 'agentMessage', id: 'different', phase: 'final_answer', text: 'different' }]), 'session', newer, rows, signal), false);
  assert.equal(await nativeConfirmedTailChanged(fixture([{ type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'different' }], 'inProgress'), 'session', newer, rows, signal), false);
  assert.equal(await nativeConfirmedTailChanged(fixture([{ type: 'agentMessage', id: 'answer', phase: 'commentary', text: 'different' }]), 'session', newer, rows, signal), false);
});

test('native tail removes only NUL when comparing reply segments and source rows', async () => {
  const rows = [
    { messageId: 'source', turnId: 'turn', role: 'user', segmentIndex: -1, text: '输入后 🌿' },
    { messageId: 'answer', turnId: 'turn', role: 'agent', segmentIndex: 0, text: '前后.\n' },
  ];
  let source = '输入\u0000后 🌿';
  let answer = '前\u0000后.\n';
  const native = {
    async historyTurnPage() { return { turn: { id: 'turn', status: 'completed' } }; },
    async historyItemPage() { return { items: [{ type: 'agentMessage', id: 'answer', text: answer }, { type: 'userMessage', id: 'source' }], nextCursor: null }; },
    async sourceItem() { return { turn_id: 'turn', item_id: 'source' }; },
    async historySourceInItems() { return 'source'; },
    async project() { return [{ id: 'source', turnId: 'turn', role: 'user', text: source }]; },
  } as unknown as NativeSyncHistory;
  assert.equal(await nativeConfirmedTailChanged(native, 'session', newer, rows, signal), false);
  source = '输入不同后 🌿';
  assert.equal(await nativeConfirmedTailChanged(native, 'session', newer, rows, signal), true);
  source = '输入\u0000后 🌿'; answer = '前不同后.\n';
  assert.equal(await nativeConfirmedTailChanged(native, 'session', newer, rows, signal), true);
});

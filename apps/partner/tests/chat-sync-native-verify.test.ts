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

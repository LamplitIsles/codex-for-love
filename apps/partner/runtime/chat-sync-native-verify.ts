import { createReplySegmenter } from '@lamplit/contracts/reply-chunks';
import { normalizeChatDisplayText } from './chat-events.ts';
import type { NativeSyncHistory } from './chat.ts';
import type { NativeChatSyncProgress } from './store.ts';

export type ConfirmedRow = { messageId: string; segmentIndex: number; turnId: string | null; role: string; text: string };

/** Compare an exact native reply only against the selected materialized segments. */
export function confirmedReplyChanged(sessionId: string, turnId: string, item: Record<string, unknown>, rows: readonly ConfirmedRow[]): boolean {
  if (item.type !== 'agentMessage' || typeof item.id !== 'string' || typeof item.text !== 'string'
    || !(item.phase === undefined || item.phase === null || item.phase === 'final_answer' || item.phase === 'finalAnswer')) return false;
  const matching = rows.filter(row => row.turnId === turnId && row.messageId === item.id && row.role === 'agent' && row.segmentIndex >= 0);
  if (!matching.length) return false;
  const segments = createReplySegmenter().update({ sessionId, sourceId: item.id, attemptId: item.id }, item.text, true);
  if (segments.status !== 'ok') throw new Error('Native reply cannot be verified');
  return matching.some(row => (segments.segments[row.segmentIndex] === undefined || normalizeChatDisplayText(segments.segments[row.segmentIndex]!.text) !== row.text));
}

/** Compare only confirmed preview rows whose exact terminal native item is in the newest physical page. */
export async function nativeConfirmedTailChanged(native: NativeSyncHistory, sessionId: string,
  newer: NativeChatSyncProgress['newer'], rows: readonly ConfirmedRow[], signal: AbortSignal): Promise<boolean> {
  if (!newer || !rows.length) return false;
  const shell = await native.historyTurnPage(newer.turnCursor, 'asc', 'notLoaded', signal);
  if (shell.turn?.id !== newer.turnId) return true; // The official inclusive turn anchor no longer names its turn.
  if (shell.turn.status !== 'completed') return false;
  const page = await native.historyItemPage(shell.turn.id, undefined, 'desc', signal);
  for (const item of page.items) if (confirmedReplyChanged(sessionId, shell.turn.id, item, rows)) return true;
  // A complete physical page can prove its first source without searching an
  // unbounded turn. Reuse the ordinary sync projection so merged inputs and
  // external-source text follow exactly the same rules as publication.
  if (page.nextCursor === null) {
    const items = [...page.items].reverse();
    const userRows = rows.filter(row => row.turnId === shell.turn!.id && row.role === 'user' && row.segmentIndex === -1);
    const itemIds = new Set(items.flatMap(item => item.type === 'userMessage' && typeof item.id === 'string' ? [item.id] : []));
    const matching: ConfirmedRow[] = [];
    for (const row of userRows) {
      const segment = await native.sourceItem(row.messageId);
      if (segment?.turn_id === shell.turn.id && itemIds.has(segment.item_id)) matching.push(row);
    }
    if (matching.length) {
      try {
        const firstSource = await native.historySourceInItems(shell.turn, items);
        if (firstSource) {
          const projected = await native.project(shell.turn, items.filter(item => item.type === 'userMessage'), firstSource, false, signal);
          for (const row of matching) {
            const message = projected.find(value => value.id === row.messageId && value.turnId === shell.turn!.id && value.role === 'user');
            if (message && normalizeChatDisplayText(message.text) !== row.text) return true;
          }
        }
      } catch (error) {
        // A pending or unverifiable admission is not proof of changed history.
        if (!(error instanceof Error) || (error.message !== 'Final history is awaiting delivery reconciliation'
          && error.message !== 'Native first source locator is unavailable')) throw error;
      }
    }
  }
  return false;
}

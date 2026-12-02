import type { ChatMessage } from '@lamplit/contracts';
import type { NativeSyncHistory } from '../runtime/chat.ts';
import type { ChatSyncProgress } from '../runtime/chat-sync-feed.ts';
import type { NativeChatSyncProgress } from '../runtime/store.ts';

/** In-memory feed tests exercise projection and ordering without an S2 transport. */
export function transientProgress(_historyId: string): ChatSyncProgress {
  return {
    checkpoint: { older: null, newer: null, search: null, upstream: null },
    async read() { return this.checkpoint; },
    async confirm(ids) { return ids.length ? { position: 0, digest: '0'.repeat(64) } : null; },
    async verify() { return true; },
    async advance(expected, change) { return { ...expected, ...change }; },
  };
}

/** Native turn/item cursor semantics for focused producer tests. */
export function nativeFixture(turns: ChatMessage[][]): NativeSyncHistory {
  const entries = turns.map((messages, index) => ({ id: `fixture-turn-${index}`, status: 'completed', messages }));
  return {
    async historyTurnPage(cursor, direction = 'desc') {
      const parsed = typeof cursor === 'string' ? /^(inclusive|exclusive):(\d+)$/u.exec(cursor) : null;
      const index = parsed ? Number(parsed[2]) + (parsed[1] === 'exclusive' ? (direction === 'asc' ? 1 : -1) : 0)
        : direction === 'asc' ? 0 : entries.length - 1;
      const turn = entries[index];
      if (!turn) return { turn: undefined, backwardsCursor: null, nextCursor: null } as never;
      return { turn: { id: turn.id, status: turn.status, items: [] }, backwardsCursor: `inclusive:${index}`,
        nextCursor: direction === 'asc' ? (index + 1 < entries.length ? `exclusive:${index}` : null) : (index > 0 ? `exclusive:${index}` : null) } as never;
    },
    async historyItemPage(turnId, cursor, direction = 'asc') {
      const entry = entries.find(turn => turn.id === turnId); if (!entry) throw new Error('Unknown fixture turn');
      let values = entry.messages.map(message => ({ type: 'userMessage', id: message.id, clientId: message.id }));
      if (direction === 'desc') values = values.reverse();
      if (cursor && typeof cursor === 'object') { const at = values.findIndex(item => item.id === cursor.itemId); if (at < 0) throw new Error('Invalid item anchor'); values = values.slice(at + 1); }
      else if (typeof cursor === 'string') values = values.slice(Number(cursor));
      const page = values.slice(0, 8);
      return { items: page, sourceCount: page.length, firstItemId: page[0]?.id, lastItemId: page.at(-1)?.id,
        nextCursor: values.length > 8 ? String((typeof cursor === 'string' ? Number(cursor) : 0) + 8) : null } as never;
    },
    async historyItems(turnId, ids) {
      const entry = entries.find(turn => turn.id === turnId); return (entry?.messages.filter(message => ids.includes(message.id)).map(message => ({ type: 'userMessage', id: message.id, clientId: message.id })) ?? []) as never;
    },
    async historySourceInItems(_turn, items) { return items[0]?.clientId as string | undefined; },
    async sourceItem(id) { const entry = entries.find(turn => turn.messages.some(message => message.id === id)); return entry ? { turn_id: entry.id, item_id: id, segment_index: 0 } as never : undefined; },
    async project(turn, items) { const entry = entries.find(value => value.id === turn.id); return items.flatMap(item => entry?.messages.filter(message => message.id === item.id) ?? []); },
  };
}

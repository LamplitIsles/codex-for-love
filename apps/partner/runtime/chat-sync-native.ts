import { isDeepStrictEqual } from 'node:util';
import type { NativeSyncHistory } from './chat.ts';
import type { NativeChatSyncProgress } from './store.ts';

type Turn = NonNullable<Awaited<ReturnType<NativeSyncHistory['historyTurnPage']>>['turn']>;
type Search = NonNullable<NativeChatSyncProgress['search']>;
type ItemPage = Awaited<ReturnType<NativeSyncHistory['historyItemPage']>>;

/** Find the first accepted source without retaining native item payloads across pages. */
export async function nativeSyncFirstSource(
  native: NativeSyncHistory, turn: Turn, turnCursor: string, saved: Search | null,
  save: (search: Search) => Promise<void>, signal: AbortSignal,
): Promise<{ source?: string; completePage?: ItemPage }> {
  signal.throwIfAborted();
  if (saved && (saved.turnId !== turn.id || saved.turnCursor !== turnCursor)) throw new Error('Chat history changed');
  if (saved?.phase === 'ready') {
    const locator = await native.sourceItem(saved.firstSourceId);
    if (!locator || locator.turn_id !== turn.id || locator.segment_index !== 0) throw new Error('Chat history changed');
    const [item] = await native.historyItems(turn.id, [locator.item_id], signal);
    if (!item || item.id !== locator.item_id || await native.historySourceInItems(turn, [item]) !== saved.firstSourceId) throw new Error('Chat history changed');
    return { source: saved.firstSourceId };
  }
  let cursor = saved?.phase === 'discover' ? saved.itemCursor : undefined;
  if (!saved) {
    const first = await native.historyItemPage(turn.id, undefined, 'asc', signal);
    let source = await native.historySourceInItems(turn, first.items);
    if (source) return { source, ...(!first.nextCursor ? { completePage: first } : {}) };
    if (!first.nextCursor) return { completePage: first };
    const summary = await native.historyTurnPage(turnCursor, 'asc', 'summary', signal);
    if (summary.turn?.id !== turn.id) throw new Error('Chat history changed');
    const candidate = summary.turn.items?.find(item => item.type === 'userMessage' && typeof item.id === 'string' && item.id
      && typeof item.clientId === 'string' && item.clientId);
    if (candidate && typeof candidate.id === 'string') {
      const [item] = await native.historyItems(turn.id, [candidate.id], signal);
      if (item && isDeepStrictEqual(candidate, item)) source = await native.historySourceInItems(turn, [item]);
      if (source) return { source };
    }
    cursor = first.nextCursor;
    await save({ phase: 'discover', turnId: turn.id, turnCursor, itemCursor: cursor });
  }
  while (cursor) {
    signal.throwIfAborted();
    const page = await native.historyItemPage(turn.id, cursor, 'asc', signal);
    const source = await native.historySourceInItems(turn, page.items);
    if (source) {
      await save({ phase: 'ready', turnId: turn.id, turnCursor, firstSourceId: source });
      return { source };
    }
    if (!page.nextCursor) return {};
    if (page.nextCursor === cursor) throw new Error('Invalid native item continuation');
    cursor = page.nextCursor;
    await save({ phase: 'discover', turnId: turn.id, turnCursor, itemCursor: cursor });
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  throw new Error('Invalid native source discovery');
}

type Older = NonNullable<NativeChatSyncProgress['older']>;
type Newer = NonNullable<NativeChatSyncProgress['newer']>;
const terminal = (turn: Turn) => ['completed', 'failed', 'interrupted', 'cancelled'].includes(turn.status ?? '');

type CursorResult = { messages: import('@lamplit/contracts').ChatMessage[]; clearSearch: boolean };

/** An older page is returned in native order, even though it is read backwards. */
export async function nativeSyncOlderPage(
  native: NativeSyncHistory, position: Older | null, search: NativeChatSyncProgress['search'],
  save: (search: Search) => Promise<void>, signal: AbortSignal,
): Promise<CursorResult & { older: Older; initialNewer?: Newer; sharedInputTurnId?: string; source?: { turnId: string; turnCursor: string; firstSourceId: string } }> {
  signal.throwIfAborted();
  if (position?.done) throw new Error('Invalid older history continuation');
  const turnPage = await native.historyTurnPage(search?.turnCursor ?? position?.turnCursor ?? undefined, 'desc', 'notLoaded', signal);
  const turn = turnPage.turn;
  if (!turn) {
    if (search || position?.itemCursor) throw new Error('Chat history changed');
    return { messages: [], clearSearch: false, older: { turnCursor: null, itemCursor: null, done: true, afterMessageId: position?.afterMessageId ?? null } };
  }
  if (!turnPage.backwardsCursor || (search && turn.id !== search.turnId)) throw new Error('Chat history changed');
  const turnCursor = search?.turnCursor ?? turnPage.backwardsCursor;
  // Active items are published by active recovery, which fences streaming
  // and media changes. The finalized cursor catches this turn after it ends.
  if (!terminal(turn)) {
    if (search || position?.itemCursor) throw new Error('Chat history changed');
    return { messages: [], clearSearch: false, older: { turnCursor: turnPage.nextCursor, itemCursor: null,
      done: turnPage.nextCursor === null, afterMessageId: position?.afterMessageId ?? null } };
  }
  const { source, completePage } = await nativeSyncFirstSource(native, turn, turnCursor, search, save, signal);
  if (!source) {
    const tail = !position && !completePage ? await native.historyItemPage(turn.id, undefined, 'desc', signal) : undefined;
    const tailId = completePage?.lastItemId ?? tail?.firstItemId;
    if (tailId !== undefined && (typeof tailId !== 'string' || !tailId)) throw new Error('Invalid native item identity');
    return { messages: [], clearSearch: true, older: { turnCursor: turnPage.nextCursor, itemCursor: null,
      done: turnPage.nextCursor === null, afterMessageId: position?.afterMessageId ?? null },
      ...(!position ? { initialNewer: { turnCursor, turnId: turn.id, itemId: tailId ?? null, lastMessageId: null } } : {}) };
  }
  const nativePage = completePage && !position?.itemCursor
    ? { ...completePage, items: [...completePage.items].reverse(), firstItemId: completePage.lastItemId, lastItemId: completePage.firstItemId }
    : await native.historyItemPage(turn.id, position?.itemCursor ?? undefined, 'desc', signal);
  const messages = await native.project(turn, [...nativePage.items].reverse(), source, !position?.itemCursor && terminal(turn), signal);
  const lastItem = nativePage.firstItemId;
  if (lastItem !== undefined && (typeof lastItem !== 'string' || !lastItem)) throw new Error('Invalid native item identity');
  const initialNewer = { turnCursor, turnId: turn.id, itemId: lastItem ?? null,
    lastMessageId: messages.at(-1)?.id ?? null };
  const older = { turnCursor: nativePage.nextCursor ? turnCursor : turnPage.nextCursor,
    itemCursor: nativePage.nextCursor, done: nativePage.nextCursor === null && turnPage.nextCursor === null,
    afterMessageId: messages[0]?.id ?? position?.afterMessageId ?? null };
  // An empty or skipped turn can carry afterMessageId across a gap. Only
  // accept an overlap with the immediate completed successor, including
  // when resuming a checkpoint without any in-memory turn information.
  const [input, reply] = messages;
  let sharedInputTurnId: string | undefined;
  if (completePage && !position?.itemCursor && turn.status === 'completed' && messages.length === 2
    && input?.id === source && source === position?.afterMessageId && input.operationId === source
    && input.turnId === turn.id && input.role === 'user' && input.text && !input.source
    && !input.images && !input.files && !input.voice && !input.ui && !input.imageState
    && reply?.role === 'agent' && reply.turnId === turn.id && reply.text && reply.textState !== 'streaming') {
    const current = await native.historyTurnPage(turnCursor, 'asc', 'notLoaded', signal);
    if (current.turn?.id !== turn.id || current.turn.status !== 'completed' || !current.nextCursor) throw new Error('Chat history changed');
    const next = await native.historyTurnPage(current.nextCursor, 'asc', 'notLoaded', signal);
    if (next.turn?.status === 'completed' && next.turn.id !== turn.id) sharedInputTurnId = next.turn.id;
  }
  return { messages, older, initialNewer, sharedInputTurnId, clearSearch: nativePage.nextCursor === null,
    ...(nativePage.nextCursor ? { source: { turnId: turn.id, turnCursor, firstSourceId: source } } : {}) };
}

/** Read after the exact item anchor; never derive a cursor from an ordinal. */
export async function nativeSyncNewerPage(
  native: NativeSyncHistory, position: Newer, search: NativeChatSyncProgress['search'],
  save: (search: Search) => Promise<void>, signal: AbortSignal,
): Promise<CursorResult & { newer: Newer; caughtUp?: boolean; firstSourceId?: string }> {
  signal.throwIfAborted();
  const turnPage = await native.historyTurnPage(position.turnCursor, 'asc', 'notLoaded', signal);
  const turn = turnPage.turn;
  if (!turn || turn.id !== position.turnId) throw new Error('Chat history changed');
  if (search && (search.turnId !== turn.id || search.turnCursor !== position.turnCursor)) throw new Error('Chat history changed');
  const { source, completePage } = await nativeSyncFirstSource(native, turn, position.turnCursor, search, save, signal);
  if (!source && !terminal(turn)) throw new Error('Final history is awaiting delivery reconciliation');
  const items = completePage && !position.itemId ? completePage
    : await native.historyItemPage(turn.id, position.itemId ? { type: 'item', itemId: position.itemId } : undefined, 'asc', signal);
  if (items.sourceCount) {
    const lastItem = items.lastItemId;
    if (typeof lastItem !== 'string' || !lastItem) throw new Error('Invalid native item identity');
    const messages = source ? await native.project(turn, items.items, source, items.nextCursor === null && terminal(turn), signal) : [];
    return { messages, newer: { ...position, itemId: lastItem, lastMessageId: messages.at(-1)?.id ?? position.lastMessageId }, clearSearch: false,
      ...(source ? { firstSourceId: source } : {}) };
  }
  const messages = source && terminal(turn) ? await native.project(turn, [], source, true, signal) : [];
  if (!turnPage.nextCursor) return { messages, newer: { ...position, lastMessageId: messages.at(-1)?.id ?? position.lastMessageId }, clearSearch: true, caughtUp: true };
  const next = await native.historyTurnPage(turnPage.nextCursor, 'asc', 'notLoaded', signal);
  if (!next.turn || !next.backwardsCursor || next.turn.id === turn.id) throw new Error('Chat history changed');
  return { messages, newer: { turnCursor: next.backwardsCursor, turnId: next.turn.id, itemId: null,
    lastMessageId: messages.at(-1)?.id ?? position.lastMessageId }, clearSearch: true };
}

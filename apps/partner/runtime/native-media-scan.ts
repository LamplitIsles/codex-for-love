import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Partner } from './partner.ts';
import { HistoryScanMismatch, type MediaScanState, type MediaTurnTail } from './store.ts';
import { nativeContinuationGuard } from './native-continuation.ts';

export class NativeMediaHistoryChanged extends Error {
  constructor() { super('Media native history changed'); }
}

/** Only media-relevant fields of the newest physical page enter this proof. */
function mediaTail(turn: { status?: string | null }, page: Awaited<ReturnType<Partner['historyItemPage']>>): MediaTurnTail {
  const relevant = page.items.flatMap<Record<string, unknown>>(item => {
    if (item.type === 'userMessage') {
      const images = Array.isArray(item.content) ? item.content.flatMap(value => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
        const part = value as Record<string, unknown>;
        return part.type === 'localImage' && typeof part.path === 'string' ? [part.path] : [];
      }) : [];
      return [{ id: item.id, type: item.type, clientId: item.clientId, images }];
    }
    if (item.type === 'imageGeneration') return [{ id: item.id, type: item.type, status: item.status, savedPath: item.savedPath,
      resultHash: typeof item.result === 'string' ? createHash('sha256').update(item.result).digest('hex') : null }];
    if (item.type !== 'mcpToolCall' || item.server !== 'companion') return [];
    if (item.tool === 'send_voice') return [{ id: item.id, type: item.type, tool: item.tool, status: item.status, result: item.result }];
    if (item.tool !== 'send_sticker') return [];
    const result = item.result && typeof item.result === 'object' && !Array.isArray(item.result) ? item.result as Record<string, unknown> : {};
    const content = Array.isArray(result.content) ? result.content : [];
    const first = content[0] && typeof content[0] === 'object' && !Array.isArray(content[0]) ? content[0] as Record<string, unknown> : {};
    const text = typeof first.text === 'string' && first.text.length <= 8192 ? first.text : null;
    const second = content[1] && typeof content[1] === 'object' && !Array.isArray(content[1]) ? content[1] as Record<string, unknown> : {};
    return [{ id: item.id, type: item.type, tool: item.tool, status: item.status, isError: result.isError, text,
      count: content.length, secondType: second.type, secondMime: second.mimeType, secondLength: typeof second.data === 'string' ? second.data.length : null }];
  });
  return { lastItemId: page.firstItemId ?? null,
    lastPageHash: createHash('sha256').update(JSON.stringify([turn.status ?? null, page.sourceCount, page.firstItemId ?? null, page.lastItemId ?? null, relevant])).digest('hex') };
}

/** One native media pass has its own durable cursor and never waits for S2. */
export async function scanNativeMedia(partner: Partner, session: string, historyId: string, signal: AbortSignal, restartCurrent = false,
  boundaryChecked: () => void = () => {}): Promise<void> {
  const store = partner.historyStore;
  const sameScope = () => !signal.aborted && partner.historyStore === store && partner.historySession() === session;
  let state = await store.mediaScanState(session, historyId);
  let targets = await partner.historyMediaTargets(historyId);
  const photoCollection = targets.targets[0]!.collectionId;
  const version = partner.historyMediaVersion();
  const guard = () => {
    targets.beforeCommit();
    if (!sameScope() || partner.historyMediaVersion() !== version) throw new HistoryScanMismatch('Media scan changed');
  };
  const turnPage = (cursor?: string, direction: 'asc' | 'desc' = 'asc') => partner.historyTurnPage(cursor, direction, 'notLoaded', signal);
  const tail = async (turn: NonNullable<Awaited<ReturnType<Partner['historyTurnPage']>>['turn']>) => mediaTail(turn, await partner.historyItemPage(turn.id, undefined, 'desc', signal));
  let start: string | undefined = state.nextTurnCursor ?? undefined;
  if (state.complete && !state.current) {
    const newest = await turnPage(undefined, 'desc'); guard();
    if (!newest.turn) {
      if (state.latest) throw new NativeMediaHistoryChanged();
      state = await store.publishMediaBoundary(session, state, targets.view, guard);
      await partner.historyMediaPublished(historyId); boundaryChecked(); return;
    }
    if (!state.latest) {
      // A previously verified empty thread may have acquired its first turn.
      start = undefined;
    } else {
    const previous = await turnPage(state.latest.turnCursor, 'asc'); guard();
    if (previous.turn?.id !== state.latest.turnId) throw new NativeMediaHistoryChanged();
    const currentTail = await tail(previous.turn); guard();
    const unchanged = isDeepStrictEqual(currentTail, { lastItemId: state.latest.lastItemId, lastPageHash: state.latest.lastPageHash });
    if (newest.turn.id === state.latest.turnId && newest.turn.status !== 'inProgress' && unchanged) {
      state = await store.publishMediaBoundary(session, state, targets.view, guard);
      await partner.historyMediaPublished(historyId); boundaryChecked(); return;
    }
    if (!unchanged || (newest.turn.id === state.latest.turnId && newest.turn.status === 'inProgress')) start = state.latest.turnCursor;
    else {
      if (!previous.nextCursor) throw new Error('Media native boundary is temporarily inconsistent');
      start = previous.nextCursor;
    }
    }
  }
  // A reader may wait for the bounded rebind above, but never for the
  // potentially complete history pass below.
  boundaryChecked();
  // A pass writes several transactions. Retire the previous live owner
  // before the first page so the standalone reader cannot observe a partial
  // membership; the photo publication remains independent.
  await partner.historyMediaPrepareScan(historyId);
  targets = await partner.historyMediaTargets(historyId);
  guard();
  const checkTurnContinuation = nativeContinuationGuard('turn');
  for (;;) {
    signal.throwIfAborted(); guard();
    let shell = state.current ? await turnPage(state.current.turnCursor, 'asc') : await turnPage(start, 'asc');
    const turn = shell.turn;
    if (!turn) {
      if (state.current) throw new NativeMediaHistoryChanged();
      if (start) throw new Error('Media native continuation is unavailable');
      state = await store.publishMediaBoundary(session, state, targets.view, guard);
      await partner.historyMediaPublished(historyId); return;
    }
    if (!shell.backwardsCursor) throw new Error('Media native cursor is unavailable');
    if (state.current && state.current.turnId !== turn.id) throw new NativeMediaHistoryChanged();
    if (!state.current) state = await store.beginMediaTurn(session, state, { turnId: turn.id, turnCursor: shell.backwardsCursor }, photoCollection, guard);
    else if (restartCurrent || turn.status === 'inProgress') {
      state = await store.beginMediaTurn(session, state, { turnId: turn.id, turnCursor: state.current.turnCursor }, photoCollection, guard);
      restartCurrent = false;
    }
    if (state.current!.photoCollection !== photoCollection) throw new HistoryScanMismatch('Media collection changed');
    let checkItemContinuation = nativeContinuationGuard('item');
    for (;;) {
      signal.throwIfAborted(); guard();
      const page = state.current!.page;
      if (page.phase === 'end') break;
      const native = await partner.historyItemPage(turn.id, page.cursor ?? undefined, 'asc', signal); guard();
      if (page.phase === 'source') {
        const source = await partner.historySourceInItems(turn, native.items); guard();
        if (!source) {
          checkItemContinuation(page.cursor, native.nextCursor);
          state = await store.advanceMediaPage(session, state, native.nextCursor ? { phase: 'source', cursor: native.nextCursor } : { phase: 'end' }, [], guard);
        } else if (page.cursor !== null) {
          state = await store.advanceMediaPage(session, state, { phase: 'items', cursor: null, firstSourceId: source, sourceOffset: 0 }, [], guard);
          checkItemContinuation = nativeContinuationGuard('item');
        } else {
          checkItemContinuation(page.cursor, native.nextCursor);
          const batch = await partner.historyProjectionBatch(turn, native.items, source, () => sameScope() && partner.historyMediaVersion() === version);
          guard(); batch.beforeCommit?.();
          state = await store.advanceMediaPage(session, state, native.nextCursor ? { phase: 'items', cursor: native.nextCursor, firstSourceId: source, sourceOffset: batch.sourceCount } : { phase: 'end' }, batch.media.flatMap(group => group.entries), () => { guard(); batch.beforeCommit?.(); });
        }
      } else {
        checkItemContinuation(page.cursor, native.nextCursor);
        const batch = await partner.historyProjectionBatch(turn, native.items, page.firstSourceId, () => sameScope() && partner.historyMediaVersion() === version, true, page.sourceOffset);
        guard(); batch.beforeCommit?.();
        state = await store.advanceMediaPage(session, state, native.nextCursor ? { phase: 'items', cursor: native.nextCursor, firstSourceId: page.firstSourceId, sourceOffset: page.sourceOffset + batch.sourceCount } : { phase: 'end' }, batch.media.flatMap(group => group.entries), () => { guard(); batch.beforeCommit?.(); });
      }
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    while (await store.pruneMediaTurn(session, state, guard) === 128) await new Promise<void>(resolve => setImmediate(resolve));
    // Check the same anchored turn again before deciding whether the pass is complete.
    shell = await turnPage(state.current!.turnCursor, 'asc'); guard();
    if (shell.turn?.id !== turn.id || shell.turn.status !== turn.status) throw new HistoryScanMismatch('Media scan changed');
    checkTurnContinuation(start, shell.nextCursor);
    const latestTail = shell.nextCursor ? null : await tail(shell.turn); guard();
    state = await store.finishMediaTurn(session, state, shell.nextCursor, latestTail, shell.nextCursor ? undefined : targets.view, guard);
    partner.historyReleaseTurn(turn.id);
    if (!shell.nextCursor) { await partner.historyMediaPublished(historyId); return; }
    start = shell.nextCursor;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

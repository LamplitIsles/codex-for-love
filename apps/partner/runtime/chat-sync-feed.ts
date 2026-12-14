import type { ChatMessage, ChatView } from '@lamplit/contracts';
import type { ChatChange } from '@lamplit/contracts/server';
import type { SyncChatBackend } from './chat.ts';
import { assignChatWindow } from './chat-order.ts';
import { ChatRecordTooLarge, createChatPublisher } from './chat-sync-publisher.ts';
import type { openChatSyncWriter } from './chat-sync-writer.ts';
import type { NativeChatSyncProgress } from './store.ts';
import { nativeSyncOlderPage, nativeSyncNewerPage } from './chat-sync-native.ts';
import type { S2Boundary } from './s2-records.ts';
import { isDeepStrictEqual } from 'node:util';

type Writer = Awaited<ReturnType<typeof openChatSyncWriter>>;
export type ChatSyncProgress = {
  checkpoint: NativeChatSyncProgress;
  read(): Promise<NativeChatSyncProgress>;
  confirm(messageIds: readonly string[], signal: AbortSignal): Promise<S2Boundary | null>;
  verify(boundary: S2Boundary, signal: AbortSignal): Promise<boolean>;
  advance(expected: NativeChatSyncProgress, change: Partial<NativeChatSyncProgress>): Promise<NativeChatSyncProgress>;
};
export type ChatSyncFailure = 'scope_changed' | 'record_too_large' | 'order_changed' | 'projection_failed';
export function chatSyncDiagnostics(error: unknown): { bytes: number; messageId: string } | undefined {
  return error instanceof ChatRecordTooLarge ? { bytes: error.bytes, messageId: error.messageId } : undefined;
}
export function chatSyncFailure(error: unknown): ChatSyncFailure {
  const message = error instanceof Error ? error.message : '';
  if (message === 'Chat session changed' || message === 'Chat history changed' || message === 'History session changed' || message === 'Wrong session') return 'scope_changed';
  if (message === 'Chat event exceeds S2 record limit') return 'record_too_large';
  if (message === 'Published chat order changed') return 'order_changed';
  return 'projection_failed';
}

/** One serialized producer shares identities between native history and live observations. */
export async function startChatSyncFeed(backend: SyncChatBackend, writer: Writer, sessionId: string, generation: string, invalid: (reason: ChatSyncFailure, diagnostics?: { bytes: number; messageId: string }) => void, progress: ChatSyncProgress) {
  const publisher = createChatPublisher(writer.store, sessionId);
  const abort = new AbortController();
  let stopped = false, initialized = false, recentReady = false, refresh = false, catchingUp = true, queued = Promise.resolve();
  // These reads use the row primary key and session/order index. They describe
  // the local projection only; they are not remote durable checkpoints.
  const lookup = (messageId: string): string | undefined => {
    const rows = writer.store.query({ query: 'SELECT orderKey FROM chat_rows WHERE id IN (?, ?)', bindValues: [JSON.stringify([sessionId, messageId, -1]), JSON.stringify([sessionId, messageId, 0])] }) as Array<{ orderKey: string }>;
    if (rows.some(row => row.orderKey !== rows[0]?.orderKey)) throw new Error('Published chat identity changed');
    return rows[0]?.orderKey;
  };
  let view: ChatView | undefined;
  const enqueue = (work: () => Promise<void> | void) => {
    queued = queued.then(async () => { if (!stopped) { await work(); } }).catch(error => { if (!stopped) { stopped = true; abort.abort(); invalid(chatSyncFailure(error), chatSyncDiagnostics(error)); } });
    return queued;
  };
  const publish = (messages: ChatMessage[], boundary: { before?: string; after?: string } = {}) => {
    if (!messages.length) return;
    const published = new Map<string, string>();
    const add = (messageId: string, orderKey: string) => {
      if (published.has(messageId) && published.get(messageId) !== orderKey) throw new Error('Published chat identity changed');
      published.set(messageId, orderKey);
    };
    for (const id of [...messages.map(message => message.id), ...(boundary.before ? [boundary.before] : []), ...(boundary.after ? [boundary.after] : [])]) {
      const key = lookup(id); if (key) add(id, key);
    }
    const knownKeys = [...published.values()];
    if (!knownKeys.length) {
      const first = writer.store.query({ query: 'SELECT messageId, orderKey FROM chat_rows WHERE sessionId = ? ORDER BY orderKey LIMIT 1', bindValues: [sessionId] }) as Array<{ messageId: string; orderKey: string }>;
      if (first[0]) add(first[0].messageId, first[0].orderKey);
    }
    for (const key of knownKeys) {
      for (const direction of ['before', 'after'] as const) {
        const neighbor = writer.store.query({
          query: direction === 'before'
            ? 'SELECT messageId, orderKey FROM chat_rows WHERE sessionId = ? AND orderKey < ? ORDER BY orderKey DESC, segmentIndex DESC LIMIT 1'
            : 'SELECT messageId, orderKey FROM chat_rows WHERE sessionId = ? AND orderKey > ? ORDER BY orderKey, segmentIndex LIMIT 1',
          bindValues: [sessionId, key],
        }) as Array<{ messageId: string; orderKey: string }>;
        if (neighbor[0]) add(neighbor[0].messageId, neighbor[0].orderKey);
      }
    }
    const keys = assignChatWindow(messages.map(message => message.id), published, boundary);
    for (const message of messages) {
      const key = keys.get(message.id)!;
      publisher.publish(message, key);
    }
  };
  const publishSharedInput = (input: ChatMessage, reply: ChatMessage, successor: string) => {
    // The input keeps its original turn even as earlier replies are inserted
    // between it and that turn's reply. Only the ordering boundary moves.
    const [original] = writer.store.query({
      query: 'SELECT orderKey, turnId FROM chat_rows WHERE id = ?',
      bindValues: [JSON.stringify([sessionId, input.id, -1])],
    }) as Array<{ orderKey: string; turnId: string | null }>;
    if (!original?.orderKey || !original.turnId) throw new Error('Chat order boundary unavailable');
    const following = (orderKey: string) => (writer.store.query({
      query: 'SELECT messageId, orderKey, turnId, role FROM chat_rows WHERE sessionId = ? AND orderKey > ? ORDER BY orderKey, segmentIndex LIMIT 1',
      bindValues: [sessionId, orderKey],
    }) as Array<{ messageId: string; orderKey: string; turnId: string | null; role: string }>)[0];
    // A retry may already have committed the earlier reply (all its
    // segments share one key) before obtaining the upstream proof.
    let later = following(original.orderKey);
    if (later?.messageId === reply.id) {
      if (later.turnId !== reply.turnId) throw new Error('Published chat source changed');
      later = following(later.orderKey);
    } else if (lookup(reply.id)) throw new Error('Published chat order changed');
    if (later?.role !== 'agent' || later.turnId !== successor) throw new Error('Chat order boundary unavailable');
    publish([{ ...input, turnId: original.turnId }, reply], { after: later.messageId });
  };
  const liveMessages = (next: ChatView): ChatMessage[] => {
    const messages = [...next.messages];
    const stream = next.streamingReply;
    if (stream && !messages.some(message => message.id === stream.id)) messages.push({ id: stream.id, role: 'agent', text: stream.text,
      textState: 'streaming', createdAt: stream.createdAt, operationId: null, turnId: stream.turnId });
    return messages;
  };
  const firstPublished = (messages: readonly ChatMessage[]): string | undefined => {
    return messages.find(message => lookup(message.id) !== undefined)?.id;
  };
  const publishLive = (next: ChatView) => {
    // Finalized native history is published by the paged producer. The live
    // window can be disjoint while that producer is catching up.
    const visible = orderedLiveMessages(next).filter(message => lookup(message.id) !== undefined
      || message.turnId === next.activeTurnId || message.turnId === null);
    const last = !firstPublished(visible) && visible.length
      ? (writer.store.query({ query: 'SELECT messageId FROM chat_rows WHERE sessionId = ? ORDER BY orderKey DESC, segmentIndex DESC LIMIT 1', bindValues: [sessionId] }) as Array<{ messageId: string }>)[0]?.messageId
      : undefined;
    publish(visible, last ? { before: last } : {});
  };
  let activeTask: Promise<void> | undefined, activeTurn: string | undefined, activeDone = false, activeAgain = false;
  // Image verification runs outside the notification chain. A later source
  // can therefore be published before an earlier image is ready. Keep that
  // source live, but give the image its first key only after native paging
  // has supplied its neighbors when events interleave or overflow.
  let imageTurn: string | undefined, imagePending = false, imageNeedsOrder = false, imageVersion = 0, nativeImageOrder = false;
  function failed(error: unknown) { if (!stopped) { stopped = true; abort.abort(); invalid(chatSyncFailure(error), chatSyncDiagnostics(error)); } }
  const activeRecovery = async (turnId: string): Promise<boolean> => {
    const iterator = backend.activeSyncPages!(turnId, abort.signal);
    let connected = false, after: string | undefined;
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) return next.value && connected;
        if (stopped) return false;
        const page = next.value;
        let published = false;
        await enqueue(() => {
          if (!connected) connected = Boolean(firstPublished(page));
          if (!connected || !page.length) return;
          publish(page, after ? { after } : {});
          if (imageTurn === turnId && imageNeedsOrder) nativeImageOrder = true;
          after = firstPublished(page);
          published = true;
        });
        if (stopped) return false;
        // Confirmation waits outside the live producer queue. A crash simply
        // re-reads this active turn; it never advances finalized history.
        if (published) await progress.confirm([...new Set(page.map(message => message.id))], abort.signal);
      }
    } finally { await iterator.return(false); }
  };
  const scheduleActive = (next: ChatView) => {
    if (!initialized || stopped || !backend.activeSyncPages) return;
    const turnId = next.activeTurnId ?? undefined;
    if (turnId !== activeTurn) { activeTurn = turnId; activeDone = false; activeAgain = false; nativeImageOrder = false; }
    if (!turnId || activeDone) return;
    if (imageTurn === turnId && imagePending) return;
    if (activeTask) { activeAgain = true; return; }
    const version = imageVersion;
    const task = activeRecovery(turnId).then(done => {
      if (activeTurn === turnId && !activeAgain) activeDone = done;
      if (done && imageTurn === turnId && !imagePending && version === imageVersion && imageNeedsOrder) {
        imageNeedsOrder = false; nativeImageOrder = true; scheduleRefresh();
      }
    }).catch(failed).finally(() => {
      if (activeTask !== task) return;
      activeTask = undefined;
      if (activeAgain && !stopped && view) { activeAgain = false; scheduleActive(view); }
    });
    activeTask = task;
  };
  const offActiveImageRecovery = backend.subscribeActiveImageRecovery?.((turnId, pending, needsOrder) => {
    if (stopped) return;
    if (pending) {
      if (imageTurn !== turnId) { imageTurn = turnId; imageNeedsOrder = false; }
      imagePending = true; imageVersion++;
      return;
    }
    if (imageTurn !== turnId) return;
    imagePending = false;
    // Overflow also needs a fresh native page even without an intervening
    // source: its unobserved items cannot be recovered from the live window.
    imageNeedsOrder ||= needsOrder;
    if (!imageNeedsOrder) { scheduleRefresh(); return; }
    activeDone = false;
    if (activeTask) activeAgain = true;
    else if (view) scheduleActive(view);
  });
  const orderedLiveMessages = (next: ChatView): ChatMessage[] => {
    let messages = liveMessages(next);
    const fenced = imageTurn === next.activeTurnId && (imagePending || imageNeedsOrder);
    if (fenced && imagePending && messages.some(message => message.turnId === imageTurn && message.imageState === undefined
      && !lookup(message.id))) imageNeedsOrder = true;
    if (fenced) messages = messages.filter(message => message.turnId !== imageTurn || message.imageState === undefined || lookup(message.id) !== undefined);
    messages = messages.filter((message, index, window) => {
      if (message.turnId !== next.activeTurnId || message.role !== 'agent' || message.imageState !== undefined
        || message.voice || Object.hasOwn(message, 'ui') || lookup(message.id)) return true;
      // A newly visible reply can precede a previously recovered image in a
      // stale live window. Only native item paging can establish their order.
      const unresolved = fenced && imageNeedsOrder || nativeImageOrder && window.slice(index + 1).some(value =>
        value.turnId === message.turnId && value.imageState !== undefined && !!lookup(value.id));
      if (!unresolved) return true;
      if (message.textState !== 'streaming') activeDone = false;
      return false;
    });
    if (nativeImageOrder && next.activeTurnId === activeTurn) {
      // Live slots may still reflect delayed notification processing. Once a
      // native page has assigned keys, retain those keys for already published
      // rows; the native recovery itself still rejects conflicting order.
      const positions = messages.flatMap((message, index) => message.turnId === activeTurn && lookup(message.id) ? [index] : []);
      const known = positions.map(index => messages[index]!).sort((a, b) => lookup(a.id)! < lookup(b.id)! ? -1 : lookup(a.id)! > lookup(b.id)! ? 1 : 0);
      messages = [...messages]; positions.forEach((index, offset) => { messages[index] = known[offset]!; });
    }
    return messages;
  };
  let wakeBackfill: () => void = () => {};
  const scheduleRefresh = () => {
    refresh = true;
    if (!initialized) return;
    void enqueue(async () => {
      while (refresh && !stopped) {
        refresh = false;
        let next: ChatView;
        try { next = await backend.readSync(); }
        catch (error) {
          if (error instanceof Error && error.message === 'Chat projection changed during read') return;
          throw error;
        }
        if (next.sessionId !== sessionId) throw new Error('Chat session changed');
        if (!catchingUp) publishLive(next);
        view = next;
        scheduleActive(next);
        wakeBackfill();
      }
    });
  };
  const subscription = backend.subscribeSync((change: ChatChange) => {
    if (change.type === 'error' || change.type === 'session') {
      stopped = true;
      abort.abort();
      if (change.type === 'session') invalid('scope_changed'); else invalid(chatSyncFailure(change.error), chatSyncDiagnostics(change.error));
      return;
    }
    if (change.type === 'update') scheduleRefresh();
  });
  try {
    let checkpoint = progress.checkpoint;
    const native = backend.nativeSync;
    if (!native) throw new Error('Native chat history unavailable');
    const lastExisting = (writer.store.query({ query: 'SELECT messageId,orderKey FROM chat_rows WHERE sessionId=? ORDER BY orderKey DESC,segmentIndex DESC LIMIT 1', bindValues: [sessionId] }) as Array<{ messageId: string; orderKey: string }>)[0];
    let aligning = !checkpoint.older && !checkpoint.newer && Boolean(lastExisting);
    let alignmentPosition: NativeChatSyncProgress['older'] = null;
    let forwardDue = Boolean(checkpoint.newer), retryEmptyFrontier = false;
    let cachedSource: NativeChatSyncProgress['search'] = null;
    let cachedOlderSource: NativeChatSyncProgress['search'] = null;
    let task: Promise<void> | undefined, wake = false;
    const save = async (change: Partial<NativeChatSyncProgress>) => {
      for (let attempt = 0; ; attempt++) {
        try { checkpoint = await progress.advance(checkpoint, change); return; }
        catch (error) {
          if (!(error instanceof Error) || error.message !== 'Chat sync checkpoint changed' || attempt >= 3) throw error;
          const winner = await progress.read();
          for (const field of ['older', 'newer', 'search'] as const) {
            if (field in change && !isDeepStrictEqual(winner[field], checkpoint[field]) && !isDeepStrictEqual(winner[field], change[field])) {
              throw new Error('Chat sync checkpoint changed');
            }
          }
          for (const proof of [winner.upstream, change.upstream]) {
            if (proof && proof !== 'empty' && !await progress.verify(proof, abort.signal)) throw new Error('Chat sync S2 boundary changed');
          }
          if ('upstream' in change) {
            // Re-observe the actual tail: neither a stale proof nor a cached
            // optimistic head can replace the winner's physical boundary.
            const current = await progress.confirm([], abort.signal);
            const prior = [winner.upstream, change.upstream].filter((value): value is S2Boundary => !!value && value !== 'empty');
            if (prior.some(value => !current || current.position < value.position || (current.position === value.position && current.digest !== value.digest))) {
              throw new Error('Chat sync S2 boundary changed');
            }
            change = { ...change, upstream: current ?? 'empty' };
          }
          checkpoint = winner;
        }
      }
    };
    const saveSearch = async (search: NonNullable<NativeChatSyncProgress['search']>) => { await save({ search }); };
    const prove = async (messages: readonly ChatMessage[]) => {
      abort.signal.throwIfAborted();
      if (checkpoint.upstream && checkpoint.upstream !== 'empty' && !await progress.verify(checkpoint.upstream, abort.signal)) throw new Error('Chat sync S2 boundary changed');
      const proof = await progress.confirm([...new Set(messages.map(message => message.id))], abort.signal);
      if (!proof && messages.length) throw new Error('Chat sync S2 boundary missing');
      return proof ?? 'empty';
    };
    const lastPublished = () => (writer.store.query({ query: 'SELECT messageId FROM chat_rows WHERE sessionId=? ORDER BY orderKey DESC,segmentIndex DESC LIMIT 1', bindValues: [sessionId] }) as Array<{ messageId: string }>)[0]?.messageId;
    view = await backend.readSync();
    if (view.sessionId !== sessionId) throw new Error('Chat session changed');
    if (!aligning) { catchingUp = false; publishLive(view); }
    recentReady = true; initialized = true; scheduleActive(view);
    const run = async () => {
      for (;;) {
        abort.signal.throwIfAborted();
        if (aligning) {
          const source = checkpoint.search ?? (alignmentPosition?.itemCursor ? cachedOlderSource : null);
          const page = await nativeSyncOlderPage(native, alignmentPosition, source, saveSearch, abort.signal);
          cachedOlderSource = page.source ? { phase: 'ready', ...page.source } : null;
          const overlap = page.messages.some(message => {
            const key = lookup(message.id);
            return key !== undefined && lastExisting !== undefined && key <= lastExisting.orderKey;
          });
          if (!overlap) {
            alignmentPosition = page.older;
            if (page.clearSearch && checkpoint.search) await save({ search: null });
            if (page.older.done) throw new Error('Chat sync existing history cannot be aligned');
            await new Promise<void>(resolve => setImmediate(resolve));
            continue;
          }
          await enqueue(() => publish(page.messages));
          const upstream = await prove(page.messages);
          await save({ older: page.older, newer: page.initialNewer!, upstream, ...(page.clearSearch ? { search: null } : {}) });
          aligning = false; catchingUp = false; forwardDue = true; scheduleRefresh();
          continue;
        }
        if (forwardDue && checkpoint.newer && !checkpoint.search) {
          const position = checkpoint.newer;
          if (view?.activeTurnId === position.turnId) { forwardDue = false; continue; }
          const search = cachedSource?.turnId === position.turnId && cachedSource.turnCursor === position.turnCursor ? cachedSource : null;
          const page = await nativeSyncNewerPage(native, position, search, async () => {}, abort.signal);
          if (page.firstSourceId) cachedSource = { phase: 'ready', turnId: position.turnId, turnCursor: position.turnCursor, firstSourceId: page.firstSourceId };
          if (page.newer.turnId !== position.turnId) cachedSource = null;
          await enqueue(() => {
            const prior = position.lastMessageId;
            const boundary = prior && lookup(prior) && !page.messages.some(message => message.id === prior) ? { before: prior } : {};
            publish(page.messages, boundary);
          });
          const upstream = await prove(page.messages);
          await save({ newer: page.newer, upstream });
          if (page.caughtUp) forwardDue = false;
        }
        if (!checkpoint.older?.done || (!checkpoint.newer && retryEmptyFrontier && !view?.activeTurnId)) {
          const position = checkpoint.older?.done ? null : checkpoint.older;
          retryEmptyFrontier = false;
          const source = checkpoint.search ?? (position?.itemCursor ? cachedOlderSource : null);
          const page = await nativeSyncOlderPage(native, position, source, saveSearch, abort.signal);
          cachedOlderSource = page.source ? { phase: 'ready', ...page.source } : null;
          await enqueue(() => {
            if (page.sharedInputTurnId) return publishSharedInput(page.messages[0]!, page.messages[1]!, page.sharedInputTurnId);
            const after = position?.afterMessageId ?? (!firstPublished(page.messages) ? lastPublished() : undefined);
            publish(page.messages, after ? { after } : {});
          });
          const upstream = await prove(page.messages);
          await save({ older: page.older, ...(!checkpoint.newer && page.initialNewer ? { newer: page.initialNewer } : {}), upstream,
            ...(page.clearSearch ? { search: null } : {}) });
          if (page.older.done && !checkpoint.newer) { forwardDue = false; break; }
        } else if (!forwardDue) break;
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    };
    wakeBackfill = () => {
      wake = true; forwardDue ||= Boolean(checkpoint.newer);
      if (checkpoint.older?.done && !checkpoint.newer) retryEmptyFrontier = true;
      if (task || stopped) return;
      const current = (async () => {
        while (wake && !stopped) {
          wake = false;
          try { await run(); }
          catch (error) {
            if (error instanceof Error && error.message === 'Final history is awaiting delivery reconciliation') return;
            throw error;
          }
        }
      })().catch(failed).finally(() => { if (task === current) task = undefined; });
      task = current;
    };
    wakeBackfill();
    if (refresh) scheduleRefresh();
    return { async close() { stopped = true; abort.abort(); offActiveImageRecovery?.(); subscription.close(); await queued; await Promise.all([task, activeTask]); }, get view() { return view; }, get recentReady() { return recentReady; } };
  } catch (error) { stopped = true; abort.abort(); offActiveImageRecovery?.(); subscription.close(); await queued; throw error; }
}

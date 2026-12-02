import { capabilities, mediaUrl, albumImageThumbnailUrl, PAGE_SIZE, type ImageRef, type FileRef, type ChatMessage, type ChatView, type HistorySyncResult } from '@lamplit/contracts';
import { createChatHost, type ChatBackend, type ChatChange } from '@lamplit/contracts/server';
import { readNativeTextRounds } from './context-bootstrap.ts';
import { panelCursors } from './panel-cursor.ts';
import type { Partner } from './partner.ts';
import type { ConversationSearch } from './conversation-search.ts';
import { WebSocketServer } from 'ws';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { voiceMessageId } from './conversation-media.ts';
import { HistoryProjectionMismatch, type NativeProjectionRow } from './history-projection-error.ts';

export type NativeSyncHistory = Pick<Partner, 'historyTurnPage' | 'historyItemPage' | 'historyItems' | 'historySourceInItems'> & {
  project(turn: NonNullable<Awaited<ReturnType<Partner['historyTurnPage']>>['turn']>, items: Parameters<Partner['historyProjectionBatch']>[1], firstSourceId: string, includeNotice: boolean, signal?: AbortSignal): Promise<ChatMessage[]>;
  sourceItem(firstSourceId: string): ReturnType<Partner['historyStore']['inputSegment']>;
};
export type SyncChatBackend = ChatBackend & { readSync(signal?: AbortSignal): Promise<ChatView>; subscribeSync: ChatBackend['subscribe']; nativeSync: NativeSyncHistory; activeSyncPages?(turnId: string, signal: AbortSignal): AsyncGenerator<ChatMessage[], boolean>; subscribeActiveImageRecovery?(listener: (turnId: string, pending: boolean, needsOrder: boolean) => void): () => void };
export function createCodexChatBackend(partner: Partner, authorize: () => Promise<boolean> = async () => true, conversationSearch?: ConversationSearch, authorizeCommit?: () => boolean): SyncChatBackend {
  const cursors = panelCursors();
  const scope = Symbol('partner chat session');
  let changed: ((change: ChatChange) => void) | undefined;
  let current: ChatView | undefined;
  let dirty = false, running = false, closed = false, subscriptionSync = false;
  let waitingReply: string | undefined;
  let waitingChanged = false;
  let previewAnchor: { id: string; turnId: string | null; afterId: string | null } | undefined;
  const latest = new Map<string, { turnId: string; text: string; textState: 'streaming' | 'complete' }>();
  function rememberPreview(view: ChatView) {
    const preview = view.streamingReply;
    if (!preview) { previewAnchor = undefined; return; }
    if (previewAnchor?.id === preview.id && previewAnchor.turnId === preview.turnId) return;
    previewAnchor = { id: preview.id, turnId: preview.turnId, afterId: view.messages.at(-1)?.id ?? null };
  }
  async function page(selectedTurns?: readonly string[], selectedMessages?: ReadonlySet<string>, projectionRows?: readonly NativeProjectionRow[],
    batch?: Awaited<ReturnType<Partner['historyProjectionBatch']>>, includeNotice = false, signal?: AbortSignal) {
    // Shared host refresh must read the current projection without waiting
    // for native history; known activity and durable receipts are independent.
    const snapshotStream = partner.streamingReply();
    const snapshot = await partner.snapshot({}, false, selectedTurns, projectionRows, batch, signal, !selectedTurns);
    const turnOrder = new Map(snapshot.results.map((result, index) => [result.turnId, index * 2]));
    const visible = new Map(await Promise.all(snapshot.messages.map(async m => {
      if (await partner.chatVisible(m.id)) return [m.id, true] as const;
      // The mutable live view may show a same-session Post admission while
      // native acceptance is unresolved. It is excluded from sync below.
      if (!selectedTurns && m.post && await partner.historyStore.postAdmissionUnknown(m.id)) {
        try { if ((await partner.historyStore.deliveryAttempt(m.id, snapshot.sessionId))?.state === 'unknown') return [m.id, true] as const; }
        catch { /* A foreign-session identity is not visible here. */ }
      }
      return [m.id, false] as const;
    })));
    if (selectedTurns && snapshot.messages.some(message => !visible.get(message.id))) throw new Error('Final history is awaiting delivery reconciliation');
    const ordered: Array<{ order: number; position?: number; message: ChatMessage; itemId?: string; fileIds?: string[]; syncText?: string; syncAllowed?: boolean; stableImage?: ImageRef }> = [];
    for (const m of snapshot.messages) {
      if (!visible.get(m.id)) continue;
      const images = (await Promise.all(m.inputImages.map(image => partner.sharedImageRef(image.id)))).filter((ref): ref is ImageRef => !!ref);
      const post = m.post;
      // Post image checkpoints and input_images share content order. Suppress a
      // marker only when its exact shared attachment is actually available.
      const postText = post?.parts.filter(part => {
        if (part.imageIndex === undefined || m.inputImages.length !== post.imageCount) return true;
        const id = m.inputImages[part.imageIndex]?.id;
        return !images.some(image => image.attachmentId === id && image.availability === 'available');
      }).map(part => part.text).join('\n');
      // Sync uses the durable reference, independent of whether its bytes are
      // currently readable. Keep Web's availability-based text unchanged.
      const syncPostText = post?.parts.filter(part => {
        if (part.imageIndex === undefined || m.inputImages.length !== post.imageCount) return true;
        const id = m.inputImages[part.imageIndex]?.id;
        return !images.some(image => image.attachmentId === id);
      }).map(part => part.text).join('\n');
      const source: ChatMessage['source'] = m.keet
        ? { kind: 'keet', channel: m.keet.kind, destination: m.keet.destination, senderLabel: m.keet.senderLabel }
        : m.matrix ? { kind: 'matrix', senderId: m.matrix.sender_id, senderDisplayName: m.matrix.sender_display_name, roomId: m.matrix.room_id }
        : m.post ? m.post.source.platform === 'keet'
          ? { kind: 'keet', channel: m.post.source.conversationType === 'direct' ? 'dm' : 'group',
            senderLabel: keetDisplayLabel(m.post.source.senderDisplayName, '未知发送者'),
            destination: keetDisplayLabel(m.post.source.conversationName, '未命名聊天') }
          : { ...m.post.source, platform: m.post.source.platform }
        : m.alarm ? { kind: 'reminder', reminderId: m.id.split(':')[1]!, occurrenceId: m.id } : undefined;
      const owner = snapshot.results.find(result => projectionRows ? result.turnId === m.turnId : result.sourceIds.includes(m.id));
      const slot = owner?.timeline.find(entry => entry.kind === 'user' && entry.sourceIds.includes(m.id));
      const position = slot ? slot.position + slot.sourceIds.indexOf(m.id) / (slot.sourceIds.length + 1) : undefined;
      const itemId = selectedTurns ? (await partner.historyStore.inputSegment(m.id))?.item_id : undefined;
      const sourceSegment = post || m.keet ? await partner.historyStore.inputSegment(m.id) : undefined;
      const syncAllowed = (!post && !m.keet) || (!!m.turnId && sourceSegment?.turn_id === m.turnId
        && (!post || (await partner.historyStore.postContext(m.id))?.ready === true));
      ordered.push({ order: owner ? turnOrder.get(owner.turnId)! : snapshot.results.length * 2 + m.sequence * 2, ...(owner ? { position: position ?? -1 } : {}), ...(itemId ? { itemId } : {}), fileIds: m.inputFiles, syncAllowed, ...(post && !m.keet && !m.matrix ? { syncText: syncPostText } : {}), message: {
        id: m.id, role: 'user', text: m.keet ? `${m.keet.text}${m.keet.imageNote ?? ''}` : m.matrix ? m.matrix.body : post ? postText! : m.input,
        ...(images.length ? { images } : {}), createdAt: m.matrix?.timestamp ?? m.post?.timestamp ?? m.created,
        operationId: m.id, turnId: m.turnId, ...(source ? { source } : {}),
      } });
    }
    for (const r of snapshot.results) {
        const createdAt = r.anchorCreated;
        const order = turnOrder.get(r.turnId)!;
        for (const slot of r.timeline) {
          if (slot.kind === 'text' && slot.text !== undefined && (slot.text || slot.textState === 'streaming')) {
            ordered.push({ order, position: slot.position, itemId: slot.itemId, message: { id: slot.itemId, role: 'agent', text: slot.text, textState: slot.textState, createdAt, operationId: null, turnId: r.turnId } });
          } else if (slot.kind === 'image' && (slot.imageId || slot.imageState === 'failed')) {
            const image = slot.imageId ? await partner.sharedImageRef(slot.imageId) : undefined;
            const imageState = slot.imageState === 'failed' ? 'failed' : image?.availability === 'available' ? 'ready' : 'unknown';
            ordered.push({ order, position: slot.position, itemId: slot.itemId, ...(image ? { stableImage: image } : {}), message: { id: `image:${createHash('sha256').update(JSON.stringify([r.turnId, slot.itemId])).digest('hex')}`, role: 'agent', text: '', imageState,
              ...(imageState === 'ready' && image ? { images: [image] } : {}), createdAt, operationId: null, turnId: r.turnId } });
          } else if (slot.kind === 'ui' && Object.hasOwn(slot, 'ui')) {
            const message: ChatMessage & { ui: unknown } = { id: `ui:${createHash('sha256').update(JSON.stringify([r.turnId, slot.itemId])).digest('hex')}`, role: 'agent', text: '', ui: slot.ui, createdAt, operationId: null, turnId: r.turnId };
            ordered.push({ order, position: slot.position, itemId: slot.itemId, message });
          } else if (slot.kind === 'voice' && slot.voiceId) {
            ordered.push({ order, position: slot.position, itemId: slot.itemId, message: { id: voiceMessageId(r.id, slot.itemId, slot.voiceId), role: 'agent', text: '', voice: { id: slot.voiceId }, createdAt, operationId: null, turnId: r.turnId } });
          }
        }
        if (['failed', 'interrupted', 'cancelled'].includes(r.chatStatus)) ordered.push({ order, position: Number.POSITIVE_INFINITY, message: { id: `${r.id}:status`, role: 'notice', text: r.chatStatus === 'failed' ? '回复失败' : '已停止回复', createdAt, operationId: null, turnId: r.turnId } });
    }
    ordered.sort((a,b) => a.order - b.order || (a.position ?? 0) - (b.position ?? 0));
    const end = ordered.length;
    const start = selectedTurns ? 0 : Math.max(0, end - PAGE_SIZE);
    // Check file bytes only for the messages actually returned on this page.
    // Do not retain results across reads: files can change or disappear.
    const messages: ChatMessage[] = [];
    const syncMessages: ChatMessage[] = [];
    const batchIds = batch && new Set(batch.items.flatMap(item => typeof item.id === 'string' ? [item.id] : []));
    for (const { message, itemId, fileIds, syncText, syncAllowed, stableImage } of ordered.slice(start, end)) {
      if (selectedMessages && !selectedMessages.has(message.id)) continue;
      if (batchIds && (itemId ? !batchIds.has(itemId) : !includeNotice)) continue;
      // Bound concurrent buffers to one message's files (at most six).
      const files = (await Promise.all((fileIds ?? []).map(id => partner.sharedFileRef(id)))).filter((ref): ref is FileRef => !!ref);
      const full = files.length ? { ...message, files } : message;
      messages.push(full);
      // The shared schema forbids images beside imageState=unknown; retain
      // the durable ID for sync while leaving the live placeholder unchanged.
      const { imageState: _imageState, ...withoutImageState } = full;
      const historical = stableImage?.availability === 'missing' && full.imageState === 'unknown'
        ? { ...withoutImageState, images: [stableImage] } : full;
      const syncHistorical = syncText === undefined ? historical : { ...historical, text: syncText };
      if (syncAllowed !== false) syncMessages.push(syncHistorical);
    }
    const syncBefore: string | null = null;
    return { snapshot, messages, syncMessages, before: syncBefore, snapshotStream };
  }
  const session = partner.historySession(), store = partner.historyStore, historySignal = partner.historySignal();
  const sameScope = () => !historySignal.aborted && partner.historyStore === store && partner.historySession() === session;
  partner.historyUseContextReader(async (budget, limit) => {
    if (!sameScope() || partner.historyTerminalPending()) return;
    const version = partner.historyEventVersion();
    const generation = await store.chatSyncGeneration(session);
    const before = await partner.historyContextFrontier();
    const rounds = await readNativeTextRounds(partner, budget, limit, historySignal);
    const after = await partner.historyContextFrontier();
    if (!sameScope() || partner.historyTerminalPending() || partner.historyEventVersion() !== version || !isDeepStrictEqual(before, after)
      || await store.chatSyncGeneration(session) !== generation || !sameScope()) return;
    return { rounds, native: { historyId: generation, ...after, budget, roundLimit: limit } };
  });
  // Native paginated history contains ItemCompleted records only. Walk the
  // active turn in small pages without treating its streaming overlay as a
  // completed item or changing the finalized history checkpoint.
  async function* activeSyncPages(turnId: string, signal: AbortSignal): AsyncGenerator<ChatMessage[], boolean> {
    const current = () => sameScope() && partner.historyActiveTurn() === turnId && !signal.aborted;
    if (!current()) return false;
    const latest = await partner.historyTurnPage(undefined, 'desc', 'notLoaded', signal);
    if (!current() || latest.turn?.id !== turnId || latest.turn.status !== 'inProgress') return false;
    const turn = latest.turn;
    let firstSource: string | undefined, cursor: string | undefined;
    do {
      const native = await partner.historyItemPage(turnId, cursor, 'asc', signal);
      if (!current()) return false;
      for (const item of native.items) {
        if (item.type !== 'userMessage') continue;
        try { firstSource = await partner.historySourceInItems(turn, [item]); }
        catch (error) {
          if (error instanceof HistoryProjectionMismatch || (error instanceof Error && error.message === 'Final history is awaiting delivery reconciliation')) return false;
          throw error;
        }
        if (firstSource) break;
      }
      if (firstSource) break;
      cursor = native.nextCursor ?? undefined;
    } while (cursor && current());
    if (!firstSource || !current()) return false;
    cursor = undefined;
    do {
      const native = await partner.historyItemPage(turnId, cursor, 'desc', signal);
      if (!current()) return false;
      const streamingId = partner.streamingReply()?.id;
      const items = [...native.items].reverse().filter(item => item.id !== streamingId &&
        (item.type === 'userMessage' || item.type === 'agentMessage' || item.status === 'completed' || item.status === 'failed'));
      if (items.length) {
        let projected: ChatMessage[];
        try {
          const batch = await partner.historyProjectionBatch(turn, items, firstSource, undefined, false);
          projected = (await page([turnId], undefined, batch.rows, batch, false, signal)).syncMessages;
        } catch (error) {
          if (error instanceof HistoryProjectionMismatch || (error instanceof Error && error.message === 'Final history is awaiting delivery reconciliation')) return false;
          throw error;
        }
        if (!current()) return false;
        const messages = projected.filter(message => message.textState !== 'streaming');
        if (messages.length) yield messages;
      }
      cursor = native.nextCursor ?? undefined;
    } while (cursor && current());
    return current();
  }
  async function consistentPage<T>(project: (p: Awaited<ReturnType<typeof page>>, streamingReply: ReturnType<Partner['streamingReply']>) => T): Promise<T> {
    const readPage = async () => {
      for (let attempt = 0; ; attempt++) {
        try { return await page(undefined, undefined, undefined, undefined, false, undefined); }
        catch (error) {
          if (attempt >= 2 || !(error instanceof Error) || error.message !== 'Chat projection changed during read') throw error;
        }
      }
    };
    let p = await readPage();
    let streamingReply = partner.streamingReply();
    const streamChanged = () => p.snapshotStream?.id !== streamingReply?.id
      || p.snapshotStream?.turnId !== streamingReply?.turnId
      || (p.snapshot.cancellable[0] ?? null) !== partner.historyActiveTurn();
    const staleStream = () => p.messages.some(message => message.textState === 'streaming'
      && (!streamingReply || streamingReply.id !== message.id || streamingReply.turnId !== message.turnId));
    // Retry only when the stream's identity changes, not when its text grows.
    for (let attempt = 0; attempt < 2 && (streamChanged() || staleStream()); attempt++) {
      p = await readPage();
      streamingReply = partner.streamingReply();
    }
    if (streamChanged() || staleStream()) throw new Error('Chat projection changed during read');
    p.messages = p.messages.map(message => message.textState === 'streaming'
      ? { ...message, text: streamingReply!.text } : message);
    p.syncMessages = p.syncMessages.map(message => message.textState === 'streaming'
      ? { ...message, text: streamingReply!.text } : message);
    return project(p, streamingReply);
  }
  async function readView(sync = false): Promise<ChatView> {
    const images = await partner.sharedImageLimits();
    const files = await partner.sharedFileLimits();
    return consistentPage((p, streamingReply) => {
      const completion = partner.replyCompletion();
      const replyCompletedTurnId = completion && p.snapshot.cancellable[0] === completion.turnId
        && p.messages.some(m => m.role === 'agent' && m.turnId === completion.turnId && m.id === completion.itemId && m.text === completion.text)
        ? completion.turnId : undefined;
      return { version: 2, sessionId: p.snapshot.sessionId, name: p.snapshot.name,
        activeTurnId: p.snapshot.cancellable[0] ?? null,
        ...(replyCompletedTurnId ? { replyCompletedTurnId } : {}),
        ...(streamingReply && !replyCompletedTurnId && !p.messages.some(m => m.id === streamingReply.id) ? { streamingReply } : {}),
        contextUsage: { tokens: p.snapshot.context?.activeTokens ?? null, capacity: p.snapshot.context?.windowTokens ?? null },
        compaction: p.snapshot.lifecycle.latest ? { id: p.snapshot.lifecycle.latest.nativeId ?? null, status: p.snapshot.lifecycle.latest.status } : null,
        messages: sync ? p.syncMessages : p.messages, before: p.before, capabilities: { ...capabilities, images, files, workspaceImages: true } };
    });
  }
  function overlay(view: ChatView): ChatView {
    return { ...view, messages: view.messages.map(message => {
      const value = latest.get(message.id);
      return value && !Object.hasOwn(message, 'ui') && message.turnId === value.turnId && !(value.textState === 'streaming' && message.textState === 'complete')
        ? { ...message, text: value.text, textState: value.textState } : message;
    }) };
  }
  function refresh() {
    dirty = true;
    if (running || !current || closed) return;
    running = true;
    void (async () => {
      try {
        while (dirty && !closed) {
          dirty = false;
          waitingChanged = false;
          const next = overlay(await readView(subscriptionSync));
          if (closed) return;
          rememberPreview(next);
          current = next;
          if (waitingReply && next.messages.some(message => message.id === waitingReply)) waitingReply = undefined;
          changed?.({ type: 'update', scope, window: { messages: next.messages, before: next.before }, state: {
            activeTurnId: next.activeTurnId, name: next.name, capabilities: next.capabilities,
            contextUsage: next.contextUsage, compaction: next.compaction,
            streamingReply: next.streamingReply ?? null, replyCompletedTurnId: next.replyCompletedTurnId ?? null,
          } });
          const ids = new Set(next.messages.map(message => message.id));
          for (const id of latest.keys()) if (!ids.has(id) && id !== partner.streamingReply()?.id) latest.delete(id);
        }
      } catch (error) {
        // Retry once only when this failed read overlapped a newer source update.
        if (waitingChanged) dirty = true;
        waitingChanged = false;
        // A later update for the same source must be able to retry its position.
        waitingReply = undefined;
        if (!closed && (!subscriptionSync || !(error instanceof Error && error.message === 'Chat projection changed during read'))) changed?.({ type: 'error', error });
      } finally { running = false; if (dirty && !closed) refresh(); }
    })();
  }
  function replyUpdate(id: string, turnId: string, text: string, textState: 'streaming' | 'complete') {
    if (textState === 'streaming' && !text.trim()) return;
    latest.set(id, { turnId, text, textState });
    const message = current?.messages.find(value => value.id === id && value.turnId === turnId && !Object.hasOwn(value, 'ui'));
    const preview = current?.streamingReply;
    if (!message && current && textState === 'complete' && preview?.id === id && preview.turnId === turnId
      && previewAnchor?.id === id && previewAnchor.turnId === turnId
      && (previewAnchor.afterId === null || current.messages.some(value => value.id === previewAnchor!.afterId))) {
      // The client may have seen the stream before its row reached the
      // snapshot. Deliver the same source's final body while it catches up.
      const next: ChatMessage = { id, turnId, role: 'agent', text, textState, createdAt: preview.createdAt, operationId: null };
      const completion = partner.replyCompletion();
      const completedTurn = completion?.itemId === id && completion.turnId === turnId && current.activeTurnId === turnId ? turnId : undefined;
      const afterId = previewAnchor.afterId;
      const position = afterId === null ? 0 : current.messages.findIndex(value => value.id === afterId) + 1;
      current = { ...current, messages: current.messages.toSpliced(position, 0, next), streamingReply: undefined,
        ...(completedTurn ? { replyCompletedTurnId: completedTurn } : {}) };
      previewAnchor = undefined;
      changed?.({ type: 'update', scope, messages: [{ type: 'upsert', message: next, afterId }],
        state: { streamingReply: null, ...(completedTurn ? { replyCompletedTurnId: completedTurn } : {}) } });
      return;
    }
    if (!current || !message) {
      if (waitingReply !== id) { waitingReply = id; refresh(); }
      else if (running) waitingChanged = true;
      return;
    }
    const next = { ...message, text, textState };
    const completion = textState === 'complete' ? partner.replyCompletion() : undefined;
    const completedTurn = completion?.itemId === id && completion.turnId === turnId && current.activeTurnId === turnId ? turnId : undefined;
    const clearPreview = textState === 'complete' && current.streamingReply?.id === id && current.streamingReply.turnId === turnId;
    current = { ...current, messages: current.messages.map(value => value === message ? next : value),
      ...(completedTurn ? { replyCompletedTurnId: completedTurn } : {}), ...(clearPreview ? { streamingReply: undefined } : {}) };
    changed?.({ type: 'update', scope, messages: [{ type: 'upsert', message: next }],
      ...(completedTurn || clearPreview ? { state: { ...(completedTurn ? { replyCompletedTurnId: completedTurn } : {}), ...(clearPreview ? { streamingReply: null } : {}) } } : {}) });
  }
  function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return work;
    return new Promise<T>((resolve, reject) => {
      const abort = () => { signal.removeEventListener('abort', abort); reject(new Error('Chat read cancelled')); };
      if (signal.aborted) { void work.catch(() => {}); abort(); return; }
      signal.addEventListener('abort', abort, { once: true });
      work.then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
    });
  }
  async function historySync(input: Parameters<ChatBackend['historySync']>[0]): Promise<HistorySyncResult> {
    if (input.sessionId !== session || !sameScope()) throw new Error('Wrong session');
    throw new UnsupportedHistorySyncError();
  }
  function subscribe(listener: Parameters<ChatBackend['subscribe']>[0], sync: boolean) {
    changed = listener; subscriptionSync = sync;
    const off = partner.subscribeChat(observation => {
      if (closed) return;
      if (observation.type === 'delivery') { changed?.({ type: 'deliveryResult', scope, receipt: observation.receipt }); return; }
      if (observation.type === 'delta') replyUpdate(observation.reply.id, observation.reply.turnId, observation.reply.text, 'streaming');
      else if (observation.type === 'completed') replyUpdate(observation.id, observation.turnId, observation.text, 'complete');
      else if (observation.type === 'change' || (sync && observation.type === 'reply-settled')) refresh();
    });
    return { scope, close() { closed = true; changed = undefined; off(); } };
  }
  return {
    nativeSync: {
      historyTurnPage: (...args) => partner.historyTurnPage(...args),
      historyItemPage: (...args) => partner.historyItemPage(...args),
      historyItems: (...args) => partner.historyItems(...args),
      historySourceInItems: (...args) => partner.historySourceInItems(...args),
      sourceItem: id => partner.historyStore.inputSegment(id),
      async project(turn, items, firstSourceId, includeNotice, signal) {
        const batch = await partner.historyProjectionBatch(turn, items, firstSourceId, undefined, false);
        return (await page([turn.id], undefined, batch.rows, batch, includeNotice, signal)).syncMessages;
      },
    },
    activeSyncPages,
    subscribeActiveImageRecovery: (listener: (turnId: string, pending: boolean, needsOrder: boolean) => void) => partner.subscribeActiveImageRecovery(listener),
    async search({ query }) {
      if (!conversationSearch) throw new Error('Search unavailable');
      const result = await conversationSearch.search(query);
      return { hits: result.hits.map(({ cwd: _cwd, ...hit }) => hit), estimatedTotalHits: result.estimatedTotalHits,
        limited: result.estimatedTotalHits > result.hits.length };
    },
    async searchRead({ id }) {
      if (!conversationSearch) throw new Error('Search unavailable');
      const { record: { cwd: _cwd, ...record }, context } = await conversationSearch.read(id);
      return { record, context: { targetSourceRecordIndex: context.targetSourceRecordIndex, truncated: context.truncated,
        items: context.items } };
    },
    async read(signal): Promise<ChatView> {
      if (signal?.aborted || closed) throw new Error('Chat read cancelled');
      const view = overlay(await abortable(readView(), signal));
      if (signal?.aborted || closed) throw new Error('Chat read cancelled');
      rememberPreview(view);
      current = view;
      if (dirty) queueMicrotask(refresh);
      return view;
    },
    async readSync(signal): Promise<ChatView> {
      if (signal?.aborted || closed) throw new Error('Chat read cancelled');
      const view = overlay(await abortable(readView(true), signal));
      if (signal?.aborted || closed) throw new Error('Chat read cancelled');
      rememberPreview(view);
      current = view;
      if (dirty) queueMicrotask(refresh);
      return view;
    },
    historySync,
    compact: input => partner.compact({ ...input, authorize }),
    async submit(input) {
      const receipt = await partner.submitNativeDelivery(input, authorize, authorizeCommit);
      if (!receipt) throw new Error('Delivery outcome is unknown');
      return receipt;
    },
    lookup: id => partner.lookupNativeDelivery(id, authorize, authorizeCommit),
    async stop(id) { if (authorizeCommit && !authorizeCommit()) throw new Error('Unauthorized'); return partner.chatStop(id); },
    async relationship() { return partner.relationship(); },
    async relationshipHistory(input) {
      const { scope, records } = await partner.relationshipRecords();
      const position = cursors.decode('relationshipHistory', input.sessionId, input.cursor);
      const end = position === undefined ? records.length : Number(position);
      if (!Number.isSafeInteger(end) || end < 0 || end > records.length) throw new Error('Invalid cursor');
      const start = Math.max(0, end - 20);
      return { scope, records: records.slice(start, end).reverse(), predecessor: records[start - 1] ?? null,
        nextCursor: start > 0 ? cursors.encode('relationshipHistory', input.sessionId, String(start)) : null };
    },
    async diaryList(input) {
      const after = cursors.decode('diaryList', input.sessionId, input.cursor);
      const entries = (await partner.diary()).filter(name => after === undefined || name < after);
      const page = entries.slice(0, 30);
      return { entries: page, nextCursor: entries.length > page.length ? cursors.encode('diaryList', input.sessionId, page.at(-1)!) : null };
    },
    async diaryRead(input) { return partner.readDiary(input.name); },
    async album(input) {
      const cursor = cursors.decode('album', input.sessionId, input.cursor);
      const page = await partner.sharedAlbum({ limit: 30, cursor });
      return { images: page.images.map(image => ({ id: image.id, filename: image.filename, createdAt: image.created, origin: image.origin,
        available: image.available, previewUrl: image.available ? albumImageThumbnailUrl(image.catalogueId) : null, originalUrl: image.available ? (image.id === image.catalogueId ? `/api/conversation-images/${image.catalogueId}` : mediaUrl(image.id)) : null })),
        nextCursor: page.nextCursor ? cursors.encode('album', input.sessionId, page.nextCursor) : null };
    },
    async reminders() {
      return { reminders: partner.alarms().map(alarm => ({ id: alarm.id, message: alarm.message, nextAt: alarm.nextAt,
        schedule: alarm.schedule.kind === 'once' ? { kind: 'once' as const, at: Date.parse(alarm.schedule.at) }
          : alarm.schedule.kind === 'interval' ? { kind: 'interval' as const, everySeconds: alarm.schedule.everyMinutes * 60, anchor: alarm.createdAt }
          : alarm.schedule })) };
    },
    subscribe: listener => subscribe(listener, false),
    subscribeSync: listener => subscribe(listener, true),
  };
}

class UnsupportedHistorySyncError extends Error {
  constructor() { super('Unsupported operation: historySync'); }
}

function keetDisplayLabel(value: string | undefined, fallback: string): string {
  return value?.replace(/[\r\n\u2028\u2029]/g, ' ').trim() || fallback;
}
export function createChatSocket(partner: Partner, authorize: (request: import('node:http').IncomingMessage) => Promise<boolean> = async () => true, conversationSearch?: ConversationSearch, authorizeCommit?: (request: import('node:http').IncomingMessage) => boolean) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  const hosts = new Set<Awaited<ReturnType<typeof createChatHost>>>();
  sockets.on('connection', (ws, request) => {
    let channel: Awaited<ReturnType<typeof createChatHost>>['connect'] extends (...args: never[]) => infer R ? R : never;
    let closed = false;
    const requestScope = new AsyncLocalStorage<{ unsupported: boolean }>();
    const wire = {
      get bufferedAmount() { return ws.bufferedAmount; },
      send(raw: string) {
        if (!requestScope.getStore()?.unsupported) { ws.send(raw); return; }
        const frame = JSON.parse(raw) as { type?: string; id?: string; error?: string };
        if (frame.type === 'error') ws.send(JSON.stringify({ ...frame, error: 'Unsupported operation: historySync' }));
        else ws.send(raw);
      },
      close(code?: number, reason?: string) { ws.close(code, reason); },
    };
    const initialRead = new AbortController();
    const host = createChatHost(createCodexChatBackend(partner, async () => await authorize(request) && !closed && ws.readyState === ws.OPEN, conversationSearch, () => !closed && ws.readyState === ws.OPEN && (authorizeCommit?.(request) ?? true)), error => {
      const context = requestScope.getStore();
      if (error instanceof UnsupportedHistorySyncError && context) context.unsupported = true;
      else console.error(error);
    }, { signal: initialRead.signal });
    void host.then(h => { if (closed) h.close(); else hosts.add(h); }).catch(() => ws.close(1011, 'Chat unavailable'));
    ws.on('close', () => { closed = true; initialRead.abort(); channel?.close(); void host.then(h => { h.close(); hosts.delete(h); }).catch(() => undefined); });
    // Register immediately; a browser may send subscription calls before host hydration completes.
    ws.on('message', (data, binary) => {
      if (binary) { ws.close(1003, 'Text frames required'); return; }
      const raw = data.toString();
      void requestScope.run({ unsupported: false }, async () => { const h = await host; if (closed) return; channel ??= h.connect(wire, () => authorize(request)); await channel.receive(raw); }).catch(() => ws.close(1011, 'Chat unavailable'));
    });
  });
  return { sockets, close: async () => { for (const socket of sockets.clients) socket.close(1001, 'Server closing'); for (const host of hosts) host.close(); hosts.clear(); sockets.close(); } };
}

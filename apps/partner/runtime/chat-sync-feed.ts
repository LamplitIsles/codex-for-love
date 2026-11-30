import type { ChatMessage, ChatView } from '@lamplit/contracts';
import type { ChatChange } from '@lamplit/contracts/server';
import type { SyncChatBackend } from './chat.ts';
import { assignChatWindow } from './chat-order.ts';
import { ChatRecordTooLarge, createChatPublisher } from './chat-sync-publisher.ts';
import type { openChatSyncWriter } from './chat-sync-writer.ts';

type Writer = Awaited<ReturnType<typeof openChatSyncWriter>>;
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
export async function startChatSyncFeed(backend: SyncChatBackend, writer: Writer, sessionId: string, generation: string, invalid: (reason: ChatSyncFailure, diagnostics?: { bytes: number; messageId: string }) => void) {
  const publisher = createChatPublisher(writer.store, sessionId);
  let stopped = false, initialized = false, recentReady = false, refresh = false, queued = Promise.resolve();
  // The feed is the sole writer for this scope. Seed once from durable rows,
  // then update only after publication succeeds; restart reconstructs it.
  const rows = writer.store.query({ query: 'SELECT DISTINCT messageId, orderKey FROM chat_rows WHERE sessionId = ?', bindValues: [sessionId] }) as Array<{ messageId: string; orderKey: string }>;
  const published = new Map<string, string>();
  for (const row of rows) {
    if (published.has(row.messageId) && published.get(row.messageId) !== row.orderKey) throw new Error('Published chat identity changed');
    published.set(row.messageId, row.orderKey);
  }
  let view: ChatView | undefined;
  const enqueue = (work: () => Promise<void> | void) => {
    queued = queued.then(async () => { if (!stopped) await work(); }).catch(error => { if (!stopped) { stopped = true; invalid(chatSyncFailure(error), chatSyncDiagnostics(error)); } });
    return queued;
  };
  const publish = (messages: ChatMessage[], boundary: { before?: string; after?: string } = {}) => {
    if (!messages.length) return;
    const keys = assignChatWindow(messages.map(message => message.id), published, boundary);
    for (const message of messages) {
      const key = keys.get(message.id)!;
      if (publisher.publish(message, key)) published.set(message.id, key);
    }
  };
  const liveMessages = (next: ChatView): ChatMessage[] => {
    const messages = [...next.messages];
    const stream = next.streamingReply;
    if (stream && !messages.some(message => message.id === stream.id)) messages.push({ id: stream.id, role: 'agent', text: stream.text,
      textState: 'streaming', createdAt: stream.createdAt, operationId: null, turnId: stream.turnId });
    return messages;
  };
  const firstPublished = (messages: readonly ChatMessage[]): string | undefined => {
    return messages.find(message => published.has(message.id))?.id;
  };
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
        const messages = liveMessages(next);
        const before = !firstPublished(messages) && view ? firstPublished(liveMessages(view).reverse()) : undefined;
        publish(messages, before ? { before } : {}); view = next;
      }
    });
  };
  const subscription = backend.subscribeSync((change: ChatChange) => {
    if (change.type === 'error' || change.type === 'session') {
      stopped = true;
      if (change.type === 'session') invalid('scope_changed'); else invalid(chatSyncFailure(change.error), chatSyncDiagnostics(change.error));
      return;
    }
    if (change.type === 'update') scheduleRefresh();
  });
  try {
    const initial = await backend.historySyncForSync({ kind: 'start', sessionId });
    if (initial.kind !== 'start' || initial.historyId !== generation) throw new Error('Chat history changed');
    publish(initial.records.map(record => record.message));
    view = await backend.readSync();
    if (view.sessionId !== sessionId) throw new Error('Chat session changed');
    const messages = liveMessages(view);
    const last = firstPublished(initial.records.map(record => record.message).reverse());
    publish(messages, last && messages.length && !firstPublished(messages) ? { before: last } : {});
    recentReady = !initial.before || Boolean(firstPublished(initial.records.map(record => record.message)) ?? firstPublished(messages));
    initialized = true;
    if (refresh) scheduleRefresh();
    const backfill = async () => {
      let cursor = initial.before, after = firstPublished(initial.records.map(record => record.message)) ?? firstPublished(messages);
      while (cursor && !stopped) {
        const page = await backend.historySyncForSync({ kind: 'older', sessionId, before: cursor });
        if (page.kind !== 'older' || page.historyId !== generation) throw new Error('Chat history changed');
        const prior = after;
        const pageMessages = page.records.map(record => record.message);
        await enqueue(() => publish(pageMessages, prior ? { after: prior } : {}));
        if (stopped) return;
        after = firstPublished(pageMessages) ?? after; cursor = page.before;
        if (after || !cursor) recentReady = true;
      }
    };
    void backfill().catch(error => { if (!stopped) { stopped = true; invalid(chatSyncFailure(error), chatSyncDiagnostics(error)); } });
    return { async close() { stopped = true; subscription.close(); await queued; }, get view() { return view; }, get recentReady() { return recentReady; } };
  } catch (error) { stopped = true; subscription.close(); await queued; throw error; }
}

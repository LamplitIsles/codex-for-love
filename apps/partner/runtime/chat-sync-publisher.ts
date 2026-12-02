import { MessageSchema, validate, type ChatMessage } from '@lamplit/contracts';
import { isDeepStrictEqual } from 'node:util';
import { createReplySegmenter } from '@lamplit/contracts/reply-chunks';
import { MAX_RECORD_METERED_BYTES } from '@livestore/sync-s2';
import { chatSource, replySegmentPublished, normalizeChatDisplayText } from './chat-events.ts';
import type { openChatSyncWriter } from './chat-sync-writer.ts';

type Store = Awaited<ReturnType<typeof openChatSyncWriter>>['store'];
type Row = { messageId: string; orderKey: string; segmentIndex: number; text: string; role: string; renderJson: string; operationId: string | null; turnId: string | null; createdAt: number };
function stableRender(value: Record<string, unknown>): Record<string, unknown> {
  const result = { ...value };
  for (const key of ['images', 'files']) {
    if (Array.isArray(result[key])) result[key] = result[key].map((item: Record<string, unknown>) => {
      const { availability: _availability, ...stable } = item;
      return stable;
    });
  }
  if (Array.isArray(result.images) && result.imageState === 'ready') delete result.imageState;
  return result;
}
export class ChatRecordTooLarge extends Error {
  readonly bytes: number;
  readonly messageId: string;
  constructor(bytes: number, messageId: string) { super('Chat event exceeds S2 record limit'); this.bytes = bytes; this.messageId = messageId; }
}

/** Publish each source once, retaining the originally committed segment identities. */
export function createChatPublisher(store: Store, sessionId: string) {
  const segmenters = new Map<string, ReturnType<typeof createReplySegmenter>>();
  const commit = (event: ReturnType<typeof chatSource> | ReturnType<typeof replySegmentPublished>) => {
    // The provider adds this envelope before S2 applies its per-record limit.
    // Use the largest safe integer widths so a locally published event cannot
    // silently become an unsendable hole in the replicated stream.
    const encoded = { ...event, seqNum: Number.MAX_SAFE_INTEGER, parentSeqNum: Number.MAX_SAFE_INTEGER,
      clientId: 'cfl-chat-writer', sessionId: 'cfl-chat-writer' };
    const bytes = 8 + Buffer.byteLength(JSON.stringify(encoded));
    if (bytes > MAX_RECORD_METERED_BYTES) throw new ChatRecordTooLarge(bytes, event.args.messageId);
    store.commit(event);
  };
  return {
    publish(raw: ChatMessage, orderKey: string) {
      const message = validate(MessageSchema, raw);
      // The first row has a deterministic primary key, and the existing
      // ordering index covers all segments after its orderKey is known.
      const first = store.query({ query: 'SELECT orderKey FROM chat_rows WHERE id IN (?, ?)', bindValues: [JSON.stringify([sessionId, message.id, -1]), JSON.stringify([sessionId, message.id, 0])] }) as Array<{ orderKey: string }>;
      if (first.some(row => row.orderKey !== orderKey)) throw new Error('Published chat order changed');
      const existing = store.query({ query: 'SELECT messageId, orderKey, segmentIndex, displayText AS text, role, renderJson, operationId, turnId, createdAt FROM chat_rows WHERE sessionId = ? AND orderKey = ? ORDER BY segmentIndex', bindValues: [sessionId, orderKey] }) as Row[];
      if (existing.some(row => row.messageId !== message.id)) throw new Error('Published chat order changed');
      const render = JSON.parse(JSON.stringify({
        ...(message.source === undefined ? {} : { source: message.source }),
        ...(message.images === undefined ? {} : { images: message.images }),
        ...(message.files === undefined ? {} : { files: message.files }),
        ...(message.voice === undefined ? {} : { voice: message.voice }),
        ...(message.ui === undefined ? {} : { ui: message.ui }),
        ...(message.imageState === undefined ? {} : { imageState: message.imageState }),
      }));
      const common = { sessionId, messageId: message.id, orderKey, createdAt: message.createdAt,
        turnId: message.turnId, operationId: message.operationId };
      const reply = message.role === 'agent' && message.source === undefined && message.imageState === undefined
        && message.voice === undefined && message.ui === undefined;
      if (reply && message.text) {
        if (existing.some(row => row.segmentIndex < 0)) throw new Error('Chat source identity changed');
        const segmenter = segmenters.get(message.id) ?? createReplySegmenter();
        const projected = segmenter.update({ sessionId, sourceId: message.id, attemptId: message.id }, message.text, message.textState !== 'streaming');
        if (projected.status !== 'ok') throw new Error('Published reply changed');
        for (let i = 0; i < Math.min(existing.length, projected.segments.length); i++) {
          if (existing[i]!.segmentIndex !== i || existing[i]!.text !== normalizeChatDisplayText(projected.segments[i]!.text)) throw new Error('Published reply changed');
        }
        if (existing.length > projected.segments.length) {
          if (message.textState === 'streaming') return true;
          throw new Error('Published reply is incomplete');
        }
        for (let i = existing.length; i < projected.segments.length; i++) {
          commit(replySegmentPublished({ ...common, segmentIndex: i, text: projected.segments[i]!.text, render: i === 0 ? render : {} }));
        }
        if (message.textState === 'streaming') segmenters.set(message.id, segmenter); else segmenters.delete(message.id);
        return existing.length > 0 || projected.segments.length > 0;
      }
      if (reply && message.textState === 'streaming') return false;
      if (existing.length) {
        const [row] = existing;
        if (existing.length !== 1 || row!.segmentIndex !== -1 || row!.text !== normalizeChatDisplayText(message.text) || row!.role !== message.role
          || row!.operationId !== message.operationId || row!.turnId !== message.turnId || row!.createdAt !== message.createdAt
          || !isDeepStrictEqual(stableRender(JSON.parse(row!.renderJson)), stableRender(render))) throw new Error('Published chat source changed');
        return true;
      }
      commit(chatSource({ ...common, role: message.role, text: message.text, render }));
      return true;
    },
  };
}

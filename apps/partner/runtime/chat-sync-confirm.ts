import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { EventSequenceNumber, LiveStoreEvent } from '@livestore/common/schema';
import { normalizeChatDisplayText } from './chat-events.ts';
import type { openChatSyncWriter } from './chat-sync-writer.ts';
import type { createS2Records } from './s2-records.ts';

type Writer = Awaited<ReturnType<typeof openChatSyncWriter>>;
type Records = ReturnType<typeof createS2Records>;
type Row = { id: string; sessionId: string; messageId: string; orderKey: string; segmentIndex: number;
  createdAt: number; turnId: string | null; operationId: string | null; role: string; text: string; renderJson: string; eventSeq: string };
class RowMoved extends Error {}

/** Read a single confirmed event without consuming an accidentally rewound prefix. */
async function confirmedPoint(store: Writer['store'], target: EventSequenceNumber.Client.Composite, signal: AbortSignal) {
  if (target.client !== 0 || target.global < 1) throw new Error('Invalid chat event sequence');
  const since = EventSequenceNumber.Client.fromGlobal(EventSequenceNumber.Global.make(target.global - 1));
  for (;;) {
    signal.throwIfAborted();
    const iterator = store.events({ since, until: target, batchSize: 1 })[Symbol.asyncIterator]();
    let waiting = true;
    try {
      const result = await new Promise<IteratorResult<Awaited<ReturnType<typeof iterator.next>>['value']>>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        iterator.next().then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
      });
      waiting = false;
      if (!result.done && result.value.seqNum.global > since.global) return result.value;
    } finally {
      // LiveStore's async generator cannot finish return() until a pending next()
      // settles. Closing the writer interrupts that pending subscription.
      const closed = iterator.return?.();
      if (closed) { if (waiting) void closed.catch(() => {}); else await closed; }
    }
    await delay(25, undefined, { signal });
  }
}

function displayArgs(args: unknown) {
  if (typeof args !== 'object' || args === null || !('text' in args) || typeof args.text !== 'string') return args;
  return { ...args, text: normalizeChatDisplayText(args.text) };
}

function expected(row: Row) {
  const common = { sessionId: row.sessionId, messageId: row.messageId, orderKey: row.orderKey, createdAt: row.createdAt,
    turnId: row.turnId, operationId: row.operationId, text: row.text, render: JSON.parse(row.renderJson) as unknown };
  return row.segmentIndex < 0
    ? { name: 'v1.ChatSource', args: { ...common, role: row.role } }
    : { name: 'v1.ReplySegmentPublished', args: { ...common, segmentIndex: row.segmentIndex } };
}

/** Confirm only the rows exposed by a bounded preview, not every segment of their messages. */
export async function confirmChatWindow(writer: Writer, records: Records, sessionId: string, rowIds: readonly string[], signal: AbortSignal) {
  if (rowIds.length > 30 || new Set(rowIds).size !== rowIds.length) throw new Error('Invalid chat preview');
  const read = () => rowIds.map(id => {
    const rows = writer.store.query({ query: 'SELECT id,sessionId,messageId,orderKey,segmentIndex,createdAt,turnId,operationId,role,displayText AS text,renderJson,eventSeq FROM chat_rows WHERE id=?', bindValues: [id] }) as Row[];
    if (rows.length !== 1 || rows[0]!.sessionId !== sessionId) throw new Error('Chat preview changed');
    return rows[0]!;
  });
  for (;;) {
    signal.throwIfAborted();
    const before = read();
    let max = 0;
    for (const row of before) {
      const sequence = EventSequenceNumber.Client.fromString(row.eventSeq);
      if (sequence.client !== 0 || sequence.global < 1) throw new Error('Invalid chat event sequence');
      max = Math.max(max, sequence.global);
      const event = await confirmedPoint(writer.store, sequence, signal);
      const value = expected(row);
      if (!EventSequenceNumber.Client.isEqual(event.seqNum, sequence) || event.name !== value.name || !isDeepStrictEqual(displayArgs(event.args), value.args)) {
        if (!isDeepStrictEqual(before, read())) break;
        throw new Error('Confirmed chat event changed');
      }
    }
    if (!isDeepStrictEqual(before, read())) continue;
    const tail = await records.tailBoundary(signal);
    if (!tail) {
      if (max) throw new Error('Chat sync S2 boundary missing');
      return null;
    }
    if (tail.event.seqNum < max) throw new Error('Chat sync S2 boundary behind preview');
    const sequence = EventSequenceNumber.Client.fromGlobal(EventSequenceNumber.Global.make(tail.event.seqNum));
    const confirmed = await confirmedPoint(writer.store, sequence, signal);
    if (!isDeepStrictEqual(LiveStoreEvent.Client.toGlobal(confirmed), tail.event)) throw new Error('Chat sync S2 boundary changed');
    if (!isDeepStrictEqual(before, read())) continue;
    if (!await records.verifyBoundary(tail.boundary, signal)) throw new Error('Chat sync S2 boundary changed');
    return tail.boundary;
  }
}

/** Verify the materialized rows against their confirmed events and a current S2 tail. */
export async function confirmChatPage(writer: Writer, records: Records, sessionId: string, messageIds: readonly string[], signal: AbortSignal) {
  const scan = async (verify: boolean) => {
    const hash = createHash('sha256');
    let max = 0;
    for (const id of messageIds) {
      const first = writer.store.query({ query: 'SELECT orderKey FROM chat_rows WHERE id IN (?, ?)',
        bindValues: [JSON.stringify([sessionId, id, -1]), JSON.stringify([sessionId, id, 0])] }) as Array<{ orderKey: string }>;
      if (first.length !== 1) throw new Error('Chat confirmation row missing');
      let segment = -2, count = 0;
      for (;;) {
        signal.throwIfAborted();
        const rows = writer.store.query({ query: 'SELECT id,sessionId,messageId,orderKey,segmentIndex,createdAt,turnId,operationId,role,displayText AS text,renderJson,eventSeq FROM chat_rows WHERE sessionId=? AND orderKey=? AND segmentIndex>? ORDER BY segmentIndex LIMIT 16',
          bindValues: [sessionId, first[0]!.orderKey, segment] }) as Row[];
        if (!rows.length) break;
        for (const row of rows) {
          if (row.messageId !== id || (count > 0 && segment === -1) || row.segmentIndex !== (count === 0 ? row.segmentIndex : segment + 1)
            || (count === 0 && row.segmentIndex !== -1 && row.segmentIndex !== 0)) throw new Error('Chat confirmation identity changed');
          const sequence = EventSequenceNumber.Client.fromString(row.eventSeq);
          if (sequence.client !== 0 || sequence.global < 1) throw new Error('Invalid chat event sequence');
          max = Math.max(max, sequence.global);
          hash.update(JSON.stringify(row));
          if (verify) {
            const event = await confirmedPoint(writer.store, sequence, signal);
            const value = expected(row);
            if (!EventSequenceNumber.Client.isEqual(event.seqNum, sequence) || event.name !== value.name || !isDeepStrictEqual(displayArgs(event.args), value.args)) {
              const latest = writer.store.query({ query: 'SELECT id,sessionId,messageId,orderKey,segmentIndex,createdAt,turnId,operationId,role,displayText AS text,renderJson,eventSeq FROM chat_rows WHERE id=?', bindValues: [row.id] }) as Row[];
              if (latest.length === 1 && !isDeepStrictEqual(latest[0], row)) throw new RowMoved();
              throw new Error('Confirmed chat event changed');
            }
          }
          segment = row.segmentIndex; count++;
        }
      }
      if (!count) throw new Error('Chat confirmation row missing');
    }
    return { hash: hash.digest('hex'), max };
  };
  for (;;) {
    try {
      const checked = await scan(true);
      const boundary = await records.tailBoundary(signal);
      if (!boundary) {
        if (checked.max) throw new Error('Chat sync S2 boundary missing');
        return null;
      }
      if (boundary.event.seqNum < checked.max) throw new Error('Chat sync S2 boundary behind page');
      const seq = EventSequenceNumber.Client.fromGlobal(EventSequenceNumber.Global.make(boundary.event.seqNum));
      const confirmed = await confirmedPoint(writer.store, seq, signal);
      if (!isDeepStrictEqual(LiveStoreEvent.Client.toGlobal(confirmed), boundary.event)) throw new Error('Chat sync S2 boundary changed');
      const current = await scan(false);
      if (current.hash !== checked.hash || current.max !== checked.max) throw new RowMoved();
      if (!await records.verifyBoundary(boundary.boundary, signal)) throw new Error('Chat sync S2 boundary changed');
      return boundary.boundary;
    } catch (error) {
      if (!(error instanceof RowMoved)) throw error;
      await delay(25, undefined, { signal });
    }
  }
}

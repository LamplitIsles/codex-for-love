import { createHash } from 'node:crypto';
import type { openChatSyncWriter } from './chat-sync-writer.ts';

type Writer = Awaited<ReturnType<typeof openChatSyncWriter>>;
export type ChatSyncScope = { sessionId: string; generation: string; writer: Writer; recentReady: boolean };
export type ChatSyncRow = { id: string; sessionId: string; messageId: string; orderKey: string; segmentIndex: number;
  createdAt: number; turnId: string | null; operationId: string | null; role: string; text: string; renderJson: string };
export type ChatSyncRecent = { version: 1; sessionId: string; generation: string; storeId: string; rows: ChatSyncRow[]; truncated: boolean };

export function chatSyncStoreId(sessionId: string, generation: string): string {
  return `cfl-${createHash('sha256').update(JSON.stringify(['cfl-chat-v1', sessionId, generation])).digest('hex')}`;
}

/** Preview only; it never supplies an event cursor. Undefined means retry. */
export async function readChatSyncRecent(current: () => Promise<ChatSyncScope | undefined>): Promise<ChatSyncRecent | undefined> {
  const scope = await current();
  if (!scope?.recentReady) return;
  const { sessionId, generation, writer } = scope;
  const candidates = writer.store.query({ query: 'SELECT id, sessionId, messageId, orderKey, segmentIndex, createdAt, turnId, operationId, role, displayText AS text, renderJson FROM chat_rows WHERE sessionId = ? ORDER BY orderKey DESC, segmentIndex DESC LIMIT 31', bindValues: [sessionId] }) as ChatSyncRow[];
  const rows: ChatSyncRow[] = [];
  let bytes = 2; // JSON array brackets
  for (const row of candidates.slice(0, 30)) {
    const size = Buffer.byteLength(JSON.stringify(row));
    if (size > 2 * 1024 * 1024) {
      if (rows.length) break;
      throw new Error('Chat preview row exceeds limit');
    }
    if (rows.length && bytes + 1 + size > 256 * 1024) break;
    bytes += size + (rows.length ? 1 : 0); rows.push(row);
  }
  const after = await current();
  if (!after?.recentReady || after.sessionId !== sessionId || after.generation !== generation || after.writer !== writer) return;
  return { version: 1, sessionId, generation, storeId: chatSyncStoreId(sessionId, generation), rows: rows.reverse(), truncated: rows.length < candidates.length };
}

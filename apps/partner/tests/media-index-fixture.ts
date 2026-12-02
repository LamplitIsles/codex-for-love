import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMediaPublisher as createOwner, mediaKey, type MediaKind } from '../runtime/conversation-media.ts';
import { readIndexedMediaPage } from '../runtime/indexed-conversation-media.ts';
import { Store } from '../runtime/store.ts';
import type { MediaIndexEntry } from '../runtime/media-index.ts';

type TestEntry = { kind: 'voice'; messageId: string; createdAt: number; voice: { id: string } }
  | { kind: 'file'; messageId: string; createdAt: number; file: { attachmentId: string; name: string; mediaType: string; size: number; path: string } };
export { mediaKey };
export const readMediaPage = (path: string, marker: string, session: string | undefined, kind: MediaKind, cursor?: string) =>
  readIndexedMediaPage(join(dirname(path), 'session.sqlite'), marker, session, kind, cursor);

/** Test-owned producer for exercising the same index and owner lock as Partner. */
export async function createMediaPublisher(path: string) {
  const store = new Store(join(dirname(path), 'session.sqlite'));
  let owner: Awaited<ReturnType<typeof createOwner>>;
  try { owner = await createOwner(path); } catch (error) { await store.close(); throw error; }
  const collectionId = randomUUID();
  return {
    store, generation: owner.generation,
    async publish(sessionId: string, key: string, entries: readonly TestEntry[]) {
      const db = (store as unknown as { db: DatabaseSync }).db;
      const positions = new Map<string, number>();
      const rows: MediaIndexEntry[] = entries.map(entry => {
        if (entry.kind === 'voice') return { kind: 'voice', messageId: entry.messageId, turnId: 'fixture', createdAt: entry.createdAt, audioId: entry.voice.id };
        const position = positions.get(entry.messageId) ?? 0; positions.set(entry.messageId, position + 1);
        db.prepare('INSERT OR REPLACE INTO input_files(id,operation_id,owner_id,session_id,position,name,media_type,size,path) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(entry.file.attachmentId, entry.messageId, 'owner', sessionId, position, JSON.stringify(entry.file.name), JSON.stringify(entry.file.mediaType), entry.file.size, entry.file.path);
        return { kind: 'file', messageId: entry.messageId, turnId: 'fixture', createdAt: entry.createdAt, attachmentId: entry.file.attachmentId };
      });
      await store.replaceMediaIndexTurn(collectionId, 'fixture', ['file', 'voice'], rows, sessionId);
      await store.writeMediaIndex(collectionId, [], { kind: 'live', collectionId, sessionId, generation: owner.generation, cursorKey: key });
    },
    async publishWithGeneration(sessionId: string, key: string, generation: string) {
      await store.writeMediaIndex(collectionId, [], { kind: 'live', collectionId, sessionId, generation, cursorKey: key });
    },
    revoke: owner.revoke,
    async close() { try { await owner.close(); } finally { await store.close(); } },
  };
}

import { randomUUID } from 'node:crypto';
import { makeAdapter } from '@livestore/adapter-node';
import { createStorePromise } from '@livestore/livestore';
import { chatSchema } from '../runtime/chat-events.ts';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { startChatSyncFeed } from '../runtime/chat-sync-feed.ts';
import type { openChatSyncWriter } from '../runtime/chat-sync-writer.ts';
import type { Partner } from '../runtime/partner.ts';
import { transientProgress } from './chat-sync-progress-fixture.ts';

/** Exercise the production native feed and materialized rows in test-owned memory. */
export async function nativeSyncReader(partner: Partner) {
  const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
  const id = `fixture-${randomUUID()}`;
  const store = await createStorePromise({ storeId: id, schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: id, storage: { type: 'in-memory' } }) });
  let failure: string | undefined;
  const feed = await startChatSyncFeed(createCodexChatBackend(partner), { store } as Awaited<ReturnType<typeof openChatSyncWriter>>,
    session, generation, reason => { failure = reason; }, transientProgress(generation));
  return {
    rows() {
      if (failure) throw new Error(`Native sync failed: ${failure}`);
      return store.query({ query: 'SELECT messageId,role,displayText AS text,operationId,turnId,createdAt,orderKey,segmentIndex,renderJson FROM chat_rows WHERE sessionId=? ORDER BY orderKey,segmentIndex', bindValues: [session] }) as Array<{
        messageId: string; role: string; text: string; operationId: string | null; turnId: string | null; createdAt: number; orderKey: string; segmentIndex: number; renderJson: string;
      }>;
    },
    async close() { await feed.close(); await store.shutdownPromise(); },
  };
}

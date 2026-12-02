import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { makeAdapter } from '@livestore/adapter-node';
import { createStorePromise } from '@livestore/livestore';
import { UnknownError } from '@livestore/common';
import { Effect } from 'effect';
import { makeSyncBackend } from '@livestore/sync-s2';
import { getAccountUrl, getBasinUrl, getPushHeaders, type S2Config } from '@livestore/sync-s2/s2-proxy-helpers';
import { chatSchema } from './chat-events.ts';
import { pullChatSync } from './chat-sync-proxy.ts';
import { createS2Appender } from './s2-append.ts';
import { privateChatSyncDirectory } from './s2-lite.ts';

export function createChatSyncPush(config: S2Config, storeId: string, request: typeof fetch = fetch) {
  const append = createS2Appender(config, storeId, request);
  let ready = true;
  return {
    get ready() { return ready; },
    async push(batch: import('@livestore/sync-s2').ApiSchema.PushPayload['batch']) {
      try { await append(batch); ready = true; }
      catch (error) { ready = false; throw error; }
    },
  };
}

/** Use the official pull provider and a single controlled, conditional writer. */
export async function openChatSyncWriter(config: S2Config, storeId: string, directory: string, onConflict?: () => void, request: typeof fetch = fetch, holdPush = false) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/u.test(storeId)) throw new Error('Invalid sync store');
  const create = async (url: string, headers: Record<string, string>, value: unknown) => {
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(value) });
    if (!response.ok && response.status !== 409) { await response.body?.cancel(); throw new Error(`S2 initialization failed (${response.status})`); }
    await response.body?.cancel();
  };
  const headers = getPushHeaders(config);
  await create(getAccountUrl(config, '/basins'), { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' }, { basin: config.basin });
  await create(getBasinUrl(config, '/streams'), headers, { stream: storeId });
  await privateChatSyncDirectory(directory);
  const append = createChatSyncPush(config, storeId, request);
  // A checkpoint-free installation can contain an unconfirmed local tail.
  // Pull and inspect it before allowing the adapter to resume any push.
  let releasePush!: (allowed: boolean) => void;
  const pushGate = new Promise<boolean>(resolve => { releasePush = resolve; });
  if (!holdPush) releasePush(true);
  const secretPath = `/${randomBytes(32).toString('hex')}`;
  const proxy = createServer(async (request, response) => {
    try {
      if (new URL(request.url ?? '/', 'http://localhost').pathname !== secretPath) { response.writeHead(404).end(); return; }
      await pullChatSync(request, response, { config, storeId: () => storeId }, () => true, () => {});
    } catch {
      if (!response.destroyed) { if (!response.headersSent) response.writeHead(503); response.end(); }
    }
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = proxy.address();
  if (!address || typeof address === 'string') throw new Error('Sync writer transport unavailable');
  try {
    const official = makeSyncBackend({ endpoint: `http://127.0.0.1:${address.port}${secretPath}` });
    const backend: typeof official = args => official(args).pipe(Effect.map(sync => ({ ...sync,
      push: batch => Effect.tryPromise({
        try: async () => { if (!await pushGate) throw new Error('Chat sync writer closed'); await append.push(batch); },
        catch: cause => {
          if (cause instanceof Error && (cause.message === 'S2 predecessor mismatch' || cause.message === 'Non-contiguous sync batch' || cause.message === 'Previous S2 push is unresolved')) onConflict?.();
          return new UnknownError({ cause });
        },
      }),
    })));
    const store = await createStorePromise({ storeId, schema: chatSchema, disableDevtools: true, adapter: makeAdapter({
      clientId: 'cfl-chat-writer', sessionId: 'cfl-chat-writer', storage: { type: 'fs', baseDirectory: directory },
      sync: { backend },
    }) });
    return { store, releasePush() { releasePush(true); }, get ready() { return append.ready; }, async close() {
      releasePush(false);
      try { await store.shutdownPromise(); }
      finally { proxy.closeAllConnections(); await new Promise<void>((resolve, reject) => proxy.close(error => error ? reject(error) : resolve())); }
    } };
  } catch (error) {
    proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); throw error;
  }
}

import { join } from 'node:path';
import { createCodexChatBackend } from './chat.ts';
import { startS2Lite, privateChatSyncDirectory } from './s2-lite.ts';
import { openChatSyncWriter } from './chat-sync-writer.ts';
import { chatSyncDiagnostics, chatSyncFailure, startChatSyncFeed } from './chat-sync-feed.ts';
import { chatSyncStoreId, readChatSyncRecent, type ChatSyncScope } from './chat-sync-recent.ts';
import type { ChatSyncProxy } from './chat-sync-proxy.ts';
import type { Partner } from './partner.ts';
import { processLog } from './logging.ts';

const S2_SHA256 = '55d2cdf8b97cef44e7625cfb6ac4e44622a966248a1b8c27694ea54733713f96';

/** Runs in the background: an unavailable sync does not prevent the web server from starting. */
export function createChatSyncController(partner: Partner, state: string, binary: string, options: { verifyBinary?: boolean; request?: typeof fetch } = {}): ChatSyncProxy {
  type Active = ChatSyncScope & { storeId: string; historyStore: Partner['historyStore']; feed: Awaited<ReturnType<typeof startChatSyncFeed>> };
  let active: Active | undefined, service: Awaited<ReturnType<typeof startS2Lite>> | undefined;
  let closed = false, failed = false, polling = false, timer: ReturnType<typeof setInterval> | undefined;
  let work: Promise<void> = Promise.resolve(), cleanup: Promise<void> = Promise.resolve();
  const dispose = async (scope: Active) => { try { await scope.feed.close(); } finally { await scope.writer.close(); } };
  const unavailable = (reason = 'service_unavailable', diagnostics?: { bytes: number; messageId: string }) => {
    if (failed) return;
    failed = true;
    processLog('chat_sync.unavailable', { reason, ...diagnostics });
    const old = active; active = undefined;
    if (old) cleanup = cleanup.then(() => dispose(old)).catch(() => { processLog('chat_sync.cleanup_failed'); });
  };
  const config = { basin: 'cfl-chat', token: 'unused', lite: true, accountBase: 'http://127.0.0.1:1/v1', basinBase: 'http://127.0.0.1:1/v1' };
  const proxy: ChatSyncProxy = {
    config,
    storeId: () => !closed && !failed && service?.alive() && active?.recentReady && active.writer.ready && partner.historyStore === active.historyStore
      && partner.historySession() === active.sessionId ? active.storeId : undefined,
    async confirm() {
      const scope = active;
      if (!scope || proxy.storeId() !== scope.storeId) return false;
      const current = await scope.historyStore.historyIndexState(scope.sessionId);
      return active === scope && proxy.storeId() === scope.storeId && current?.historyId === scope.generation;
    },
    async recent() {
      return readChatSyncRecent(async () => {
        const scope = active;
        if (!scope || !scope.writer.ready || closed || failed || !service?.alive() || partner.historyStore !== scope.historyStore || partner.historySession() !== scope.sessionId) return;
        const current = await scope.historyStore.historyIndexState(scope.sessionId);
        return current?.historyId === scope.generation && active === scope && partner.historyStore === scope.historyStore
          && partner.historySession() === scope.sessionId ? scope : undefined;
      });
    },
    async close() {
      if (closed) return;
      closed = true; if (timer) clearInterval(timer);
      try {
        await work; await cleanup;
        const previous = active; active = undefined;
        if (previous) await dispose(previous);
      } finally { await service?.stop(); }
    },
  };
  async function refresh() {
    if (polling || closed || failed || !service?.alive()) return;
    polling = true;
    try {
      await cleanup;
      const sessionId = partner.historySession();
      const historyStore = partner.historyStore;
      if (active) {
        const state = await historyStore.historyIndexState(sessionId);
        if (active.historyStore === historyStore && active.sessionId === sessionId && state?.historyId === active.generation) return;
        const old = active; active = undefined;
        await dispose(old);
      }
      if (closed || failed || !service.alive()) return;
      const backend = createCodexChatBackend(partner);
      let initial;
      try { initial = await backend.historySync({ kind: 'start', sessionId }); }
      catch { return; } // History hydration or delivery reconciliation can still be in progress.
      if (initial.kind !== 'start' || partner.historyStore !== historyStore || partner.historySession() !== sessionId) return;
      const generation = initial.historyId, storeId = chatSyncStoreId(sessionId, generation);
      const writerRoot = join(state, 'chat-sync', 'writer');
      await privateChatSyncDirectory(writerRoot);
      let invalid = false;
      const writer = await openChatSyncWriter(service.config, storeId, join(writerRoot, storeId), () => { invalid = true; unavailable('sync_conflict'); }, options.request);
      try {
        const feed = await startChatSyncFeed(backend, writer, sessionId, generation, (reason, diagnostics) => {
          invalid = true;
          if (reason !== 'scope_changed') { unavailable(reason, diagnostics); return; }
          const old = active;
          if (old?.writer === writer) {
            active = undefined;
            cleanup = cleanup.then(() => dispose(old)).catch(() => { processLog('chat_sync.cleanup_failed'); });
          }
        });
        const current = await historyStore.historyIndexState(sessionId);
        if (closed || failed || invalid || !service.alive() || partner.historyStore !== historyStore || partner.historySession() !== sessionId || current?.historyId !== generation) {
          await feed.close(); await writer.close(); return;
        }
        active = { sessionId, generation, storeId, writer, feed, historyStore, get recentReady() { return feed.recentReady; } };
      } catch (error) { await writer.close(); if (chatSyncFailure(error) !== 'scope_changed') unavailable(chatSyncFailure(error), chatSyncDiagnostics(error)); }
    } finally { polling = false; }
  }
  work = (async () => {
    try {
      service = await startS2Lite(state, binary, { ...(options.verifyBinary === false ? {} : { sha256: S2_SHA256 }), onExit: () => unavailable('s2_exited') });
      if (closed) { await service.stop(); return; }
      Object.assign(proxy.config, service.config);
      await refresh();
      timer = setInterval(() => { if (!polling && !closed && !failed) work = refresh().catch(() => unavailable()); }, 1000); timer.unref();
    } catch { unavailable(); }
  })();
  return proxy;
}

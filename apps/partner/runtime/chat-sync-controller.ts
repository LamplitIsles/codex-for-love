import { join } from 'node:path';
import { createCodexChatBackend } from './chat.ts';
import { startS2Lite, privateChatSyncDirectory } from './s2-lite.ts';
import { openChatSyncWriter } from './chat-sync-writer.ts';
import { chatSyncDiagnostics, chatSyncFailure, startChatSyncFeed } from './chat-sync-feed.ts';
import { chatSyncStoreId, readChatSyncRecent, type ChatSyncScope } from './chat-sync-recent.ts';
import type { ChatSyncProxy } from './chat-sync-proxy.ts';
import type { Partner } from './partner.ts';
import { processLog } from './logging.ts';
import { createS2Records } from './s2-records.ts';
import { confirmChatPage, confirmChatWindow } from './chat-sync-confirm.ts';
import { confirmedReplyChanged, nativeConfirmedTailChanged } from './chat-sync-native-verify.ts';

const S2_SHA256 = '55d2cdf8b97cef44e7625cfb6ac4e44622a966248a1b8c27694ea54733713f96';

/** Runs in the background: an unavailable sync does not prevent the web server from starting. */
export function createChatSyncController(partner: Partner, state: string, binary: string, options: { verifyBinary?: boolean; request?: typeof fetch } = {}): ChatSyncProxy {
  type Active = ChatSyncScope & { storeId: string; historyStore: Partner['historyStore']; feed: Awaited<ReturnType<typeof startChatSyncFeed>> };
  let active: Active | undefined, service: Awaited<ReturnType<typeof startS2Lite>> | undefined;
  let closed = false, failed = false, polling = false, repairing = false, timer: ReturnType<typeof setInterval> | undefined;
  let scopeToken: object | undefined;
  let opening: AbortController | undefined;
  let tailChecking = false, tailHint: { turnId: string; itemId: string } | undefined;
  let tailTask: Promise<void> | undefined, tailAbort: AbortController | undefined, tailTimer: ReturnType<typeof setTimeout> | undefined;
  let work: Promise<void> = Promise.resolve(), cleanup: Promise<void> = Promise.resolve();
  const dispose = async (scope: Active) => { try { await scope.feed.close(); } finally { await scope.writer.close(); } };
  const preview = (writer: Active['writer'], sessionId: string) => writer.store.query({
    query: 'SELECT id,messageId,eventSeq,orderKey,segmentIndex,turnId,role,displayText AS text FROM chat_rows WHERE sessionId=? ORDER BY orderKey DESC,segmentIndex DESC LIMIT 30',
    bindValues: [sessionId],
  }) as Array<{ id: string; messageId: string; eventSeq: string; orderKey: string; segmentIndex: number; turnId: string | null; role: string; text: string }>;
  const cancelTailCheck = () => {
    tailChecking = false; tailHint = undefined; tailAbort?.abort();
    if (tailTimer) { clearTimeout(tailTimer); tailTimer = undefined; }
  };
  const unavailable = (reason = 'service_unavailable', diagnostics?: { bytes: number; messageId: string }) => {
    if (failed) return;
    failed = true;
    cancelTailCheck();
    scopeToken = undefined;
    processLog('chat_sync.unavailable', { reason, ...diagnostics });
    const old = active; active = undefined;
    if (old) cleanup = cleanup.then(() => dispose(old)).catch(() => { processLog('chat_sync.cleanup_failed'); });
  };
  const config = { basin: 'cfl-chat', token: 'unused', lite: true, accountBase: 'http://127.0.0.1:1/v1', basinBase: 'http://127.0.0.1:1/v1' };
  const proxy: ChatSyncProxy = {
    config,
    storeId: () => !closed && !failed && !tailChecking && service?.alive() && active?.recentReady && active.writer.ready && partner.historyStore === active.historyStore
      && partner.historySession() === active.sessionId ? active.storeId : undefined,
    async confirm() {
      const scope = active;
      if (!scope || proxy.storeId() !== scope.storeId) return false;
      const current = await scope.historyStore.chatSyncGeneration(scope.sessionId);
      return active === scope && proxy.storeId() === scope.storeId && current === scope.generation;
    },
    async recent() {
      return readChatSyncRecent(async () => {
        const scope = active;
        if (!scope || !scope.writer.ready || closed || failed || tailChecking || !service?.alive() || partner.historyStore !== scope.historyStore || partner.historySession() !== scope.sessionId) return;
        const current = await scope.historyStore.chatSyncGeneration(scope.sessionId);
        return current === scope.generation && active === scope && partner.historyStore === scope.historyStore
          && partner.historySession() === scope.sessionId ? scope : undefined;
      });
    },
    async close() {
      if (closed) return;
      closed = true; offGenerationFence(); offIndexedItem(); cancelTailCheck(); scopeToken = undefined; opening?.abort(); if (timer) clearInterval(timer);
      try {
        await work; await cleanup; await tailTask?.catch(() => undefined);
        const previous = active; active = undefined;
        if (previous) await dispose(previous);
      } finally { await service?.stop(); }
    },
  };
  async function refresh() {
    if (polling || closed || failed || repairing || !service?.alive()) return;
    polling = true;
    try {
      await cleanup;
      const sessionId = partner.historySession();
      const historyStore = partner.historyStore;
      if (active) {
        const old = active, token = scopeToken;
        let state;
        try { state = await historyStore.chatSyncGeneration(sessionId); }
        catch {
          if (!closed && active === old && scopeToken === token && partner.historyStore === historyStore && partner.historySession() === sessionId) unavailable();
          return;
        }
        if (closed || active !== old || scopeToken !== token || partner.historyStore !== historyStore || partner.historySession() !== sessionId) return;
        if (old.historyStore === historyStore && old.sessionId === sessionId && state === old.generation) return;
        active = undefined; scopeToken = undefined;
        cancelTailCheck(); await tailTask?.catch(() => undefined);
        await dispose(old);
      }
      if (closed || failed || !service.alive()) return;
      const backend = createCodexChatBackend(partner);
      let generation: string;
      try { generation = await historyStore.chatSyncGeneration(sessionId); }
      catch { return; }
      if (partner.historyStore !== historyStore || partner.historySession() !== sessionId) return;
      const storeId = chatSyncStoreId(sessionId, generation);
      const token = {}; scopeToken = token;
      const openAbort = new AbortController(); opening = openAbort;
      const gateSignal = () => AbortSignal.any([openAbort.signal, AbortSignal.timeout(5000)]);
      let invalid = false, writer: Awaited<ReturnType<typeof openChatSyncWriter>> | undefined;
      const ownsScope = () => !closed && !failed && scopeToken === token && partner.historyStore === historyStore && partner.historySession() === sessionId;
      const scopeFailure = async (reason: string, diagnostics?: { bytes: number; messageId: string }) => {
        if (!ownsScope()) return;
        let current;
        try { current = await historyStore.chatSyncGeneration(sessionId); }
        catch { if (ownsScope()) unavailable(reason, diagnostics); return; }
        if (!ownsScope()) return;
        if (current === generation) { unavailable(reason, diagnostics); return; }
        scopeToken = undefined;
        const old = active;
        if (old && writer && old.writer === writer) {
          active = undefined; cancelTailCheck();
          cleanup = cleanup.then(() => dispose(old)).catch(() => { processLog('chat_sync.cleanup_failed'); });
        }
      };
      const gateFailure = async (error: unknown) => {
        if (!ownsScope()) return;
        // A timeout or failed read did not establish that S2 changed. The
        // next refresh may repeat the read without publishing or replaying an
        // admission; an actual mismatch still closes this generation.
        if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'
          || error instanceof TypeError || error.message === 'S2 read failed')) {
          scopeToken = undefined;
          processLog('chat_sync.retry', { reason: error.name === 'TimeoutError' ? 'sync_timeout' : 'sync_unavailable' });
          return;
        }
        await scopeFailure('sync_conflict');
      };
      try {
        const checkpoint = await historyStore.nativeChatSyncProgress(sessionId, generation);
        const records = createS2Records(service.config, storeId, options.request);
        // Check a saved physical anchor before the adapter can resume a push.
        if (checkpoint.upstream && checkpoint.upstream !== 'empty') {
          try {
            if (!await records.verifyBoundary(checkpoint.upstream, gateSignal())) throw new Error('Chat sync S2 boundary changed');
          } catch (error) { await gateFailure(error); return; }
        }
        if (!ownsScope() || !service.alive()) return;
        const writerRoot = join(state, 'chat-sync', 'writer');
        await privateChatSyncDirectory(writerRoot);
        if (!ownsScope() || !service.alive()) return;
        writer = await openChatSyncWriter(service.config, storeId, join(writerRoot, storeId), () => {
          invalid = true; void scopeFailure('sync_conflict');
        }, options.request, true);
        const openedWriter = writer;
        // Pull stays available while pushes are gated. Compare the real tail
        // with the current confirmed event before letting the existing
        // conditional appender inspect and, if appropriate, send local work.
        try { await confirmChatWindow(openedWriter, records, sessionId, [], gateSignal()); }
        catch (error) {
          await openedWriter.close();
          await gateFailure(error);
          return;
        }
        if (!ownsScope() || invalid || !service.alive()) { await openedWriter.close(); return; }
        openedWriter.releasePush();
        // The local window may contain previously confirmed events whose
        // physical S2 records were subsequently lost. A zero current tail
        // alone cannot distinguish that case from a first pending push.
        // Confirm the actual bounded preview before exposing either endpoint.
        const window = () => preview(openedWriter, sessionId);
        let verifiedNativeVersion: number | undefined;
        try {
          for (;;) {
            const before = window();
            await confirmChatWindow(openedWriter, records, sessionId, before.map(row => row.id), gateSignal());
            if (!ownsScope() || invalid || !service.alive()) { await openedWriter.close(); return; }
            const version = partner.historyMediaVersion();
            let changed: boolean;
            try { changed = await nativeConfirmedTailChanged(backend.nativeSync, sessionId, checkpoint.newer, before, gateSignal()); }
            catch {
              // An unavailable native read is not proof of a rewrite. Keep the
              // preview closed and let the existing refresh retry the read.
              scopeToken = undefined; await openedWriter.close();
              processLog('chat_sync.retry', { reason: 'native_unavailable' }); return;
            }
            if (!ownsScope() || invalid || !service.alive()) { await openedWriter.close(); return; }
            if (version !== partner.historyMediaVersion() || JSON.stringify(before) !== JSON.stringify(window())) continue;
            if (changed) {
              scopeToken = undefined; await openedWriter.close();
              partner.historyRequestNativeRepair(sessionId, generation, version);
              return;
            }
            verifiedNativeVersion = checkpoint.newer && before.length ? version : undefined;
            break;
          }
        } catch (error) {
          await openedWriter.close();
          await gateFailure(error);
          return;
        }
        const feed = await startChatSyncFeed(backend, openedWriter, sessionId, generation, (reason, diagnostics) => {
          invalid = true;
          if (reason !== 'scope_changed') { void scopeFailure(reason, diagnostics); return; }
          const old = active;
          if (old?.writer === openedWriter) {
            active = undefined; cancelTailCheck();
            if (scopeToken === token) scopeToken = undefined;
            cleanup = cleanup.then(() => dispose(old)).catch(() => { processLog('chat_sync.cleanup_failed'); });
          }
        }, {
          checkpoint,
          read: () => historyStore.nativeChatSyncProgress(sessionId, generation),
          confirm: (ids, signal) => confirmChatPage(openedWriter, records, sessionId, ids, signal),
          verify: (boundary, signal) => records.verifyBoundary(boundary, signal),
          advance: (expected, change) => {
            if (partner.historyStore !== historyStore || partner.historySession() !== sessionId) throw new Error('Chat session changed');
            return historyStore.advanceNativeChatSync(sessionId, generation, expected, change);
          },
        });
        const current = await historyStore.chatSyncGeneration(sessionId);
        if (!ownsScope() || invalid || !service.alive() || current !== generation
          || (verifiedNativeVersion !== undefined && verifiedNativeVersion !== partner.historyMediaVersion())) {
          await feed.close(); await openedWriter.close(); return;
        }
        active = { sessionId, generation, storeId, writer: openedWriter, feed, historyStore, get recentReady() { return feed.recentReady; } };
      } catch (error) {
        await writer?.close();
        if (chatSyncFailure(error) !== 'scope_changed') await scopeFailure(chatSyncFailure(error), chatSyncDiagnostics(error));
      } finally { if (opening === openAbort) opening = undefined; }
    } finally { polling = false; }
  }
  const scheduleTailCheck = () => {
    if (tailTask || !tailHint || closed || failed) return;
    const scope = active;
    if (!scope || !service?.alive()) { cancelTailCheck(); return; }
    const controller = new AbortController(); tailAbort = controller;
    const task = (async () => {
      let retry = false;
      while (tailHint && !closed && active === scope && !controller.signal.aborted) {
        const hint: { turnId: string; itemId: string } = tailHint; tailHint = undefined;
        const version = partner.historyMediaVersion();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
        const before = preview(scope.writer, scope.sessionId);
        if (!before.some(row => row.turnId === hint.turnId && row.messageId === hint.itemId && row.role === 'agent')) continue;
        let item;
        try { [item] = await partner.historyItems(hint.turnId, [hint.itemId], signal); }
        catch { retry = true; tailHint ??= hint; break; }
        if (closed || active !== scope || controller.signal.aborted) return;
        if (!item) { retry = true; tailHint ??= hint; break; }
        if (partner.historyMediaVersion() !== version) { tailHint ??= hint; continue; }
        if (!confirmedReplyChanged(scope.sessionId, hint.turnId, item, before)) continue;
        let shell: Awaited<ReturnType<Partner['historyTurnPage']>>;
        try {
          const checkpoint = await scope.historyStore.nativeChatSyncProgress(scope.sessionId, scope.generation);
          const media = await scope.historyStore.mediaScanState(scope.sessionId, scope.generation);
          const cursor = checkpoint.newer?.turnId === hint.turnId ? checkpoint.newer.turnCursor
            : media.latest?.turnId === hint.turnId ? media.latest.turnCursor : undefined;
          if (!cursor) continue;
          shell = await partner.historyTurnPage(cursor, 'asc', 'notLoaded', signal);
        } catch { retry = true; tailHint ??= hint; break; }
        if (closed || active !== scope || controller.signal.aborted) return;
        if (!shell.turn || shell.turn.id !== hint.turnId || shell.turn.status !== 'completed') continue;
        try { await confirmChatWindow(scope.writer, createS2Records(service!.config, scope.storeId, options.request), scope.sessionId, before.map(row => row.id), signal); }
        catch (error) {
          if (closed || active !== scope || controller.signal.aborted) return;
          if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError' || error instanceof TypeError || error.message === 'S2 read failed')) {
            retry = true; tailHint ??= hint; break;
          }
          const generation = await scope.historyStore.chatSyncGeneration(scope.sessionId);
          if (active === scope && generation === scope.generation) unavailable('sync_conflict');
          return;
        }
        let verified;
        try { [verified] = await partner.historyItems(hint.turnId, [hint.itemId], signal); }
        catch { retry = true; tailHint ??= hint; break; }
        if (closed || active !== scope || controller.signal.aborted) return;
        if (!verified) { retry = true; tailHint ??= hint; break; }
        if (partner.historyMediaVersion() !== version || JSON.stringify(before) !== JSON.stringify(preview(scope.writer, scope.sessionId))) {
          tailHint ??= hint; continue;
        }
        if (!confirmedReplyChanged(scope.sessionId, hint.turnId, verified, before)) continue;
        active = undefined; scopeToken = undefined;
        await dispose(scope);
        tailChecking = false;
        partner.historyRequestNativeRepair(scope.sessionId, scope.generation, version);
        return;
      }
      if (retry && !closed && active === scope && !controller.signal.aborted) {
        processLog('chat_sync.retry', { reason: 'native_unavailable' });
        tailTimer = setTimeout(() => { tailTimer = undefined; scheduleTailCheck(); }, 1000); tailTimer.unref();
      } else if (!tailHint) tailChecking = false;
    })();
    tailTask = task;
    void task.catch(() => { if (!closed && active === scope) unavailable('sync_conflict'); }).finally(() => {
      if (tailTask === task) tailTask = undefined;
      if (tailAbort === controller) tailAbort = undefined;
      if (tailHint && !tailTimer && !closed && active === scope) scheduleTailCheck();
    });
  };
  const offIndexedItem = partner.subscribeIndexedItem((turnId, itemId) => {
    const scope = active;
    if (!scope || closed || failed || repairing || !service?.alive()) return;
    if (!preview(scope.writer, scope.sessionId).some(row => row.turnId === turnId && row.messageId === itemId && row.role === 'agent')) return;
    tailHint = { turnId, itemId }; tailChecking = true; scheduleTailCheck();
  });
  const offGenerationFence = partner.subscribeGenerationFence(async (sessionId, generation) => {
    if (closed || partner.historySession() !== sessionId || (active && active.generation !== generation)) return () => {};
    repairing = true;
    cancelTailCheck();
    scopeToken = undefined;
    opening?.abort();
    const previous = active; active = undefined;
    await tailTask?.catch(() => undefined);
    if (previous) await dispose(previous);
    await cleanup;
    await work;
    return () => {
      if (closed) return;
      repairing = false;
      if (!failed && service?.alive()) work = refresh().catch(() => unavailable());
    };
  });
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

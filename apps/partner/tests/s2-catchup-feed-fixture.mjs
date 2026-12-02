import { join } from 'node:path';
import { Store } from '../runtime/store.ts';
import { openChatSyncWriter } from '../runtime/chat-sync-writer.ts';
import { startChatSyncFeed } from '../runtime/chat-sync-feed.ts';
import { createS2Records } from '../runtime/s2-records.ts';
import { confirmChatPage } from '../runtime/chat-sync-confirm.ts';
import { nativeFixture } from './chat-sync-progress-fixture.ts';

const [base, directory] = process.argv.slice(2);
const emit = value => process.stdout.write(`PROBE ${JSON.stringify(value)}\n`);
const state = new Store(join(directory, 'history.sqlite'));
const generation = await state.chatSyncGeneration('synthetic');
const config = { basin: 'fixture', token: 'fixture', basinBase: base, accountBase: base, lite: true };
const records = createS2Records(config, 'catchup-fixture');
const checkpoint = await state.nativeChatSyncProgress('synthetic', generation);
try { if (checkpoint.upstream && checkpoint.upstream !== 'empty' && !await records.verifyBoundary(checkpoint.upstream, AbortSignal.timeout(5000))) throw new Error('boundary changed'); }
catch { emit({ type: 'conflict' }); await state.close(); process.exit(0); }
const writer = await openChatSyncWriter(config, 'catchup-fixture', join(directory, 'writer'), () => emit({ type: 'conflict' }));
const message = id => ({ id, role: 'user', text: 'x'.repeat(540_000), createdAt: 1, operationId: id, turnId: 'turn' });
const live = { ...message('live'), turnId: 'live-turn' };
const stage = process.env.S2_APPEND_GAP ?? '0';
const ids = ['old-0', 'old-1', 'old-2', ...(stage === '0' ? [] : ['new-0', 'new-1', 'new-2', 'new-3']), ...(stage === '2' ? ['new-4', 'new-5'] : [])];
const newest = ids.at(-1);
let view = { sessionId: 'synthetic', activeTurnId: null, messages: [message(newest)] }, listener;
const native = nativeFixture(ids.map(id => [message(id)]));
let lastDirection;
const turnPage = native.historyTurnPage;
native.historyTurnPage = async (...args) => { lastDirection = args[1] ?? 'asc'; return await turnPage(...args); };
const itemPage = native.historyItemPage;
native.historyItemPage = async (...args) => {
  const page = await itemPage(...args);
  emit({ type: 'native-page', count: page.items.length, limit: 8 });
  return page;
};
const project = native.project;
native.project = async (...args) => {
  const page = await project(...args), pageIds = page.map(message => message.id);
  emit({ type: lastDirection === 'desc' ? 'older' : 'newer', ids: pageIds });
  if (lastDirection === 'asc' && pageIds.includes('new-1')) {
    view = { sessionId: 'synthetic', activeTurnId: 'live-turn', messages: [message(newest), live] };
    listener?.({ type: 'update', scope: Symbol() });
  }
  return page;
};
const backend = { subscribeSync(fn) { listener = fn; return { scope: Symbol(), close() {} }; }, async readSync() { return view; }, nativeSync: native };
const progress = {
  checkpoint,
  read: () => state.nativeChatSyncProgress('synthetic', generation),
  confirm: (ids, signal) => confirmChatPage(writer, records, 'synthetic', ids, signal),
  verify: (boundary, signal) => records.verifyBoundary(boundary, signal),
  async advance(expected, change) {
    const next = await state.advanceNativeChatSync('synthetic', generation, expected, change);
    emit({ type: 'checkpoint', before: next.older?.done ? null : next.older?.turnCursor, newerMessageId: next.newer?.lastMessageId,
      newerAfter: JSON.stringify(next.newer) });
    if (next.older?.done && next.newer?.lastMessageId === newest) {
      const rows = writer.store.query({ query: 'SELECT messageId FROM chat_rows WHERE sessionId=? ORDER BY orderKey,segmentIndex', bindValues: ['synthetic'] });
      emit({ type: 'complete', ids: rows.map(row => row.messageId) });
    }
    return next;
  },
};
const feed = await startChatSyncFeed(backend, writer, 'synthetic', generation, reason => emit({ type: 'invalid', reason }), progress);
emit({ type: 'ready' });
const sample = setInterval(() => {
  const rows = writer.store.query({ query: 'SELECT messageId FROM chat_rows WHERE id=?', bindValues: [JSON.stringify(['synthetic', 'live', -1])] });
  if (rows.length) { clearInterval(sample); emit({ type: 'live' }); }
}, 20);
process.on('SIGTERM', async () => { clearInterval(sample); await feed.close(); await writer.close(); await state.close(); emit({ type: 'closed' }); process.exit(0); });
setInterval(() => {}, 1000);

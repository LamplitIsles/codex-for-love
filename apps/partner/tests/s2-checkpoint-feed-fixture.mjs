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
const records = createS2Records(config, 'checkpoint-fixture');
const checkpoint = await state.nativeChatSyncProgress('synthetic', generation);
try { if (checkpoint.upstream && checkpoint.upstream !== 'empty' && !await records.verifyBoundary(checkpoint.upstream, AbortSignal.timeout(5000))) throw new Error('boundary changed'); }
catch { emit({ type: 'conflict' }); await state.close(); process.exit(0); }
const writer = await openChatSyncWriter(config, 'checkpoint-fixture', join(directory, 'writer'));
let confirmingLastPage = false;
const events = writer.store.events;
writer.store.events = options => { if (confirmingLastPage) emit({ type: 'page-iterator' }); return events(options); };
const message = id => ({ id, role: 'user', text: 'x'.repeat(540_000), createdAt: 1, operationId: id, turnId: 'turn' });
const reply = { id: 'reply', role: 'agent', text: 'First.\nSecond.\n', textState: 'complete', createdAt: 1, operationId: null, turnId: 'turn' };
const recent = message('recent'), overlap = message('overlap');
let view = { sessionId: 'synthetic', activeTurnId: 'turn', messages: [overlap, recent] }, listener;
const native = nativeFixture([[message('page-2')], [overlap, message('page-1'), reply], [recent]]);
const turnPage = native.historyTurnPage;
native.historyTurnPage = async (...args) => {
  const page = await turnPage(...args);
  if (args[1] === 'desc' && page.turn?.id === 'fixture-turn-1') emit({ type: 'older', cursor: 'page-1' });
  if (args[1] === 'desc' && page.turn?.id === 'fixture-turn-0') {
    emit({ type: 'older', cursor: 'page-2' });
    view = { ...view, messages: [overlap, recent, message('live')] };
    listener?.({ type: 'update', scope: Symbol() });
  }
  return page;
};
const backend = {
  subscribeSync(fn) { listener = fn; return { scope: Symbol(), close() {} }; },
  async readSync() { return view; }, nativeSync: native,
};
const progress = {
  checkpoint,
  read: () => state.nativeChatSyncProgress('synthetic', generation),
  async confirm(ids, signal) {
    confirmingLastPage = ids.includes('page-2');
    try { return await confirmChatPage(writer, records, 'synthetic', ids, signal); }
    finally { confirmingLastPage = false; }
  },
  verify: (boundary, signal) => records.verifyBoundary(boundary, signal),
  async advance(expected, change) {
    const next = await state.advanceNativeChatSync('synthetic', generation, expected, change);
    if (change.older) emit({ type: 'checkpoint', before: next.older.done ? null : next.older.turnCursor === 'exclusive:2' ? 'page-1' : 'page-2' });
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

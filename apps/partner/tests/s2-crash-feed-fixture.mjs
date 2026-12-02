import { openChatSyncWriter } from '../runtime/chat-sync-writer.ts';
import { startChatSyncFeed } from '../runtime/chat-sync-feed.ts';
import { EventSequenceNumber, LiveStoreEvent } from '@livestore/common/schema';
import { createHash } from 'node:crypto';
import { nativeFixture, transientProgress } from './chat-sync-progress-fixture.ts';
import { createS2Records } from '../runtime/s2-records.ts';
import { confirmChatPage } from '../runtime/chat-sync-confirm.ts';

const [base, directory] = process.argv.slice(2);
const writer = await openChatSyncWriter({ basin: 'fixture', token: 'fixture', basinBase: base, accountBase: base, lite: true }, 'crash-fixture', directory);
const confirmed = [];
void (async () => {
  try {
    for await (const event of writer.store.events({ batchSize: 10 })) confirmed.push([event.args.messageId, event.args.segmentIndex ?? null]);
  } catch { /* Shutdown terminates the subscription. */ }
})();
const emit = value => process.stdout.write(`PROBE ${JSON.stringify(value)}\n`);
const normalize = value => Array.isArray(value) ? value.map(normalize) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, item]) => [key, normalize(item)])) : value;
const wireDigest = event => createHash('sha256').update(JSON.stringify(normalize(LiveStoreEvent.Client.toGlobal(event)))).digest('hex');
// Force the real S2 appender to split the history into multiple physical batches.
const message = id => ({ id, role: 'user', text: 'x'.repeat(540_000), createdAt: 1, operationId: id, turnId: 'turn' });
const reply = { id: 'reply', role: 'agent', text: 'First.\nSecond.\n', textState: 'complete', createdAt: 1, operationId: null, turnId: 'turn' };
const recent = message('recent');
const overlap = process.env.S2_TEST_OVERLAP === '1';
const overlapping = () => overlap ? [message('overlap-A'), message('overlap-B')] : [];
let olderCalls = 0, listener;
let view = { sessionId: 'synthetic', activeTurnId: 'turn', messages: [...overlapping(), recent] };
const native = nativeFixture([[message('page-2')], [...overlapping(), message('page-1'), reply], [recent]]);
const turnPage = native.historyTurnPage;
native.historyTurnPage = async (...args) => {
  const page = await turnPage(...args);
  if (args[1] === 'desc' && (page.turn?.id === 'fixture-turn-1' || page.turn?.id === 'fixture-turn-0')) {
    olderCalls++; emit({ type: 'older', cursor: page.turn.id === 'fixture-turn-1' ? 'page-1' : 'page-2', count: olderCalls });
    if (page.turn.id === 'fixture-turn-0') {
      const target = writer.store.syncStatus().localHead;
      const since = overlap ? 'e3' : 'e1';
      void (async () => {
        try {
          const events = [];
          for await (const event of writer.store.events({ since: EventSequenceNumber.Client.fromString(since), until: EventSequenceNumber.Client.fromString(target), batchSize: 2 })) {
            if (!EventSequenceNumber.Client.isGreaterThan(event.seqNum, EventSequenceNumber.Client.fromString(since))) continue;
            events.push([EventSequenceNumber.Client.toString(event.seqNum), event.args.messageId, event.args.segmentIndex ?? null, wireDigest(event)]);
          }
          emit({ type: 'proof', since, target, events });
        } catch { /* Shutdown terminates an unfinished proof. */ }
      })();
    }
  }
  return page;
};
const backend = {
  subscribeSync(fn) { listener = fn; return { scope: Symbol(), close() {} }; },
  async readSync() { return view; }, nativeSync: native,
};
const progress = transientProgress('generation');
const records = createS2Records({ basin: 'fixture', token: 'fixture', basinBase: base, accountBase: base, lite: true }, 'crash-fixture');
progress.confirm = async (ids, signal) => {
  if (ids.includes('page-1')) {
    view = { ...view, messages: [...overlapping(), recent, message('live')] };
    listener?.({ type: 'update', scope: Symbol() });
  }
  return await confirmChatPage(writer, records, 'synthetic', ids, signal);
};
const rows = () => writer.store.query({ query: 'SELECT messageId, segmentIndex FROM chat_rows WHERE sessionId=? ORDER BY orderKey,segmentIndex', bindValues: ['synthetic'] });
let failure;
const feed = await startChatSyncFeed(backend, writer, 'synthetic', 'generation', reason => { failure = reason; emit({ type: 'invalid', reason }); }, progress);
const sample = setInterval(() => {
  if (olderCalls < 1 || rows().length < (overlap ? 7 : 5) || confirmed.length < (overlap ? 3 : 1)) return;
  clearInterval(sample);
  setTimeout(() => emit({ type: 'state', olderCalls, rows: rows().map(row => [row.messageId, row.segmentIndex]), confirmed, failure }), 250);
}, 20);
process.on('SIGTERM', async () => { await feed.close(); await writer.close(); process.exit(0); });
setInterval(() => {}, 1_000);

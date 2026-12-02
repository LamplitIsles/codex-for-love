import { isDeepStrictEqual } from 'node:util';
import { chunkEventsForS2, type ApiSchema } from '@livestore/sync-s2';
import { getBasinUrl, getPushHeaders, type S2Config } from '@livestore/sync-s2/s2-proxy-helpers';
import { createS2Records, type S2Record } from './s2-records.ts';

type Batch = ApiSchema.PushPayload['batch'];

/** One writer owns the stream. A retry can only claim an identical tail batch. */
export function createS2Appender(config: S2Config, storeId: string, request: typeof fetch = fetch) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/u.test(storeId)) throw new Error('Invalid sync store');
  const url = getBasinUrl(config, `/streams/${encodeURIComponent(storeId)}/records`);
  const headers = getPushHeaders(config);
  let chain = Promise.resolve();
  let unresolved: { fingerprint: string; batch: Batch; next: number } | undefined;
  const { tail: tailNumber, read } = createS2Records(config, storeId, request);
  const matches = (records: S2Record[], events: Batch) => records.length === events.length && records.every((record, index) => {
    try { return (!record.headers || record.headers.length === 0) && isDeepStrictEqual(JSON.parse(record.body), JSON.parse(JSON.stringify(events[index]))); }
    catch { return false; }
  });
  const hasPrefixAtTail = async (batch: Batch, count: number, tail: number) => {
    if (!count || tail < count) return false;
    let position = tail - count;
    for (const chunk of chunkEventsForS2(batch.slice(0, count))) {
      if (!matches(await read(position, chunk.events.length), chunk.events)) return false;
      position += chunk.events.length;
    }
    return true;
  };
  const append = async (batch: Batch, state: { next: number }) => {
    for (let i = 1; i < batch.length; i++) if (batch[i]!.parentSeqNum !== batch[i - 1]!.seqNum || batch[i]!.clientId !== batch[0]!.clientId) throw new Error('Non-contiguous sync batch');
    // LiveStore can queue a longer batch while an earlier, overlapping batch
    // is being appended. Locate its candidate prefix using the actual last
    // physical record, then compare every encoded event at the current tail.
    // Logical sequence numbers do not identify physical positions.
    if (state.next === 0 && batch.length) {
      const tail = await tailNumber();
      if (tail) {
        const last = await read(tail - 1, 1);
        const index = batch.findIndex(event => matches(last, [event]));
        if (index >= 0 && await hasPrefixAtTail(batch, index + 1, tail)) state.next = index + 1;
      }
    }
    for (const chunk of chunkEventsForS2(batch.slice(state.next))) {
      const events = chunk.events;
      const tail = await tailNumber();
      if (tail >= events.length && matches(await read(tail - events.length, events.length), events)) {
        state.next += events.length;
        continue;
      }
      const parent = events[0]!.parentSeqNum;
      if (tail === 0) {
        if (parent !== 0) throw new Error('S2 predecessor mismatch');
      } else {
        const [last] = await read(tail - 1, 1);
        let previous: unknown;
        try { previous = JSON.parse(last!.body); } catch { throw new Error('Invalid S2 predecessor'); }
        if (!previous || typeof previous !== 'object' || !('seqNum' in previous) || !('clientId' in previous)
          || previous.seqNum !== parent || previous.clientId !== events[0]!.clientId) throw new Error('S2 predecessor mismatch');
      }
      const result = await request(url, { method: 'POST', headers, body: JSON.stringify({ records: chunk.records, match_seq_num: tail }) });
      if (!result.ok) throw new Error('S2 conditional append failed');
      state.next += events.length;
    }
  };
  // LiveStore may pull an accepted prefix and replace its in-flight batch with
  // the remaining suffix. Only rebase after proving that exact encoded prefix
  // at the physical tail, including the possibly accepted unacknowledged chunk.
  const rebase = async (prior: NonNullable<typeof unresolved>, batch: Batch, fingerprint: string) => {
    const nextChunk = chunkEventsForS2(prior.batch.slice(prior.next))[0];
    const possible = [prior.next + (nextChunk?.events.length ?? 0), prior.next];
    for (let offset = 1; offset <= Math.min(prior.batch.length, possible[0]!); offset++) {
      const suffix = prior.batch.slice(offset);
      if (suffix.length && (batch[0]?.seqNum !== suffix[0]!.seqNum || batch[0]?.clientId !== suffix[0]!.clientId)) continue;
      if (batch.length < suffix.length || !isDeepStrictEqual(JSON.parse(JSON.stringify(batch.slice(0, suffix.length))), JSON.parse(JSON.stringify(suffix)))) continue;
      if (!suffix.length && (!batch.length || batch[0]!.parentSeqNum !== prior.batch.at(-1)!.seqNum || batch[0]!.clientId !== prior.batch[0]!.clientId)) continue;
      const tail = await tailNumber();
      for (const count of possible) {
        if (count >= offset && await hasPrefixAtTail(prior.batch, count, tail)) return { fingerprint, batch, next: count - offset };
      }
    }
    throw new Error('Previous S2 push is unresolved');
  };
  return (batch: Batch): Promise<void> => {
    const fingerprint = JSON.stringify(batch);
    const pending = chain.then(async () => {
      if (unresolved !== undefined && unresolved.fingerprint !== fingerprint) unresolved = await rebase(unresolved, batch, fingerprint);
      unresolved ??= { fingerprint, batch, next: 0 };
      await append(batch, unresolved);
      unresolved = undefined;
    });
    chain = pending.catch(() => {});
    return pending;
  };
}

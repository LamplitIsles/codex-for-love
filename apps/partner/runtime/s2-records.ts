import { createHash } from 'node:crypto';
import { Schema } from 'effect';
import { ApiSchema } from '@livestore/sync-s2';
import { getBasinUrl, getPushHeaders, type S2Config } from '@livestore/sync-s2/s2-proxy-helpers';

export type S2Record = { seq_num: number; body: string; headers?: unknown[] };
export type S2Boundary = { position: number; digest: string };

/** Read physical S2 positions; logical LiveStore event sequences are independent. */
export function createS2Records(config: S2Config, storeId: string, request: typeof fetch = fetch) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/u.test(storeId)) throw new Error('Invalid sync store');
  const url = getBasinUrl(config, `/streams/${encodeURIComponent(storeId)}/records`);
  const headers = getPushHeaders(config);
  const json = async (path: string, signal?: AbortSignal) => {
    const response = await request(path, { headers: { ...headers, accept: 'application/json' }, signal });
    if (!response.ok) throw new Error('S2 read failed');
    return await response.json() as unknown;
  };
  const tail = async (signal?: AbortSignal) => {
    const value = await json(`${url}/tail`, signal) as { tail?: { seq_num?: unknown } };
    const number = value?.tail?.seq_num;
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 0) throw new Error('Invalid S2 tail');
    return number;
  };
  const read = async (start: number, count: number, signal?: AbortSignal): Promise<S2Record[]> => {
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(count) || count < 0) throw new Error('Invalid S2 range');
    if (!count) return [];
    const params = new URLSearchParams({ seq_num: String(start), count: String(count), wait: '0' });
    const value = await json(`${url}?${params}`, signal) as { records?: unknown };
    if (!Array.isArray(value?.records) || value.records.length !== count) throw new Error('Incomplete S2 read');
    return value.records.map((record: unknown, index: number) => {
      const row = record as S2Record;
      if (!row || row.seq_num !== start + index || typeof row.body !== 'string' || (row.headers !== undefined && !Array.isArray(row.headers))) throw new Error('Invalid S2 record');
      return row;
    });
  };
  const digest = (record: S2Record) => createHash('sha256').update(record.body).digest('hex');
  const emptyHeaders = (record: S2Record) => record.headers === undefined || record.headers.length === 0;
  return {
    tail, read,
    /** The caller must compare the returned event with confirmed logical events and establish page coverage. */
    async tailBoundary(signal?: AbortSignal) {
      const next = await tail(signal);
      if (next === 0) return undefined;
      const [record] = await read(next - 1, 1, signal);
      if (!record || !emptyHeaders(record)) throw new Error('Invalid S2 boundary');
      const event = Schema.decodeUnknownSync(ApiSchema.PushPayload)({ storeId, batch: [JSON.parse(record.body)] }).batch[0]!;
      return { boundary: { position: record.seq_num, digest: digest(record) }, event };
    },
    /** Check this exact record in the current stream; it does not prove older prefixes are unchanged. */
    async verifyBoundary(boundary: S2Boundary, signal?: AbortSignal): Promise<boolean> {
      if (!Number.isSafeInteger(boundary.position) || boundary.position < 0 || !/^[a-f0-9]{64}$/u.test(boundary.digest)) throw new Error('Invalid S2 boundary');
      if (await tail(signal) <= boundary.position) return false;
      const [record] = await read(boundary.position, 1, signal);
      return !!record && emptyHeaders(record) && digest(record) === boundary.digest;
    },
  };
}

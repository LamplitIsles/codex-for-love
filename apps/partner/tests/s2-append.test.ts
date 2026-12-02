import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Schema } from 'effect';
import { ApiSchema, chunkEventsForS2 } from '@livestore/sync-s2';
import { createChatSyncPush } from '../runtime/chat-sync-writer.ts';
import { createS2Appender } from '../runtime/s2-append.ts';

test('overlapping provider batches claim only an identical physical tail prefix', async () => {
  const records: Array<{ seq_num: number; body: string }> = [];
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/tail')) return Response.json({ tail: { seq_num: records.length } });
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { match_seq_num: number; records: Array<{ body: string }> };
      assert.equal(body.match_seq_num, records.length);
      for (const item of body.records) records.push({ seq_num: records.length, body: item.body });
      return Response.json({});
    }
    const start = Number(url.searchParams.get('seq_num')), count = Number(url.searchParams.get('count'));
    return Response.json({ records: records.slice(start, start + count) });
  };
  const make = (n: number) => ({ name: 'v1.ChatSource', args: { sessionId: 's', messageId: `m${n}`, operationId: `m${n}`,
    turnId: null, orderKey: `a${n}`, createdAt: n, role: 'user', text: 'fixture', render: {} },
    seqNum: n + 90, parentSeqNum: n + 89, clientId: 'writer', sessionId: 'writer-session' });
  const batch = Schema.decodeUnknownSync(ApiSchema.PushPayload)({ storeId: 'fixture', batch: [make(1), make(2), make(3), make(4)] }).batch;
  records.push({ seq_num: 0, body: JSON.stringify(make(0)) });
  const config = { basin: 'fixture', token: 'fixture', basinBase: 'http://localhost/v1', lite: true };
  const push = createS2Appender(config, 'fixture', request);
  await Promise.all([push(batch.slice(0, 2)), push(batch)]);
  assert.deepEqual(records.map(record => JSON.parse(record.body)), [make(0), ...batch]);

  const corrupted = batch.slice(1).map(value => structuredClone(value));
  (corrupted[0]!.args as { text: string }).text = 'changed';
  await assert.rejects(push(corrupted), /predecessor mismatch/u);
  assert.deepEqual(records.map(record => JSON.parse(record.body)), [make(0), ...batch]);
});

test('a concurrent full retry of a confirmed multi-chunk batch does not duplicate or conflict', async () => {
  const records: Array<{ seq_num: number; body: string }> = [];
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/tail')) return Response.json({ tail: { seq_num: records.length } });
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { match_seq_num: number; records: Array<{ body: string }> };
      assert.equal(body.match_seq_num, records.length);
      for (const item of body.records) records.push({ seq_num: records.length, body: item.body });
      return Response.json({});
    }
    const start = Number(url.searchParams.get('seq_num')), count = Number(url.searchParams.get('count'));
    return Response.json({ records: records.slice(start, start + count) });
  };
  const make = (n: number) => ({ name: 'v1.ChatSource', args: { sessionId: 's', messageId: `m${n}`, operationId: `m${n}`, turnId: null,
    orderKey: `a${n}`, createdAt: n, role: 'user', text: `${n}`.repeat(600_000), render: {} },
    seqNum: n, parentSeqNum: n - 1, clientId: 'writer', sessionId: 'writer-session' });
  const batch = Schema.decodeUnknownSync(ApiSchema.PushPayload)({ storeId: 'fixture', batch: [make(1), make(2)] }).batch;
  assert.equal(chunkEventsForS2(batch).length, 2);
  const push = createS2Appender({ basin: 'fixture', token: 'fixture', basinBase: 'http://localhost/v1', lite: true }, 'fixture', request);
  await Promise.all([push(batch), push(batch)]);
  assert.deepEqual(records.map(record => JSON.parse(record.body)), batch);
  const changed = structuredClone(batch);
  (changed[0]!.args as { text: string }).text = 'different';
  await assert.rejects(push(changed), /predecessor mismatch/);
});

test('an accepted batch with a lost acknowledgement is recognized after restart and conflicts stop', async () => {
  const records: Array<{ seq_num: number; body: string }> = [];
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/tail')) return Response.json({ tail: { seq_num: records.length } });
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { match_seq_num: number; records: Array<{ body: string }> };
      if (body.match_seq_num !== records.length) return new Response('', { status: 412 });
      for (const item of body.records) records.push({ seq_num: records.length, body: item.body });
      throw new Error('connection closed after append');
    }
    const start = Number(url.searchParams.get('seq_num')), count = Number(url.searchParams.get('count'));
    return Response.json({ records: records.slice(start, start + count) });
  };
  const payload = Schema.decodeUnknownSync(ApiSchema.PushPayload)({ storeId: 'fixture', batch: [{
    name: 'v1.ChatSource', args: { sessionId: 's', messageId: 'op', operationId: 'op', turnId: null, orderKey: 'a0', createdAt: 1,
      role: 'user', text: 'remember', render: { source: { kind: 'reminder', reminderId: 'r', occurrenceId: 'o' } } },
    seqNum: 1, parentSeqNum: 0, clientId: 'writer', sessionId: 'writer-session',
  }] });
  const config = { basin: 'fixture', token: 'fixture', basinBase: 'http://localhost/v1', lite: true };
  await assert.rejects(createS2Appender(config, 'fixture', request)(payload.batch), /connection closed/u);
  assert.equal(records.length, 1);
  const restarted = createS2Appender(config, 'fixture', request);
  await restarted(payload.batch); assert.equal(records.length, 1);
  const conflict = structuredClone(payload.batch);
  (conflict[0]!.args as { text: string }).text = 'different';
  await assert.rejects(restarted(conflict), /predecessor mismatch/u);
  assert.equal(records.length, 1);
});


for (const mode of ['before-accept', 'lost-ack'] as const) test(`provider retries its entire batch after second chunk ${mode}`, async () => {
  const records: Array<{ seq_num: number; body: string }> = [];
  let posts = 0;
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/tail')) return Response.json({ tail: { seq_num: records.length } });
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { match_seq_num: number; records: Array<{ body: string }> };
      if (body.match_seq_num !== records.length) return new Response('', { status: 412 });
      posts++;
      if (posts === 2 && mode === 'before-accept') throw new Error('before accept');
      for (const item of body.records) records.push({ seq_num: records.length, body: item.body });
      if (posts === 2 && mode === 'lost-ack') throw new Error('lost ack');
      return Response.json({});
    }
    const start = Number(url.searchParams.get('seq_num')), count = Number(url.searchParams.get('count'));
    return Response.json({ records: records.slice(start, start + count) });
  };
  const make = (n: number) => ({ name: 'v1.ChatSource', args: { sessionId: 's', messageId: `m${n}`, operationId: `m${n}`, turnId: null,
    orderKey: `a${n}`, createdAt: n, role: 'user', text: `${n}`.repeat(600_000), render: {} },
    seqNum: n, parentSeqNum: n - 1, clientId: 'writer', sessionId: 'writer-session' });
  const batch = Schema.decodeUnknownSync(ApiSchema.PushPayload)({ storeId: 'fixture', batch: [make(1), make(2), make(3)] }).batch;
  assert.equal(chunkEventsForS2(batch).length, 3);
  const push = createChatSyncPush({ basin: 'fixture', token: 'fixture', basinBase: 'http://localhost/v1', lite: true }, 'fixture', request);
  await assert.rejects(push.push(batch), /before accept|lost ack/u);
  assert.equal(push.ready, false);
  await push.push(batch);
  assert.equal(push.ready, true);
  const next = Schema.decodeUnknownSync(ApiSchema.PushPayload)({ storeId: 'fixture', batch: [make(4)] }).batch;
  await push.push(next);
  assert.deepEqual(records.map(record => JSON.parse(record.body)), [...batch, ...next]);
});

test('a shortened provider retry requires the accepted prefix contents', async () => {
  const records: Array<{ seq_num: number; body: string }> = [];
  let posts = 0;
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/tail')) return Response.json({ tail: { seq_num: records.length } });
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { match_seq_num: number; records: Array<{ body: string }> };
      assert.equal(body.match_seq_num, records.length); posts++;
      for (const item of body.records) records.push({ seq_num: records.length, body: item.body });
      if (posts === 2) throw new Error('lost ack');
      return Response.json({});
    }
    const start = Number(url.searchParams.get('seq_num')), count = Number(url.searchParams.get('count'));
    return Response.json({ records: records.slice(start, start + count) });
  };
  const make = (n: number) => ({ name: 'v1.ChatSource', args: { sessionId: 's', messageId: `m${n}`, operationId: `m${n}`, turnId: null,
    orderKey: `a${n}`, createdAt: n, role: 'user', text: `${n}`.repeat(600_000), render: {} },
    seqNum: n, parentSeqNum: n - 1, clientId: 'writer', sessionId: 'writer-session' });
  const batch = Schema.decodeUnknownSync(ApiSchema.PushPayload)({ storeId: 'fixture', batch: [make(1), make(2), make(3)] }).batch;
  const push = createChatSyncPush({ basin: 'fixture', token: 'fixture', basinBase: 'http://localhost/v1', lite: true }, 'fixture', request);
  await assert.rejects(push.push(batch), /lost ack/u);
  const accepted = records[0]!.body;
  records[0]!.body = JSON.stringify({ ...JSON.parse(accepted), args: { changed: true } });
  await assert.rejects(push.push(batch.slice(1)), /Previous S2 push is unresolved/u);
  assert.equal(push.ready, false); assert.equal(records.length, 2);
  records[0]!.body = accepted;
  await push.push(batch.slice(1));
  assert.deepEqual(records.map(record => JSON.parse(record.body)), batch);
});

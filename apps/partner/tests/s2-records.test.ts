import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createS2Records } from '../runtime/s2-records.ts';

test('a physical S2 boundary survives appends and rejects truncation or replacement', async () => {
  const event = { name: 'v1.ChatSource', args: { sessionId: 'fixture', messageId: 'message', orderKey: 'a', createdAt: 1,
    turnId: null, operationId: 'message', role: 'user', text: 'synthetic', render: {} }, seqNum: 5, parentSeqNum: 4,
  clientId: 'cfl-chat-writer', sessionId: 'cfl-chat-writer' };
  let records = [{ seq_num: 41, body: JSON.stringify(event), headers: [] as unknown[] }], next = 42;
  const request: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/tail')) return Response.json({ tail: { seq_num: next } });
    const position = Number(url.searchParams.get('seq_num')), count = Number(url.searchParams.get('count'));
    return Response.json({ records: records.filter(record => record.seq_num >= position).slice(0, count) });
  };
  const reader = createS2Records({ basin: 'fixture', token: 'fixture', basinBase: 'http://localhost/v1', lite: true }, 'fixture', request);
  const captured = await reader.tailBoundary();
  assert.ok(captured);
  assert.equal(captured.boundary.position, 41);
  assert.equal(captured.event.seqNum, 5, 'the physical position is read from S2 and is not derived from the logical sequence');
  assert.equal(captured.boundary.digest, createHash('sha256').update(records[0]!.body).digest('hex'));
  assert.deepEqual(captured.event, event);
  assert.equal(await reader.verifyBoundary(captured.boundary), true);
  records.push({ seq_num: 42, body: JSON.stringify({ ...event, seqNum: 6 }), headers: [] }); next = 43;
  assert.equal(await reader.verifyBoundary(captured.boundary), true);
  records = records.filter(record => record.seq_num < 41); next = 41;
  assert.equal(await reader.verifyBoundary(captured.boundary), false);
  records = [{ seq_num: 41, body: JSON.stringify({ ...event, args: { ...event.args, text: 'changed' } }), headers: [] }]; next = 42;
  assert.equal(await reader.verifyBoundary(captured.boundary), false);
  records = [{ seq_num: 41, body: JSON.stringify(event), headers: ['unexpected'] }];
  assert.equal(await reader.verifyBoundary(captured.boundary), false);
  await assert.rejects(reader.tailBoundary(), /Invalid S2 boundary/);
});

test('boundary reads reject invalid scope and malformed records', async () => {
  const config = { basin: 'fixture', token: 'fixture', basinBase: 'http://localhost/v1', lite: true };
  assert.throws(() => createS2Records(config, '../other'), /Invalid sync store/);
  const request: typeof fetch = async input => new URL(String(input)).pathname.endsWith('/tail')
    ? Response.json({ tail: { seq_num: 1 } }) : Response.json({ records: [{ seq_num: 1, body: '{}' }] });
  const reader = createS2Records(config, 'fixture', request);
  await assert.rejects(reader.tailBoundary(), /Invalid S2 record/);
  await assert.rejects(reader.verifyBoundary({ position: -1, digest: 'a'.repeat(64) }), /Invalid S2 boundary/);
});

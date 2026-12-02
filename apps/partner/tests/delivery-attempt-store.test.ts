import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Store } from '../runtime/store.ts';

async function temporaryStore(context: TestContext): Promise<Store> {
  const directory = await mkdtemp(join(tmpdir(), 'cfl-delivery-attempt-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return new Store(join(directory, 'session.sqlite'));
}

test('attachment outcomes preserve pending input, nullable errors, revisions and rejection gating', async t => {
  const store = await temporaryStore(t);
  try {
    await store.admit('message', 'retained input');
    const initial = await store.messagePosition(['message']);
    await store.markAttachmentError('message');
    const first = await store.messagePosition(['message']);
    assert.ok(first.revision > initial.revision);
    assert.deepEqual({ ...await store.outcome('message') }, { status: 'attachment-error', error: null });
    assert.equal((await store.inputPayload('message'))?.input, 'retained input');
    await store.markAttachmentError('message');
    assert.equal((await store.messagePosition(['message'])).revision, first.revision);
    await store.markAttachmentError('message', 'unavailable');
    assert.ok((await store.messagePosition(['message'])).revision > first.revision);
    await store.markObserved('message');
    assert.equal(await store.confirmUnsubmittedInput('message'), false);
    assert.deepEqual({ ...await store.outcome('message') }, { status: 'attachment-error', error: 'unavailable' });
    await store.admit('without-outcome', 'input');
    await store.markObserved('without-outcome');
    assert.equal(await store.confirmUnsubmittedInput('without-outcome'), true);
  } finally { await store.close(); }
});

test('delivery attempts persist their identity without storing a recoverable draft', async t => {
  const store = await temporaryStore(t);
  const input = { operationId: 'message', text: 'private draft' };
  try {
    await store.admit(input.operationId, input.text, [], { sessionId: 'session', input }, undefined, undefined, undefined, true);
    assert.deepEqual(await store.deliveryAttempt('message', 'session'), { attempt: 1, state: 'unknown' });
    assert.deepEqual(await store.pendingMessages(), []);
    await assert.rejects(store.deliveryAttempt('message', 'other-session'), { code: 'MESSAGE_IDENTITY_CONFLICT' });
    assert.equal(await store.transitionDeliveryAttempt('message', 'session', 1, 'retry'), undefined);
    assert.deepEqual(await store.transitionDeliveryAttempt('message', 'session', 1, 'failed'), { attempt: 1, state: 'failed' });
    await assert.rejects(store.transitionDeliveryAttempt('message', 'session', 1, 'retry', () => { throw new Error('revoked'); }), /revoked/);
    assert.deepEqual(await store.deliveryAttempt('message', 'session'), { attempt: 1, state: 'failed' });
    assert.deepEqual(await store.transitionDeliveryAttempt('message', 'session', 1, 'retry'), { attempt: 2, state: 'unknown' });
    assert.equal(await store.transitionDeliveryAttempt('message', 'session', 1, 'failed'), undefined);
    assert.deepEqual(await store.transitionDeliveryAttempt('message', 'session', 2, 'accepted'), { attempt: 2, state: 'accepted' });
    assert.equal(await store.transitionDeliveryAttempt('message', 'session', 2, 'failed'), undefined);
    assert.equal(await store.transitionDeliveryAttempt('message', 'session', 2, 'retry'), undefined);
  } finally {
    await store.close();
  }
});

test('existing shared identities are not silently assigned delivery attempts', async t => {
  const store = await temporaryStore(t);
  const input = { operationId: 'old', text: 'existing' };
  try {
    await store.admit(input.operationId, input.text, [], { sessionId: 'session', input });
    await store.admit(input.operationId, input.text, [], { sessionId: 'session', input }, undefined, undefined, undefined, true);
    assert.equal(await store.deliveryAttempt('old', 'session'), undefined);
  } finally {
    await store.close();
  }
});

test('an alarm rejection authorizes one retry for the same occurrence and session after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cfl-alarm-delivery-'));
  const path = join(directory, 'session.sqlite');
  const id = 'alarm:reminder:1000', session = 'current-session';
  const guard = () => {};
  const revoked = () => { throw new Error('session changed'); };
  let store = new Store(path);
  try {
    assert.equal(await store.recordAlarmRejection(id, session, guard), false);
    await store.admit(id, 'original reminder');
    assert.equal(await store.claimRejectedAlarm(id, session, guard), false);
    await assert.rejects(store.recordAlarmRejection(id, session, revoked), /session changed/);
    assert.equal(await store.claimRejectedAlarm(id, session, guard), false);
    assert.equal(await store.recordAlarmRejection(id, session, guard), true);
    assert.equal(await store.recordAlarmRejection(id, 'other-session', guard), false);

    await store.close();
    store = new Store(path);
    assert.equal(await store.claimRejectedAlarm(id, 'other-session', guard), false);
    assert.equal(await store.claimRejectedAlarm('alarm:reminder:2000', session, guard), false);
    await assert.rejects(store.claimRejectedAlarm(id, session, revoked), /session changed/);
    assert.deepEqual(await Promise.all([
      store.claimRejectedAlarm(id, session, guard),
      store.claimRejectedAlarm(id, session, guard),
    ]), [true, false]);

    await store.close();
    store = new Store(path);
    assert.equal((await store.inputPayload(id))?.input, 'original reminder');
    assert.equal(await store.claimRejectedAlarm(id, session, guard), false);
    assert.equal(await store.recordAlarmRejection(id, session, guard), true);
    await store.markObserved(id, { turn_id: 'turn', item_id: 'item', segment_index: 0, text_offset: 0, text_length: 17 }, session);
    assert.equal(await store.claimRejectedAlarm(id, session, guard), false);
    assert.equal(await store.recordAlarmRejection(id, session, guard), false);
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('identity can be reserved before preparation without authorizing a replay', async t => {
  const store = await temporaryStore(t);
  const input = { operationId: 'new', text: 'local preparation may fail' };
  try {
    await assert.rejects(store.reserveNativeDelivery(input, 'session', 'owner', undefined, () => { throw new Error('revoked'); }), /revoked/);
    assert.equal(await store.deliveryAttempt('new', 'session'), undefined);
    assert.deepEqual(await store.reserveNativeDelivery(input, 'session', 'owner'), { created: true, delivery: { attempt: 1, state: 'unknown' } });
    assert.deepEqual(await store.reserveNativeDelivery(input, 'session', 'owner'), { created: false, delivery: { attempt: 1, state: 'unknown' } });
    await assert.rejects(store.reserveNativeDelivery({ ...input, text: 'changed' }, 'session', 'owner'), { code: 'MESSAGE_IDENTITY_CONFLICT' });
    await assert.rejects(store.reserveNativeDelivery(input, 'other-session', 'owner'), { code: 'MESSAGE_IDENTITY_CONFLICT' });
    assert.deepEqual(await store.transitionDeliveryAttempt('new', 'session', 1, 'failed'), { attempt: 1, state: 'failed' });
    assert.deepEqual(await store.transitionDeliveryAttempt('new', 'session', 1, 'retry'), { attempt: 2, state: 'unknown' });
    await store.admit(input.operationId, input.text, [], { sessionId: 'session', input }, undefined, undefined, undefined, true);
    assert.deepEqual(await store.deliveryAttempt('new', 'session'), { attempt: 2, state: 'unknown' });
    assert.deepEqual(await store.pendingMessages(), []);
  } finally { await store.close(); }
});

test('early reservation requires matching staged ownership and fences later attachment staging', async t => {
  const store = await temporaryStore(t);
  const ref = { attachmentId: 'file', name: 'fixture.txt', mediaType: 'text/plain', size: 4, availability: 'available' as const };
  const file = { id: 'file', operation_id: 'with-file', owner_id: 'owner', session_id: 'session', position: 0, name: 'fixture.txt', media_type: 'text/plain', size: 4, path: '/fixture.txt' };
  const input = { operationId: 'with-file', text: 'text', files: [ref] };
  try {
    await store.stageFiles('with-file', 'owner', 'session', 'fingerprint', { files: [file], refs: [ref] });
    await assert.rejects(store.reserveNativeDelivery(input, 'session', 'other-owner'), { code: 'MESSAGE_IDENTITY_CONFLICT' });
    assert.equal(await store.deliveryAttempt('with-file', 'session'), undefined);
    assert.equal((await store.reserveNativeDelivery(input, 'session', 'owner'))?.created, true);
    const plain = { operationId: 'text-only', text: 'text' };
    await store.reserveNativeDelivery(plain, 'session', 'owner');
    await assert.rejects(store.stageFiles('text-only', 'owner', 'session', 'fingerprint', { files: [], refs: [] }), { code: 'MESSAGE_IDENTITY_CONFLICT' });
    await assert.rejects(store.stageImages('text-only', 'session', 'fingerprint', { images: [], refs: [], variants: [] }), { code: 'MESSAGE_IDENTITY_CONFLICT' });
  } finally { await store.close(); }
});

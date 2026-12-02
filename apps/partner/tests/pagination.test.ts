import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../runtime/store.ts';
import { fixture, eventually } from './fixture.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';
import { visibleHistoryPage } from '../runtime/partner.ts';

test('history windows count visible user and Partner contributions like DSH', () => {
  const messages = Array.from({ length: 30 }, (_, index) => ({ id: `message-${index + 1}`, sequence: index + 1, revision: index + 1, created: index + 1 }));
  const results = messages.map((message) => ({ turnId: `turn-${message.id}`, sourceIds: [message.id], sequence: message.sequence, revision: message.revision, answers: Array.from({ length: message.sequence % 6 === 0 ? 4 : 1 }, () => 'reply'), error: null, status: 'completed', generatedIds: [], voiceDispatches: [] }));
  const page = visibleHistoryPage(messages, results);
  const visible = page.messages.reduce((count, message) => count + 1 + results.find((result) => result.sourceIds.at(-1) === message.id)!.answers.length, 0);
  assert.equal(visible, 50);
  assert.equal(page.messages[0]?.id, 'message-12');
  assert.equal(page.messages.at(-1)?.id, 'message-30');
  assert.equal(page.hasMore, true);
  assert.equal(page.before, page.messages[0]?.sequence);
});

test('native history windows close overlapping multi-steer spans before advancing the cursor', () => {
  const messages = Array.from({ length: 100 }, (_, index) => ({ id: `input-${index + 1}`, sequence: index + 1, revision: index + 1, created: index + 1 }));
  const results = [[10, 25, 40], [35, 50, 65], [20, 60]].map((sources, index) => ({
    turnId: `turn-${index}`, sourceIds: sources.map(sequence => `input-${sequence}`), sequence: sources.at(-1)!, revision: 1,
    answers: ['reply'], error: null, status: 'completed', generatedIds: [], voiceDispatches: [],
  }));
  const page = visibleHistoryPage(messages, results);
  assert.equal(page.before, 10, 'overlap closure reaches the earliest selected-turn source');
  assert.deepEqual(page.messages, messages.slice(9));
  const older = visibleHistoryPage(messages, results, page.before!);
  assert.deepEqual(older.messages, messages.slice(0, 9));
  for (const result of results) {
    for (const window of [page, older]) {
      const count = result.sourceIds.filter(id => window.messages.some(message => message.id === id)).length;
      assert.ok(count === 0 || count === result.sourceIds.length, 'a turn belongs to exactly one native window');
    }
  }
});

test('retained native window hydrates later steers but excludes unrelated newer admissions', () => {
  const messages = Array.from({ length: 100 }, (_, index) => ({ id: `input-${index + 1}`, sequence: index + 1, revision: index + 1, created: index + 1 }));
  const results = [{ turnId: 'grown-turn', sourceIds: ['input-1', 'input-90'], sequence: 90, revision: 1, answers: ['reply'], error: null, status: 'completed', generatedIds: [], voiceDispatches: [] }];
  const page = visibleHistoryPage(messages, results, 20);
  assert.deepEqual(page.messages, [...messages.slice(0, 19), messages[89]]);
  assert.equal(page.before, 1);
  assert.equal(page.hasMore, false);
});

test('history pages and bounded change batches retain stable ordering and restart cursors', async () => {
  const f = await fixture();
  const paths = partnerPaths(join(f.directory, 'workspace'));
  await mkdir(paths.managedRoot, { recursive: true });
  let store = new Store(paths.database);
  const ids = Array.from({ length: 65 }, () => randomUUID());
  try {
    for (const [index, id] of ids.entries()) {
      await store.admit(id, `message ${index}`);
      await store.markObserved(id);
      await store.markObserved(id);
    }
    const recent = await store.messagePage();
    assert.deepEqual(recent.messages.map((message) => message.id), ids.slice(35));
    assert.equal(recent.hasMore, true);
    const previous = await store.messagePage({ before: recent.before! });
    assert.deepEqual(previous.messages.map((message) => message.id), ids.slice(5, 35));
    const first = await store.messagePage({ before: previous.before! });
    assert.deepEqual(first.messages.map((message) => message.id), ids.slice(0, 5));
    assert.equal((await store.messagePage({ after: recent.cursor })).messages.length, 0);
    // The updated message is in the older page, so model a late older-page
    // response arriving after a newer revision was requested.
    const oldRevision = previous.messages.find((message) => message.id === ids[5])!.revision;
    await store.touchMessage(ids[5]);
    const changed = await store.messagePage({ after: recent.cursor });
    assert.equal(changed.messages.length, 1);
    assert(changed.messages[0]!.revision > oldRevision);
    await store.close(); store = new Store(paths.database);
    assert.equal((await store.messagePage({ after: changed.cursor })).messages.length, 0);
    for (const id of ids) await store.touchMessage(id);
    let cursor = changed.cursor; const seen = new Set<string>(); let batches = 0;
    for (;;) {
      const batch = await store.messagePage({ after: cursor }); batches++;
      assert(batch.messages.length <= 30); assert(batch.cursor > cursor);
      batch.messages.forEach((message) => { assert(!seen.has(message.id)); seen.add(message.id); });
      cursor = batch.cursor;
      if (!batch.hasChangesMore) break;
    }
    assert.equal(batches, 3); assert.equal(seen.size, 65);
    await assert.rejects(store.messagePage({ after: cursor + 1 }), /ahead/);
  } finally { await store.close(); await f.close(); }
});

test('incremental refresh reads only changed source metadata', async () => {
  const f = await fixture();
  let partner: Awaited<ReturnType<typeof f.createPartner>> | undefined;
  const original = Store.prototype.allMessages;
  try {
    partner = await f.createPartner();
    const before = await partner.snapshot();
    const id = randomUUID(); await partner.submit(id, 'synthetic');
    await eventually(async () => (await partner!.snapshot()).results.some(result => result.sourceIds.includes(id) && result.answers.length > 0));
    Store.prototype.allMessages = async () => { throw new Error('unexpected full metadata read'); };
    const changed = await partner.snapshot({ after: before.cursor });
    assert.ok(changed.messages.some(message => message.id === id));
    assert.ok(changed.results.some(result => result.sourceIds.includes(id) && result.answers.length > 0));
    const unchanged = await partner.snapshot({ after: changed.cursor });
    assert.deepEqual(unchanged.messages, []);
  } finally { Store.prototype.allMessages = original; await partner?.close(); await f.close(); }
});

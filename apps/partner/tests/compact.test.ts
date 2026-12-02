import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fixture, eventually } from './fixture.ts';
import { createWebServer } from './web-server.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';

for (const legacy of [false, true]) test(`${legacy ? 'existing' : 'new'} database keeps its compaction table state across native compaction and restart`, async () => {
  const f = await fixture();
  const paths = partnerPaths(f.workspace);
  await fsPromises.mkdir(paths.managedRoot, { recursive: true });
  if (legacy) {
    const db = new DatabaseSync(paths.database);
    try {
      db.exec("CREATE TABLE compact_boundaries (id TEXT PRIMARY KEY, anchor_id TEXT, position TEXT NOT NULL, time INTEGER NOT NULL)");
      db.prepare('INSERT INTO compact_boundaries VALUES (?, ?, ?, ?)').run('legacy-boundary', 'legacy-source', 'after', 1234);
    } finally { db.close(); }
  }
  let partner = await f.createPartner();
  try {
    const sessionId = partner.historySession();
    await partner.compact();
    await eventually(async () => (await partner.snapshot()).lifecycle.latest?.status === 'complete');
    assert.equal((await f.requests()).filter(request => request.method === 'thread/compact/start').length, 1);
    await partner.close(); partner = await f.createPartner();
    assert.equal(partner.historySession(), sessionId);
    await partner.close();
    const db = new DatabaseSync(paths.database, { readOnly: true });
    try {
      const exists = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'compact_boundaries'").get();
      assert.equal(exists, legacy);
      if (legacy) {
        const rows = db.prepare('SELECT id, anchor_id, position, time FROM compact_boundaries').all();
        assert.deepEqual(rows.map(row => [row.id, row.anchor_id, row.position, row.time]), [['legacy-boundary', 'legacy-source', 'after', 1234]]);
      }
    } finally { db.close(); }
  } finally { await partner.close(); await f.close(); }
});

test('accepted compaction never reports failure while native completion is still pending', async (t) => {
  const f = await fixture();
  f.appServer.env.FAKE_COMPACT_DELAY_MS = '500';
  // The accelerated application deadline must not shorten SDK RPC admission.
  f.appServer.requestTimeoutMs = 61_000;
  const partner = await f.createPartner();
  const app = createWebServer(partner, f.directory);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const originalTimeout = globalThis.setTimeout;
  // Advance the application deadline without waiting a minute or changing native execution.
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => originalTimeout(callback, delay === 60_000 ? 100 : delay, ...args));
  try {
    const response = await fetch(`${base}/api/compact`, { method: 'POST' });
    const atResponse = (await partner.snapshot()).lifecycle.latest?.status;
    const repeated = await fetch(`${base}/api/compact`, { method: 'POST' });
    await eventually(async () => (await partner.snapshot()).lifecycle.latest?.status === 'complete');
    assert.equal(response.ok, true, `HTTP ${response.status}, lifecycle ${atResponse}, then complete`);
    assert.equal(response.status, 202);
    assert.equal(atResponse, 'running');
    assert.equal(repeated.ok, false, 'a second compact is rejected while native execution is active');
  } finally {
    t.mock.restoreAll();
    await app.close();
    await f.close();
  }
});

for (const status of ['failed', 'interrupted']) {
  test(`native ${status} compaction remains failed without a successful boundary`, async () => {
    const f = await fixture();
    f.appServer.env.FAKE_COMPACT_DELAY_MS = '100';
    f.appServer.env.FAKE_COMPACT_STATUS = status;
    try {
      const partner = await f.createPartner();
      await partner.compact();
      await eventually(async () => (await partner.snapshot()).lifecycle.latest?.status === 'failed');
    } finally { await f.close(); }
  });
}

for (const beforeStarted of [false, true]) for (const stop of [false, true]) {
  test(`messages rejected ${beforeStarted ? 'before compact started notification' : 'during compact'} are not automatically replayed ${stop ? 'after stop' : 'after completion'}`, async () => {
    const f = await fixture();
    f.appServer.env.FAKE_REJECT_STEER = 'true';
    f.appServer.env.FAKE_REJECT_STEER_KIND = 'compact';
    const ids = [randomUUID(), randomUUID()];
    const photo = { type: 'image' as const, mediaType: 'image/png' as const, name: 'queued.png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=' };
    try {
      await f.holdCompaction(true, beforeStarted);
      const partner = await f.createPartner();
      await partner.compact();
      if (beforeStarted) assert.deepEqual((await partner.snapshot()).cancellable, []);
      else await eventually(async () => (await partner.snapshot()).cancellable.length === 1);
      await partner.submit(ids[0]!, 'first queued text').catch(error => assert.match(String(error), /steer|compact/i));
      await partner.submit(ids[1]!, '', [photo]).catch(error => assert.match(String(error), /steer|compact/i));
      assert.equal((await partner.snapshot()).messages.some(message => ids.some(id => id === message.id)), false);
      if (beforeStarted) {
        assert.equal((await f.requests()).some(request => request.method === 'turn/start' || request.method === 'turn/steer'), false);
        await f.holdCompaction(true);
        await eventually(async () => (await partner.snapshot()).cancellable.length === 1);
      }
      if (stop) {
        await partner.cancel((await partner.snapshot()).cancellable[0]!);
        const view = await partner.snapshot();
        assert.equal(view.lifecycle.latest?.status, 'failed');
        assert.equal('draft' in view, false);
        assert.equal((await f.requests()).filter(request => request.method === 'turn/start').length, 0);
      } else {
        await f.holdCompaction(false);
        await eventually(async () => (await partner.snapshot()).lifecycle.latest?.status === 'complete');
        const view = await partner.snapshot();
        assert.equal('draft' in view, false);
        const starts = (await f.requests()).filter(request => request.method === 'turn/start');
        assert.equal(starts.length, 0);
      }
    } finally { await f.close(); }
  });
}

test('compaction control remains continuous while its replacement write is held', async t => {
  const f = await fixture(), originalWrite = fsPromises.writeFile;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let update: Promise<void> | undefined;
  let restore = () => {};
  try {
    await f.holdCompaction(true, true);
    const partner = await f.createPartner(); await partner.compact();
    const controlPath = join(f.directory, 'control.json');
    const mock = t.mock.method(fsPromises, 'writeFile', async (...args: Parameters<typeof fsPromises.writeFile>) => {
      if (String(args[0]).startsWith(controlPath)) {
        await originalWrite(args[0], '', args[2]);
        entered.resolve(); await release.promise;
      }
      return originalWrite(...args);
    });
    restore = () => { mock.mock.restore(); syncBuiltinESMExports(); };
    syncBuiltinESMExports();
    update = f.holdCompaction(true);
    await entered.promise;
    assert.deepEqual(JSON.parse(await fsPromises.readFile(controlPath, 'utf8')), { holdCompact: true, holdCompactStart: true });
    assert.equal((await f.nativeState()).turns[0].status, 'inProgress');
    release.resolve(); await update; restore();
    await eventually(async () => (await partner.snapshot()).cancellable.length === 1);
    await partner.cancel((await partner.snapshot()).cancellable[0]!);
    assert.equal((await partner.snapshot()).lifecycle.latest?.status, 'failed');
    assert.equal((await f.requests()).filter(request => request.method === 'turn/start').length, 0);
  } finally { release.resolve(); await update; restore(); await f.close(); }
});

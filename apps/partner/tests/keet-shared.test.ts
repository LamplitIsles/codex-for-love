import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import sharp from 'sharp';
import { openChat } from '@lamplit/contracts/client';
import type { ChatMessage, ChatView } from '@lamplit/contracts';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { createAlarm } from '../runtime/alarms.ts';
import { createWebServer } from './web-server.ts';
import { Store } from '../runtime/store.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';
import { fixture, eventually } from './fixture.ts';
import { nativeSyncReader } from './native-sync-reader-fixture.ts';

test('native Keet ingress retains display source, private context, images and receipts through shared reconnect/restart/history', async () => {
  const f = await fixture();
  const bytes = await sharp({ create: { width: 24, height: 24, channels: 3, background: '#cc8844' } }).png().toBuffer();
  const imageRequests: string[] = [];
  const kfa = createServer((request, response) => {
    imageRequests.push(`${request.url} ${request.headers.authorization}`);
    response.writeHead(200, { 'content-type': 'image/png' }).end(bytes);
  });
  kfa.listen(0, '127.0.0.1'); await once(kfa, 'listening');
  f.config.keet = { endpoint: `http://127.0.0.1:${(kfa.address() as { port: number }).port}` };
  f.credentials.keet = 'owned-fake-kfa-key';
  let partner = await f.createPartner();
  let reader = await nativeSyncReader(partner);
  let app = createWebServer(partner, join(f.directory, 'assets'));
  let origin = '';
  async function listen() {
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    origin = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  }
  await listen();
  let view: ChatView | undefined;
  const connect = () => openChat(new WebSocket(origin.replace('http:', 'ws:') + '/api/chat/socket'), value => { view = value; }, () => {});
  let client = await connect();
  const post = (event: unknown) => fetch(origin + '/api/keet/events', { method: 'POST', headers: { authorization: 'Bearer synthetic-keet-receiver', 'content-type': 'application/json' }, body: JSON.stringify(event) });
  const event = (sequence: number, text: string, channel: 'dm' | 'group', trigger = true) => ({
    type: 'message', eventId: randomUUID(), sequence, timestamp: sequence,
    messageId: { deviceId: 'owned-peer', seq: sequence },
    destination: { kind: channel, groupName: channel === 'dm' ? 'Peer' : 'Room' },
    senderLabel: 'Alice', text, addressing: { mentionsIdentity: trigger && channel === 'group' },
  });
  const visible = new Map<string, ChatMessage>();
  const synced = () => reader.rows().map(row => ({ id: row.messageId, role: row.role, text: row.text,
    operationId: row.operationId, turnId: row.turnId, createdAt: row.createdAt, ...JSON.parse(row.renderJson) }) as ChatMessage);
  try {
    assert.equal((await post(event(1, 'native-only context sentinel', 'group', false))).status, 202);
    const group = { ...event(2, 'original **group** text', 'group'), senderLabel: '<img src=x onerror="unsafe()">',
      reactionContext: [{ targetMessageId: { deviceId: 'self', seq: 0 }, targetText: 'native-only context sentinel', emoji: '👍', externalCount: 1 }],
      images: [{ status: 'unavailable', mediaType: 'image/png' }] };
    const dm = { ...event(3, 'original DM caption', 'dm'), images: [{ status: 'available', mediaType: 'image/png', ref: `${randomUUID()}.png` }] };
    for (const entry of [group, dm]) {
      assert.equal((await post(entry)).status, 202);
      const id = `keet:webhook:${entry.eventId}`;
      await eventually(async () => synced().some(m => m.id === id && m.turnId !== null));
      const m = synced().find(m => m.id === id)!;
      assert.equal(m.text, entry.text + (entry.destination.kind === 'dm'
        ? '\n[Keet images: 1 attached; 0 unavailable.]'
        : '\n[Keet images: 1 present; 1 unavailable. Image bytes are not included in Group context.]'));
      assert.deepEqual(m.source, { kind: 'keet', channel: entry.destination.kind, senderLabel: entry.senderLabel, destination: entry.destination.groupName });
      assert.equal(m.operationId, id);
      assert.equal(await partner.chatVisible(id), true);
      assert.equal(m.images?.length ?? 0, entry.destination.kind === 'dm' ? 1 : 0);
      assert.equal(m.role, 'user'); visible.set(id, m);
    }
    assert.equal(imageRequests.length, 1);
    assert.match(imageRequests[0]!, /Bearer owned-fake-kfa-key$/);
    const image = visible.get(`keet:webhook:${dm.eventId}`)!.images![0]!;
    const media = () => fetch(`${origin}/api/chat/media/${image.attachmentId}/original`);
    assert.deepEqual(Buffer.from(await (await media()).arrayBuffer()), bytes);
    const starts = (await f.requests()).filter(r => r.method === 'turn/start');
    assert.match(JSON.stringify(starts), /native-only context sentinel/);
    assert.doesNotMatch(JSON.stringify(view), /native-only context sentinel|owned-fake-kfa-key|reactionContext|localTime|deviceId/);
    await assert.rejects(client.submit({ operationId: randomUUID(), text: 'forged', source: { kind: 'keet', channel: 'dm', senderLabel: 'Forge', destination: 'Peer' } } as never));
    const webId = randomUUID(); await client.submit({ operationId: webId, text: 'ordinary web' }).catch(() => {});
    await eventually(async () => synced().some(m => m.id === webId && m.turnId !== null));
    assert.equal(synced().find(m => m.id === webId)!.source, undefined);
    client.close(); view = undefined; client = await connect();
    await eventually(async () => !!view); assert.equal(view!.before, null);
    for (const [id, before] of visible) assert.deepEqual(synced().find(m => m.id === id), before);
    client.close(); await reader.close(); await app.close(); await partner.close();
    // Seed later test-owned native history; Keet records came through real ingress.
    const ids = Array.from({ length: 51 }, () => randomUUID());
    const store = new Store(partnerPaths(f.workspace).database);
    try { for (const id of ids) await store.ensureMessage(id, Date.now()); }
    finally { await store.close(); }
    const statePath = f.appServer.env.FAKE_SERVER_STATE!;
    const state = JSON.parse(await readFile(statePath, 'utf8')) as { turns: unknown[] };
    state.turns.push(...ids.map((id, index) => ({ id: `later-${index}`, status: 'completed', items: [
      { type: 'userMessage', id: `item-${id}`, clientId: id, content: [{ type: 'text', text: `later ${index}` }] },
    ] })));
    await writeFile(statePath, JSON.stringify(state));
    partner = await f.createPartner(); reader = await nativeSyncReader(partner); app = createWebServer(partner, join(f.directory, 'assets')); await listen();
    view = undefined; client = await connect();
    await eventually(async () => !!view && [...visible.keys()].every(id => synced().some(m => m.id === id)));
    assert.equal(view!.before, null);
    for (const [id, before] of visible) assert.deepEqual(synced().find(m => m.id === id), before);
    assert.deepEqual(Buffer.from(await (await media()).arrayBuffer()), bytes);
    assert.equal((await post(dm)).status, 202);
    assert.equal(imageRequests.length, 1);
    assert.equal((await f.requests()).filter(r => r.method === 'turn/start').length, starts.length + 1);
  } finally {
    client.close(); await reader.close(); await app.close(); await f.close();
    kfa.closeAllConnections(); await new Promise<void>(done => kfa.close(() => done()));
  }
});

test('shared reminder keeps native source and ordinary display text', async () => {
  const f = await fixture();
  let clock = Date.parse('2026-09-30T00:00:00Z');
  try {
    await f.holdProvider(true);
    const alarm = createAlarm(partnerPaths(f.workspace).alarms, 'Bring tea', { kind: 'once', at: '2026-09-30T09:00:00+08:00' }, clock);
    clock += 61 * 60_000;
    const partner = await f.createPartner({ now: () => clock });
    const backend = createCodexChatBackend(partner);
    const observed: { message?: ChatMessage } = {};
    await eventually(async () => {
      observed.message = (await backend.read()).messages.find(m => m.source?.kind === 'reminder');
      const active = partner.historyActiveTurn();
      return !!active && observed.message?.turnId === active;
    });
    const m = observed.message;
    assert.ok(m);
    assert.equal(m.text, 'Bring tea');
    assert.deepEqual(m.source, { kind: 'reminder', reminderId: alarm.id, occurrenceId: m.id });
    assert.equal(m.role, 'user');
  } finally { try { await f.holdProvider(false); } finally { await f.close(); } }
});

test('reminder text survives native acknowledgement during a snapshot', async () => {
  const f = await fixture();
  let clock = Date.parse('2026-09-30T00:00:00Z');
  createAlarm(partnerPaths(f.workspace).alarms, 'Bring tea', { kind: 'once', at: '2026-09-30T09:00:00+08:00' }, clock);
  clock += 61 * 60_000;
  await writeFile(join(f.directory, 'control.json'), JSON.stringify({ hold: true, holdMethods: ['turn/start'] }));
  const original = Store.prototype.outcomes;
  let reached!: () => void, release!: () => void;
  const held = new Promise<void>(resolve => { reached = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  let gated = false;
  Store.prototype.outcomes = async function(ids) {
    const result = await original.call(this, ids);
    if (!gated && ids.some(id => id.startsWith('alarm:'))) {
      gated = true; reached(); await released;
    }
    return result;
  };
  try {
    const partner = await f.createPartner({ now: () => clock });
    await eventually(async () => (await f.requests()).some(request => request.method === 'turn/start'));
    const pendingSnapshot = partner.snapshot({}, false);
    await held;
    await f.holdProvider(true);
    await eventually(async () => (await partner.snapshot()).messages.some(message => message.alarm && message.turnId !== null && message.input === 'Bring tea'));
    release();
    assert.equal((await pendingSnapshot).messages.find(message => message.alarm)?.input, 'Bring tea');
  } finally { release(); Store.prototype.outcomes = original; await f.close(); }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { createChatHost } from '@lamplit/contracts/server';
import { openChat } from '@lamplit/contracts/client';
import type { ChatView } from '@lamplit/contracts';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { fixture, eventually } from './fixture.ts';
import { nativeSyncReader } from './native-sync-reader-fixture.ts';

type Reader = Awaited<ReturnType<typeof nativeSyncReader>>;
const voices = (reader: Reader) => reader.rows().flatMap(row => {
  const render = JSON.parse(row.renderJson) as { voice?: { id: string } };
  return render.voice ? [{ id: row.messageId, audioId: render.voice.id }] : [];
});

test('native sync keeps all active voice identities through completion and restart', async () => {
  const f = await fixture(); f.appServer.env.FAKE_VOICE_COUNT = '35'; await f.holdVoiceFinal(true);
  let partner = await f.createPartner(), reader = await nativeSyncReader(partner);
  try {
    await partner.submit(crypto.randomUUID(), 'send voice');
    await eventually(async () => voices(reader).length === 35, 20_000);
    const initial = voices(reader);
    assert.equal(new Set(initial.map(value => value.id)).size, 35);
    assert.equal(new Set(initial.map(value => value.audioId)).size, 35);
    await f.holdVoiceFinal(false);
    await eventually(async () => reader.rows().some(row => row.role === 'agent' && !!row.text), 20_000);
    assert.deepEqual(voices(reader), initial);
    await reader.close(); await partner.close();
    partner = await f.createPartner(); reader = await nativeSyncReader(partner);
    await eventually(async () => voices(reader).length === 35, 20_000);
    assert.deepEqual(voices(reader), initial);
  } finally { await f.holdVoiceFinal(false); await reader.close(); await partner.close(); await f.close(); }
});

test('native sync keeps image, text and voice as distinct visible content', async () => {
  const f = await fixture(); let partner = await f.createPartner(), reader = await nativeSyncReader(partner);
  const content = () => reader.rows().map(row => ({ row, render: JSON.parse(row.renderJson) as { voice?: { id: string }; images?: unknown[] } }));
  try {
    await partner.submit(crypto.randomUUID(), 'generate image and send voice');
    await eventually(async () => content().some(value => value.render.voice) && content().some(value => value.row.role === 'agent' && !!value.row.text)
      && content().some(value => value.row.role === 'agent' && value.render.images?.length), 20_000);
    const initial = content(), voice = initial.find(value => value.render.voice)!;
    assert.equal(voice.row.text, ''); assert.equal(voice.render.images, undefined);
    assert.equal(initial.filter(value => value.render.voice).length, 1);
    await reader.close(); await partner.close();
    partner = await f.createPartner(); reader = await nativeSyncReader(partner);
    await eventually(async () => content().some(value => value.render.voice) && content().some(value => value.render.images?.length)
      && content().some(value => value.row.role === 'agent' && !!value.row.text), 20_000);
    assert.equal(content().find(value => value.render.voice)?.row.messageId, voice.row.messageId);
  } finally { await reader.close(); await partner.close(); await f.close(); }
});

test('native sync keeps repeated calls using the same voice audio distinct after restart', async () => {
  const f = await fixture(); f.appServer.env.FAKE_VOICE_COUNT = '2'; f.appServer.env.FAKE_VOICE_DUPLICATE = 'true';
  let partner = await f.createPartner(), reader = await nativeSyncReader(partner);
  try {
    await partner.submit(crypto.randomUUID(), 'send voice');
    await eventually(async () => voices(reader).length === 2, 20_000);
    const initial = voices(reader);
    assert.deepEqual(initial.map(value => value.audioId), ['a'.repeat(64), 'a'.repeat(64)]);
    assert.notEqual(initial[0]!.id, initial[1]!.id);
    await reader.close(); await partner.close();
    partner = await f.createPartner(); reader = await nativeSyncReader(partner);
    await eventually(async () => voices(reader).length === 2, 20_000);
    assert.deepEqual(voices(reader), initial);
  } finally { await reader.close(); await partner.close(); await f.close(); }
});

test('live socket retains its window while native sync recovers all voices', async () => {
  const f = await fixture(); f.appServer.env.FAKE_VOICE_COUNT = '35'; await f.holdVoiceFinal(true);
  let partner = await f.createPartner(), reader = await nativeSyncReader(partner), host = await createChatHost(createCodexChatBackend(partner));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 }); await once(server, 'listening');
  const channels = new Map<import('ws').WebSocket, ReturnType<typeof host.connect>>();
  server.on('connection', socket => {
    const channel = host.connect(socket, async () => true); channels.set(socket, channel);
    socket.on('message', data => { void channel.receive(data.toString()); });
    socket.on('close', () => { channel.close(); channels.delete(socket); });
  });
  let view: ChatView | undefined;
  const connect = () => openChat(new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}`), value => { view = value; }, () => {});
  let client: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    client = await connect();
    await partner.submit(crypto.randomUUID(), 'send voice');
    await eventually(async () => voices(reader).length === 35 && !!view, 20_000);
    assert.equal(view!.before, null);
    const initial = voices(reader);
    await f.holdVoiceFinal(false);
    await eventually(async () => reader.rows().some(row => row.role === 'agent' && !!row.text), 20_000);
    assert.deepEqual(voices(reader), initial);
    client.close(); host.close(); for (const socket of channels.keys()) socket.terminate();
    await reader.close(); await partner.close();
    partner = await f.createPartner(); reader = await nativeSyncReader(partner); host = await createChatHost(createCodexChatBackend(partner));
    view = undefined; client = await connect();
    await eventually(async () => !!view && voices(reader).length === 35, 20_000);
    assert.equal(view!.before, null); assert.deepEqual(voices(reader), initial);
  } finally {
    await f.holdVoiceFinal(false); client?.close(); host.close(); for (const socket of channels.keys()) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve())); await reader.close(); await partner.close(); await f.close();
  }
});

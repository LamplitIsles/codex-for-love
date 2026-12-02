import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createStorePromise } from '@livestore/livestore';
import { makeAdapter } from '@livestore/adapter-node';
import type { ChatChange } from '@lamplit/contracts/server';
import sharp from 'sharp';
import { createCodexChatBackend, type SyncChatBackend } from '../runtime/chat.ts';
import { stageTestFiles } from './file-fixture.ts';
import { createChatPublisher } from '../runtime/chat-sync-publisher.ts';
import { chatSchema } from '../runtime/chat-events.ts';
import { startChatSyncFeed } from '../runtime/chat-sync-feed.ts';
import { transientProgress } from './chat-sync-progress-fixture.ts';
import type { openChatSyncWriter } from '../runtime/chat-sync-writer.ts';
import { fixture, eventually } from './fixture.ts';

test('generated media keeps its durable reference while availability changes', async () => {
  const f = await fixture();
  const nativePath = join(f.directory, 'generated.png');
  await sharp({ create: { width: 1, height: 1, channels: 4, background: '#112233' } }).png().toFile(nativePath);
  const turns = [{ id: 'image-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'user', clientId: 'input', content: [{ type: 'text', text: 'make image' }] },
    { type: 'imageGeneration', id: 'image-item', status: 'completed', savedPath: nativePath, result: '' },
  ] }];
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', next: 10, turns }));
  const partner = await f.createPartner();
  const store = await createStorePromise({ storeId: 'media-fixture', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'media-fixture', storage: { type: 'in-memory' } }) });
  let feed: Awaited<ReturnType<typeof startChatSyncFeed>> | undefined;
  try {
    const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => (await partner.historyStore.mediaScanState(session, generation)).complete);
    const image = { id: createHash('sha256').update(await readFile(nativePath)).digest('hex') };
    const metadata = (await partner.historyStore.scopedGeneratedImage(partner.historySession(), image.id))?.image; assert.ok(metadata);
    const bytes = await readFile(metadata.path); await unlink(metadata.path);
    const real = createCodexChatBackend(partner);
    assert.equal((await partner.sharedImageRef(image.id))?.availability, 'missing');
    let emit: (() => void) | undefined, failure: string | undefined;
    const backend = { ...real, subscribeSync(listener: (change: ChatChange) => void) {
      const subscription = real.subscribeSync(listener);
      emit = () => listener({ type: 'update', scope: subscription.scope });
      return subscription;
    } } satisfies SyncChatBackend;
    feed = await startChatSyncFeed(backend, { store } as Awaited<ReturnType<typeof openChatSyncWriter>>, session, generation, reason => { failure = reason; }, transientProgress(generation));
    const rows = () => store.query({ query: 'SELECT messageId, renderJson FROM chat_rows ORDER BY orderKey, segmentIndex', bindValues: [] }) as Array<{ messageId: string; renderJson: string }>;
    await eventually(async () => Boolean(failure) || rows().some(row => row.messageId.startsWith('image:')));
    assert.equal(failure, undefined);
    const historicalId = rows().find(row => row.messageId.startsWith('image:'))!.messageId;
    assert.equal(JSON.parse(rows().find(row => row.messageId === historicalId)!.renderJson).images[0].attachmentId, image.id);
    await writeFile(metadata.path, bytes); emit?.();
    const operationId = crypto.randomUUID(); await partner.submit(operationId, 'still publishing');
    await eventually(async () => !!failure || rows().some(row => row.messageId === operationId), 15000);
    assert.equal(failure, undefined); assert.ok(rows().some(row => row.messageId === operationId));
    assert.equal(JSON.parse(rows().find(row => row.messageId === historicalId)!.renderJson).images[0].attachmentId, image.id);
  } finally { await feed?.close(); await store.shutdownPromise(); await partner.close(); await f.close(); }
});


test('real file availability changes do not invalidate its durable source', async () => {
  const f = await fixture(); await f.holdProvider(true); const partner = await f.createPartner();
  const store = await createStorePromise({ storeId: 'file-sync-fixture', schema: chatSchema, disableDevtools: true,
    adapter: makeAdapter({ clientId: 'file-sync-fixture', storage: { type: 'in-memory' } }) });
  try {
    const backend = createCodexChatBackend(partner), sessionId = (await backend.read()).sessionId;
    const operationId = crypto.randomUUID();
    const uploaded = await stageTestFiles(partner, sessionId, operationId, [{ id: 'file', name: 'note.txt', mediaType: '', bytes: Buffer.from('fixture') }]);
    await backend.submit({ operationId, text: 'file', files: uploaded.files.map(file => file.ref) }).catch(() => {});
    await eventually(async () => (await backend.lookup(operationId))?.state === 'submitted');
    const initial = (await backend.readSync()).messages.find(message => message.id === operationId)!;
    assert.equal(initial.files![0]!.availability, 'available');
    const publisher = createChatPublisher(store, sessionId); publisher.publish(initial, 'a0');
    const root = join(f.workspace, '.lamplit', 'attachments', '.file-operations');
    const directory = join(root, (await readdir(root))[0]!);
    await unlink(join(directory, (await readdir(directory)).find(name => name.startsWith('p0-'))!));
    const missing = (await backend.readSync()).messages.find(message => message.id === operationId)!;
    assert.equal(missing.files![0]!.availability, 'missing');
    assert.equal(missing.files![0]!.attachmentId, initial.files![0]!.attachmentId);
    publisher.publish(missing, 'a0');
    const rows = store.query({ query: 'SELECT renderJson FROM chat_rows WHERE sessionId = ?', bindValues: [sessionId] }) as Array<{ renderJson: string }>;
    assert.equal(JSON.parse(rows[0]!.renderJson).files[0].attachmentId, initial.files![0]!.attachmentId);
  } finally { await store.shutdownPromise(); await partner.close(); await f.close(); }
});

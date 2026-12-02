import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createChatSyncController } from '../runtime/chat-sync-controller.ts';
import { fixture, eventually } from './fixture.ts';

test('a late old-generation projection error does not disable repaired finalized history', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const turn = { id: 'repair-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'repair-user', clientId: 'repair-input', content: [{ type: 'text', text: 'input' }] },
    { type: 'agentMessage', id: 'repair-answer', text: 'original', phase: 'final_answer' },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 10 }));
  const binary = join(f.directory, 'fake-s2.mjs');
  const script = await readFile(fileURLToPath(new URL('./fake-controller-s2.mjs', import.meta.url)), 'utf8');
  await writeFile(binary, script.replace(/^#![^\n]*/u, `#!${process.execPath}`), { mode: 0o700 });
  const partner = await f.createPartner(), controller = createChatSyncController(partner, f.directory, binary, { verifyBinary: false });
  try {
    const session = partner.historySession();
    await eventually(async () => !!(await controller.recent!())?.rows.some(row => row.text === 'original'), 15_000);
    await partner.historyIdle();
    const oldStore = controller.storeId(), oldHistory = await partner.historyStore.chatSyncGeneration(session);
    assert.ok(oldStore);
    await f.streamCommand({ action: 'correct', turnId: turn.id, item: { ...turn.items[1], text: 'changed' } });
    await eventually(async () => await partner.historyStore.chatSyncGeneration(session) !== oldHistory, 15_000);
    await eventually(async () => {
      const recent = await controller.recent!();
      return !!controller.storeId() && controller.storeId() !== oldStore && !!recent?.rows.some(row => row.text === 'changed');
    }, 15_000);
    assert.notEqual(controller.storeId(), oldStore);
  } finally { await controller.close?.(); await partner.close(); await f.close(); }
});

test('checkpoint failure during opening belongs to its generation', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const turn = { id: 'repair-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'repair-user', clientId: 'repair-input', content: [{ type: 'text', text: 'input' }] },
    { type: 'agentMessage', id: 'repair-answer', text: 'original', phase: 'final_answer' },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 10 }));
  const binary = join(f.directory, 'fake-s2.mjs');
  const script = await readFile(fileURLToPath(new URL('./fake-controller-s2.mjs', import.meta.url)), 'utf8');
  await writeFile(binary, script.replace(/^#![^\n]*/u, `#!${process.execPath}`), { mode: 0o700 });
  const partner = await f.createPartner();
  let controller = createChatSyncController(partner, f.directory, binary, { verifyBinary: false });
  const originalError = console.error; let currentConflict = false;
  let release!: () => void, entered!: () => void, holding = true;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const held = new Promise<void>(resolve => { entered = resolve; });
  try {
    const session = partner.historySession();
    await eventually(async () => !!(await controller.recent!())?.rows.some(row => row.text === 'original'), 15_000);
    await partner.historyIdle();
    const oldStore = controller.storeId(), oldHistory = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => !!(await partner.historyStore.nativeChatSyncProgress(session, oldHistory)).upstream, 15_000);
    await controller.close!();
    const request: typeof fetch = async (input, init) => {
      if (holding && String(input).includes('/records/tail')) { holding = false; entered(); await gate; throw new Error('fixture checkpoint unavailable'); }
      return fetch(input, init);
    };
    controller = createChatSyncController(partner, f.directory, binary, { verifyBinary: false, request });
    await held;
    await f.streamCommand({ action: 'correct', turnId: turn.id, item: { ...turn.items[1], text: 'changed' } });
    // The old opening request is deliberately held; emulate the already
    // confirmed generation replacement and release its late failure afterward.
    await partner.historyMediaInvalidate();
    const newGeneration = await partner.historyStore.replaceChatSyncGeneration(session, oldHistory, () => {});
    await partner.historyMediaPrepare(newGeneration);
    release();
    await eventually(async () => {
      const recent = await controller.recent!();
      return !!controller.storeId() && controller.storeId() !== oldStore && !!recent?.rows.some(row => row.text === 'changed');
    }, 15_000);
    const newHistory = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => !!(await partner.historyStore.nativeChatSyncProgress(session, newHistory)).upstream, 15_000);
    await controller.close!();
    console.error = (...args: unknown[]) => {
      if (args.some(value => typeof value === 'string' && value.includes('"event":"chat_sync.unavailable"') && value.includes('"reason":"sync_conflict"'))) currentConflict = true;
      originalError(...args);
    };
    controller = createChatSyncController(partner, f.directory, binary, { verifyBinary: false,
      request: async () => { throw new Error('fixture checkpoint unavailable'); } });
    await eventually(async () => currentConflict, 15_000);
    assert.equal(controller.storeId(), undefined);
    assert.equal(await partner.historyStore.chatSyncGeneration(session), newHistory);
  } finally { console.error = originalError; release(); await controller.close?.(); await partner.close(); await f.close(); }
});

test('native rollback fences the old writer before replacing the generation', async () => {
  const { Store } = await import('../runtime/store.ts');
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const turn = (id: string) => ({ id, status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: `${id}-user`, clientId: `${id}-source`, content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'agentMessage', id: `${id}-answer`, phase: 'final_answer', text: `synthetic ${id}` },
  ] });
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn('kept'), turn('removed')], next: 10 }));
  const binary = join(f.directory, 'fake-s2.mjs');
  const script = await readFile(fileURLToPath(new URL('./fake-controller-s2.mjs', import.meta.url)), 'utf8');
  await writeFile(binary, script.replace(/^#![^\n]*/u, `#!${process.execPath}`), { mode: 0o700 });
  const partner = await f.createPartner(), controller = createChatSyncController(partner, f.directory, binary, { verifyBinary: false });
  const original = Store.prototype.replaceChatSyncGeneration;
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const held = new Promise<void>(resolve => { entered = resolve; });
  try {
    const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => !!(await controller.recent!())?.rows.some(row => row.messageId === 'removed-answer'), 15_000);
    await eventually(async () => (await partner.historyStore.mediaScanState(session, generation)).complete, 15_000);
    const oldStore = controller.storeId(); assert.ok(oldStore);
    Store.prototype.replaceChatSyncGeneration = async function (...args) { entered(); await gate; return original.apply(this, args); };
    await f.streamCommand({ action: 'removeTurn', turnId: 'removed' });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([held, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Generation repair did not reach CAS')), 10_000); })]); }
    finally { if (timeout) clearTimeout(timeout); }
    assert.equal(controller.storeId(), undefined);
    assert.equal(await controller.recent!(), undefined);
    assert.equal(await partner.historyStore.chatSyncGeneration(session), generation);
    release(); Store.prototype.replaceChatSyncGeneration = original;
    await eventually(async () => {
      const result = await controller.recent!();
      return !!controller.storeId() && controller.storeId() !== oldStore && !!result?.rows.some(row => row.messageId === 'kept-answer')
        && !result.rows.some(row => row.messageId === 'removed-answer');
    }, 15_000);
    assert.notEqual(await partner.historyStore.chatSyncGeneration(session), generation);
  } finally { release(); Store.prototype.replaceChatSyncGeneration = original; await controller.close?.(); await partner.close(); await f.close(); }
});

test('a failed generation CAS does not reopen the known-stale writer or media owner', async () => {
  const { Store } = await import('../runtime/store.ts');
  const { readIndexedMediaPage } = await import('../runtime/indexed-conversation-media.ts');
  const { partnerPaths } = await import('../runtime/storage-paths.ts');
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const turn = (id: string) => ({ id, status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: `${id}-user`, clientId: `${id}-source`, content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'agentMessage', id: `${id}-answer`, phase: 'final_answer', text: 'synthetic' },
  ] });
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn('kept'), turn('removed')], next: 10 }));
  const binary = join(f.directory, 'fake-s2.mjs');
  const script = await readFile(fileURLToPath(new URL('./fake-controller-s2.mjs', import.meta.url)), 'utf8');
  await writeFile(binary, script.replace(/^#![^\n]*/u, `#!${process.execPath}`), { mode: 0o700 });
  const partner = await f.createPartner(), controller = createChatSyncController(partner, f.directory, binary, { verifyBinary: false });
  const original = Store.prototype.replaceChatSyncGeneration;
  let entered!: () => void;
  const called = new Promise<void>(resolve => { entered = resolve; });
  try {
    const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => !!(await controller.recent!())?.rows.some(row => row.messageId === 'removed-answer'), 15_000);
    await eventually(async () => (await partner.historyStore.mediaScanState(session, generation)).complete, 15_000);
    Store.prototype.replaceChatSyncGeneration = async () => { entered(); throw new Error('synthetic CAS failure'); };
    await f.streamCommand({ action: 'removeTurn', turnId: 'removed' }); await called; await partner.historyIdle();
    assert.equal(await partner.historyStore.chatSyncGeneration(session), generation);
    assert.equal(controller.storeId(), undefined); assert.equal(await controller.recent!(), undefined);
    const paths = partnerPaths(f.workspace);
    await assert.rejects(readIndexedMediaPage(paths.database, join(paths.managedRoot, 'thread.json'), session, 'voice'), /unavailable|ENOENT/);
  } finally { Store.prototype.replaceChatSyncGeneration = original; await controller.close?.(); await partner.close(); await f.close(); }
});

test('a newer native reply notification fences a delayed old correction check', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const turn = { id: 'tail-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'user', clientId: 'source', content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'synthetic original' },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 10 }));
  const binary = join(f.directory, 'fake-s2.mjs');
  const script = await readFile(fileURLToPath(new URL('./fake-controller-s2.mjs', import.meta.url)), 'utf8');
  await writeFile(binary, script.replace(/^#![^\n]*/u, `#!${process.execPath}`), { mode: 0o700 });
  const partner = await f.createPartner(), controller = createChatSyncController(partner, f.directory, binary, { verifyBinary: false });
  const read = partner.historyItems;
  let release!: () => void, entered!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  try {
    const session = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(session);
    await eventually(async () => !!(await controller.recent!())?.rows.some(row => row.messageId === 'answer'), 15_000);
    await partner.historyIdle();
    const oldStore = controller.storeId(); assert.ok(oldStore);
    partner.historyItems = async (...args) => {
      if (!held && args[0] === turn.id && args[1].includes('answer')) { held = true; entered(); await gate; }
      return read(...args);
    };
    let version = partner.historyEventVersion();
    await f.streamCommand({ action: 'correct', turnId: turn.id, item: { ...turn.items[1], text: 'synthetic changed' } });
    await eventually(async () => partner.historyEventVersion() > version); await partner.historyFence(); await waiting;
    assert.equal(controller.storeId(), undefined);
    version = partner.historyEventVersion();
    await f.streamCommand({ action: 'correct', turnId: turn.id, item: turn.items[1] });
    await eventually(async () => partner.historyEventVersion() > version); await partner.historyFence();
    release();
    await eventually(async () => controller.storeId() === oldStore && !!(await controller.recent!())?.rows.some(row => row.messageId === 'answer' && row.text === 'synthetic original'), 15_000);
    assert.equal(await partner.historyStore.chatSyncGeneration(session), generation);
    partner.historyItems = read;
    version = partner.historyEventVersion();
    await f.streamCommand({ action: 'correct', turnId: turn.id, item: { ...turn.items[1], text: 'synthetic changed' } });
    await eventually(async () => partner.historyEventVersion() > version); await partner.historyFence();
    await eventually(async () => !!controller.storeId() && controller.storeId() !== oldStore
      && !!(await controller.recent!())?.rows.some(row => row.messageId === 'answer' && row.text === 'synthetic changed'), 15_000);
    assert.notEqual(await partner.historyStore.chatSyncGeneration(session), generation);
  } finally { release(); partner.historyItems = read; await controller.close?.(); await partner.close(); await f.close(); }
});

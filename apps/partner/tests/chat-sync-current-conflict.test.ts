import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import sharp from 'sharp';
import { createChatSyncController } from '../runtime/chat-sync-controller.ts';
import { fixture, eventually } from './fixture.ts';

test('a current-generation projection conflict still makes sync unavailable', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true'; f.appServer.env.FAKE_TIMELINE_USER_START = 'true';
  const binary = join(f.directory, 'fake-s2.mjs');
  const script = await readFile(fileURLToPath(new URL('./fake-controller-s2.mjs', import.meta.url)), 'utf8');
  await writeFile(binary, script.replace(/^#![^\n]*/u, `#!${process.execPath}`), { mode: 0o700 });
  const partner = await f.createPartner(), controller = createChatSyncController(partner, f.directory, binary, { verifyBinary: false });
  const originalError = console.error; let conflict = false;
  console.error = (...args: unknown[]) => {
    if (args.some(value => typeof value === 'string' && value.includes('"event":"chat_sync.unavailable"') && value.includes('"reason":"projection_failed"'))) conflict = true;
    originalError(...args);
  };
  try {
    await partner.submit(crypto.randomUUID(), 'input'); await eventually(async () => !!(await f.nativeState()).streamingItem);
    const session = partner.historySession(), turnId = (await f.nativeState()).active as string;
    const generation = await partner.historyStore.chatSyncGeneration(session);
    const bytes = await Promise.all([0, 1].map(i => sharp({ create: { width: 2, height: 2, channels: 3, background: { r: 30 + i * 50, g: 20, b: 30 } } }).png().toBuffer()));
    const image = (i: number) => ({ type: 'imageGeneration', id: 'image', status: 'completed', revisedPrompt: 'fixture', result: bytes[i]!.toString('base64'), failure: null, savedPath: null });
    await f.streamCommand({ action: 'timeline', entries: [{ method: 'item/completed', item: image(0) }] });
    await eventually(async () => !!(await controller.recent!())?.rows.some(row => JSON.parse(row.renderJson).images?.length), 15_000);
    await f.streamCommand({ action: 'correct', turnId, item: image(1) });
    await eventually(async () => conflict, 15_000);
    assert.equal(controller.storeId(), undefined);
    assert.equal(await partner.historyStore.chatSyncGeneration(session), generation);
  } finally { console.error = originalError; await controller.close?.(); await partner.close(); await f.close(); }
});

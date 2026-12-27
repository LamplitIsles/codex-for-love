import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readRelationshipJournal } from '../runtime/relationship-journal.ts';
import { Store } from '../runtime/store.ts';
import { importLegacyPhotos } from '../runtime/photo-index.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';

async function publishFixturePhotos(workspace: string) {
  const paths = partnerPaths(workspace), store = new Store(paths.database);
  try { await importLegacyPhotos(store, paths.database, paths.conversationImages); } finally { await store.close(); }
}

test('Companion MCP serves bounded journal tools over stdio', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'companion-mcp-'));
  const script = fileURLToPath(new URL('../runtime/companion-mcp.ts', import.meta.url));
  const images = [
    { id: createHash('sha256').update('new').digest('hex'), filename: 'new.png', path: join(workspace, 'images', 'new.png'), mediaType: 'image/png', created: 30, origin: 'agent', available: true },
    { id: createHash('sha256').update('middle').digest('hex'), filename: 'middle.png', path: join(workspace, 'images', 'middle.png'), mediaType: 'image/png', created: 20, origin: 'human', available: true },
    { id: createHash('sha256').update('old').digest('hex'), filename: 'old.png', path: join(workspace, 'images', 'old.png'), mediaType: 'image/png', created: 10, origin: 'historical', available: true },
    { id: createHash('sha256').update('older').digest('hex'), filename: 'older.png', path: join(workspace, 'images', 'older.png'), mediaType: 'image/png', created: 9, origin: 'historical', available: true },
    { id: createHash('sha256').update('oldest').digest('hex'), filename: 'oldest.png', path: join(workspace, 'images', 'oldest.png'), mediaType: 'image/png', created: 8, origin: 'historical', available: true },
    { id: createHash('sha256').update('first').digest('hex'), filename: 'first.png', path: join(workspace, 'images', 'first.png'), mediaType: 'image/png', created: 7, origin: 'historical', available: true },
  ];
  await mkdir(join(workspace, '.lamplit'), { recursive: true }); await mkdir(join(workspace, 'images'), { recursive: true });
  for (const image of images) await writeFile(image.path, 'test');
  await writeFile(join(workspace, '.lamplit', 'conversation-images.json'), JSON.stringify(images));
  await publishFixturePhotos(workspace);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [script, workspace], stderr: 'ignore' }));
  try {
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), ['create_alarm', 'delete_alarm', 'edit_alarm', 'favorite_sticker', 'inspect_sticker', 'list_alarms', 'list_conversation_media', 'list_diary', 'list_pack_stickers', 'list_photos', 'list_sticker_favorites', 'list_sticker_packs', 'read_conversation_record', 'read_diary', 'read_relationship_history', 'roll_dice', 'search_conversation', 'search_stickers', 'send_sticker', 'send_ui', 'send_voice', 'set_signature', 'update_relationship', 'update_sticker_metadata']);
    assert.match(tools.tools.find(tool => tool.name === 'send_ui')?.description ?? '', /local tabs, media playback and modal opening/u);
    const uiTool = tools.tools.find(tool => tool.name === 'send_ui');
    const uiSchema = JSON.stringify(uiTool?.inputSchema);
    assert.match(uiSchema, /workspace:images%2Fphoto\.png/u);
    assert.match(uiSchema, /workspace:music%2Fsong\.wav/u);
    assert.match(uiSchema, /workspace:video%2Fclip\.mp4/u);
    assert.match(uiSchema, /live files/u);
    assert.equal((await client.callTool({ name: 'send_ui', arguments: { ui: {} } })).isError, true);
    const created = await client.callTool({ name: 'create_alarm', arguments: { message: 'Check the tea', schedule: { kind: 'once', at: new Date(Date.now() + 3_600_000).toISOString() } } }) as { content: Array<{ text: string }> };
    const alarm = JSON.parse(created.content[0]!.text) as { id: string; message: string; schedule: unknown; nextAt: number; createdAt: number };
    assert.equal(alarm.message, 'Check the tea');
    const edited = await client.callTool({ name: 'edit_alarm', arguments: { id: alarm.id, message: 'Check the kettle' } }) as { content: Array<{ text: string }> };
    const editedAlarm = JSON.parse(edited.content[0]!.text) as typeof alarm;
    assert.deepEqual(editedAlarm, { ...alarm, message: 'Check the kettle' });
    const listed = await client.callTool({ name: 'list_alarms', arguments: {} }) as { content: Array<{ text: string }> };
    assert.equal((JSON.parse(listed.content[0]!.text) as Array<{ id: string; message: string }>)[0]?.message, 'Check the kettle');
    const deleted = await client.callTool({ name: 'delete_alarm', arguments: { id: alarm.id } }) as { content: Array<{ text: string }> };
    assert.deepEqual(JSON.parse(deleted.content[0]!.text), { deleted: true });
    assert.match(tools.tools.find((tool) => tool.name === 'list_photos')?.description ?? '', /our shared photo library: human-sent, Agent-generated, and restored historical conversation images/u);
    const defaultPage = await client.callTool({ name: 'list_photos', arguments: {} }) as { content: Array<{ text: string }> };
    assert.equal((JSON.parse((defaultPage.content[0] as { text: string }).text) as { images: unknown[] }).images.length, 5);
    const firstPage = await client.callTool({ name: 'list_photos', arguments: { limit: 2 } }) as { content: Array<{ text: string }> };
    const first = JSON.parse((firstPage.content[0] as { text: string }).text) as { images: Array<{ filename: string; path: string; directory: string; available: boolean }>; nextCursor?: string };
    assert.deepEqual(first.images.map((image) => image.filename), ['new.png', 'middle.png']); assert.equal(first.images[0]?.path, images[0]?.path); assert.equal(first.images[0]?.directory, join(workspace, 'images')); assert.equal(first.images[0]?.available, true); assert.ok(first.nextCursor); assert.match(first.nextCursor!, /^[A-Za-z0-9_-]{54}$/u); assert.doesNotMatch(first.nextCursor!, /new|middle|30/); assert.doesNotMatch(JSON.stringify(first), /data|base64/);
    const secondPage = await client.callTool({ name: 'list_photos', arguments: { limit: 2, cursor: first.nextCursor } }) as { content: Array<{ text: string }> };
    assert.deepEqual((JSON.parse((secondPage.content[0] as { text: string }).text) as { images: Array<{ filename: string }> }).images.map((image) => image.filename), ['old.png', 'older.png']);
    const invalidCursor = await client.callTool({ name: 'list_photos', arguments: { cursor: 'a'.repeat(53) } });
    assert.equal(invalidCursor.isError, true);
    const changed = await client.callTool({ name: 'update_relationship', arguments: { affinity: { delta: 10, reason: 'test' }, mood: { value: 'bright', reason: 'test' } } });
    assert.match(JSON.stringify(changed), /\\"affinity\\":60/);
    const invalid = await client.callTool({ name: 'update_relationship', arguments: { affinity: { delta: 11, reason: 'no' } } });
    assert.equal(invalid.isError, true);
    const signature = await client.callTool({ name: 'set_signature', arguments: { signature: 'Mica', reason: 'test' } });
    assert.match(JSON.stringify(signature), /Mica/);
    const history = await client.callTool({ name: 'read_relationship_history', arguments: { limit: 1 } });
    assert.match(JSON.stringify(history), /Mica/);
    const dice = await client.callTool({ name: 'roll_dice', arguments: { sides: 6, count: 2 } });
    assert.match(JSON.stringify(dice), /\\"rolls\\"/);
  } finally { await client.close(); await rm(workspace, { recursive: true, force: true }); }
});

test('Companion returns the existing Voice projection for cached ElevenLabs audio', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'companion-voice-'));
  const script = fileURLToPath(new URL('../runtime/companion-mcp.ts', import.meta.url));
  const config = join(workspace, 'partner.toml');
  const id = createHash('sha256').update(JSON.stringify([2, 'elevenlabs', 'eleven_v4', 'fake-voice', 1, 'hello'])).digest('hex');
  const bytes = Buffer.alloc(417); bytes.set([0xff, 0xfb, 0x90, 0]);
  await mkdir(join(workspace, '.lamplit/audio'), { recursive: true });
  await writeFile(join(workspace, '.lamplit/audio', `${id}.mp3`), bytes);
  await writeFile(config, 'name = "test"\nprompts = { persona = "persona.md" }\nstate = "state"\n[speech]\nendpoint = false\n[speech.tts]\nprovider = "elevenlabs"\nvoice = "fake-voice"\n');
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [script, workspace, config], stderr: 'ignore' }));
  try {
    const result = await client.callTool({ name: 'send_voice', arguments: { text: 'hello' } });
    assert.equal(result.isError, undefined);
    assert.deepEqual(JSON.parse((result.content as Array<{ text: string }>)[0].text), { kind: 'voice', audioId: id });
    const nextId = createHash('sha256').update(JSON.stringify([2, 'minimax', 'speech-2.8-hd', 'next-voice', 1.5, 'hello'])).digest('hex');
    await writeFile(join(workspace, '.lamplit/audio', `${nextId}.mp3`), bytes);
    const { createTtsSettings } = await import('../runtime/tts-settings.ts');
    await createTtsSettings(join(workspace, 'state'), () => ({})).save({ provider: 'minimax', voice: 'next-voice', speed: 1.5 });
    const next = await client.callTool({ name: 'send_voice', arguments: { text: 'hello' } });
    assert.deepEqual(JSON.parse((next.content as Array<{ text: string }>)[0].text), { kind: 'voice', audioId: nextId });
  } finally { await client.close(); await rm(workspace, { recursive: true, force: true }); }
});

test('separate Companion MCP processes serialize concurrent journal updates', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'companion-mcp-concurrent-'));
  const script = fileURLToPath(new URL('../runtime/companion-mcp.ts', import.meta.url));
  const first = new Client({ name: 'test', version: '1.0.0' }), second = new Client({ name: 'test', version: '1.0.0' });
  const transports = [first, second].map(() => new StdioClientTransport({ command: process.execPath, args: [script, workspace], stderr: 'pipe' }));
  let stderr = '';
  for (const transport of transports) transport.stderr?.on('data', chunk => { stderr += String(chunk); });
  try {
    try { await Promise.all([first.connect(transports[0]!), second.connect(transports[1]!)]); }
    catch (error) { throw new Error(`Companion startup failed: ${stderr}`, { cause: error }); }
    await Promise.all([
      first.callTool({ name: 'update_relationship', arguments: { mood: { value: 'bright', reason: 'first' } } }),
      second.callTool({ name: 'set_signature', arguments: { signature: 'Mica', reason: 'second' } }),
    ]);
    const records = await readRelationshipJournal(join(workspace, '.lamplit', 'relationship.jsonl'));
    assert.equal(records.length, 2);
    assert.equal(records.some((record) => record.changes.mood?.reason === 'first'), true);
    assert.equal(records.some((record) => record.changes.signature?.reason === 'second'), true);
  } finally { await first.close(); await second.close(); await rm(workspace, { recursive: true, force: true }); }
});

test('journal rejects an affinity delta inconsistent with its predecessor', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'companion-mcp-invalid-delta-'));
  const journal = join(workspace, '.lamplit', 'relationship.jsonl');
  try {
    await (await import('node:fs/promises')).mkdir(join(workspace, '.lamplit'));
    await writeFile(journal, `${JSON.stringify({ at: '2026-01-01T00:00:00.000Z', changes: { affinity: { value: 60, delta: 5, reason: 'bad' } }, state: { mood: 'neutral', affinity: 60, signature: '' } })}\n`);
    await assert.rejects(readRelationshipJournal(journal), /affinity change/);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test('Companion discovers bounded packs, keeps Agent favorites separate and returns a representative frame', async () => {
  const sharp = (await import('sharp')).default;
  const { StickerCatalog, packStickerId } = await import('../runtime/sticker-catalog.ts');
  const workspace = await mkdtemp(join(tmpdir(), 'sticker-mcp-'));
  const bytes = await sharp(Buffer.from([255,0,0,255, 0,255,0,255]), { raw: { width: 1, height: 2, channels: 4, pageHeight: 1 } }).gif({ delay: [100,100], loop: 0 }).toBuffer();
  const catalog = await StickerCatalog.open(workspace);
  await catalog.importPack({ id: 'cats', name: '猫', description: '可爱', stickers: [{ id: 'one', file: 'one.gif', name: '挥手', tags: ['开心'] }] }, new Map([['one.gif', { bytes, mediaType: 'image/gif' }]]));
  const stickerId = packStickerId('cats', 'one');
  const client = new Client({ name: 'test', version: '1.0.0' });
  const script = fileURLToPath(new URL('../runtime/companion-mcp.ts', import.meta.url));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [script, workspace], stderr: 'ignore' }));
  try {
    const packs = await client.callTool({ name: 'list_sticker_packs', arguments: { limit: 1, query: '猫' } });
    assert.match(JSON.stringify(packs), /可爱/u);
    const members = await client.callTool({ name: 'list_pack_stickers', arguments: { packId: 'cats', limit: 1 } });
    assert.match(JSON.stringify(members), /挥手/u);
    const found = await client.callTool({ name: 'search_stickers', arguments: { query: '开心', limit: 1 } });
    assert.match(JSON.stringify(found), /挥手/u);
    await client.callTool({ name: 'favorite_sticker', arguments: { stickerId, favorite: true } });
    assert.equal((await catalog.listStickers({ participant: 'human', cursor: null, limit: 10 })).stickers.length, 0);
    assert.equal((await catalog.listStickers({ participant: 'agent', cursor: null, limit: 10 })).stickers[0]?.id, stickerId);
    const sent = await client.callTool({ name: 'send_sticker', arguments: { stickerId } }) as { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };
    assert.equal(JSON.parse(sent.content[0]!.text!).kind, 'sticker');
    assert.equal(sent.content[1]!.mimeType, 'image/jpeg');
    assert.equal((await sharp(Buffer.from(sent.content[1]!.data!, 'base64'), { animated: true }).metadata()).pages ?? 1, 1);
    assert.equal((await sharp(bytes, { animated: true }).metadata()).pages, 2);
    assert.equal((await client.callTool({ name: 'favorite_sticker', arguments: { conversationImageId: 'a'.repeat(64), favorite: true, name: 'bad', tags: [] } })).isError, true);
    const imageId = createHash('sha256').update('test-owned-chat-image').digest('hex');
    const imagePath = join(workspace, 'chat.gif'); await writeFile(imagePath, bytes);
    await writeFile(join(workspace, '.lamplit', 'conversation-images.json'), JSON.stringify([{ id: imageId, filename: 'chat.gif', path: imagePath, mediaType: 'image/gif', created: Date.now(), origin: 'human', available: true }]));
    await publishFixturePhotos(workspace);
    const saved = await client.callTool({ name: 'favorite_sticker', arguments: { conversationImageId: imageId, favorite: true, name: '聊天', tags: ['收藏'] } });
    assert.equal(saved.isError, undefined);
    assert.equal((await catalog.listStickers({ participant: 'agent', cursor: null, limit: 10 })).stickers.length, 2);
    assert.equal((await catalog.listStickers({ participant: 'human', cursor: null, limit: 10 })).stickers.length, 0);
    assert.deepEqual(await (await import('node:fs/promises')).readFile(imagePath), bytes);
    const uploaded = await client.callTool({ name: 'favorite_sticker', arguments: { data: bytes.toString('base64'), mediaType: 'image/gif', favorite: true, name: '上传', tags: [] } });
    assert.equal(uploaded.isError, undefined);
    assert.equal((await catalog.listStickers({ participant: 'agent', cursor: null, limit: 10 })).stickers.length, 3);
    assert.equal((await catalog.listStickers({ participant: 'human', cursor: null, limit: 10 })).stickers.length, 0);
    assert.equal((await client.callTool({ name: 'favorite_sticker', arguments: { data: 'bad!', mediaType: 'image/gif', favorite: true, name: 'bad', tags: [] } })).isError, true);
  } finally { await client.close(); catalog.close(); await rm(workspace, { recursive: true, force: true }); }
});

test('standalone photo favorites retain original-file and content identity checks', async () => {
  const fs = await import('node:fs/promises');
  const sharp = (await import('sharp')).default;
  const workspace = await mkdtemp(join(tmpdir(), 'photo-offline-'));
  const client = new Client({ name: 'offline-photo-test', version: '1' });
  try {
    const root = join(workspace, '.lamplit'), original = join(workspace, 'photo.png');
    const link = join(workspace, 'link.png'), large = join(workspace, 'large.png');
    const bytes = await sharp({ create: { width: 1, height: 1, channels: 4, background: '#ff0000' } }).png().toBuffer();
    await mkdir(root, { recursive: true }); await writeFile(original, bytes); await fs.symlink(original, link);
    const largeFile = await fs.open(large, 'w'); try { await largeFile.truncate(5 * 1024 * 1024 + 1); } finally { await largeFile.close(); }
    const ids = ['valid', 'symlink', 'large'].map(value => createHash('sha256').update(value).digest('hex'));
    await writeFile(join(root, 'conversation-images.json'), JSON.stringify([original, link, large].map((path, index) => ({
      id: ids[index], filename: `fixture-${index}.png`, path, mediaType: 'image/png', created: 10 - index, origin: 'historical', available: true,
    }))));
    await publishFixturePhotos(workspace);
    const script = fileURLToPath(new URL('../runtime/companion-mcp.ts', import.meta.url));
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [script, workspace], stderr: 'ignore' }));
    const favorite = (conversationImageId: string) => client.callTool({ name: 'favorite_sticker', arguments: { conversationImageId, favorite: true, name: 'fixture', tags: [] } });
    const listed = await client.callTool({ name: 'list_photos', arguments: {} }) as { content: Array<{ text: string }> };
    assert.equal((JSON.parse(listed.content[0]!.text) as { images: unknown[] }).images.length, 3);
    const accepted = await favorite(ids[0]!) as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(accepted.isError, undefined);
    const value = JSON.parse(accepted.content[0]!.text) as { sticker: { id: string; version: string } };
    assert.equal(value.sticker.id, `chat_${ids[0]}`);
    assert.equal(value.sticker.version, createHash('sha256').update(bytes).digest('hex'));
    assert.equal((await favorite(ids[1]!)).isError, true);
    assert.equal((await favorite(ids[2]!)).isError, true);
    const changed = await sharp({ create: { width: 1, height: 1, channels: 4, background: '#0000ff' } }).png().toBuffer();
    await writeFile(original, changed);
    assert.equal((await favorite(ids[0]!)).isError, true, 'same catalogue identity cannot silently change its original bytes');
  } finally { try { await client.close(); } finally { await rm(workspace, { recursive: true, force: true }); } }
});

test('voice titles are validated before synthesis and stay out of speech, filenames, errors and stderr', async () => {
  const root = await mkdtemp(join(tmpdir(), 'voice-title-'));
  const script = fileURLToPath(new URL('../runtime/companion-mcp.ts', import.meta.url));
  const config = join(root, 'partner.toml');
  await writeFile(config, 'name = "test"\nprompts = { persona = "persona.md" }\nstate = "state"\n[speech.tts]\nprovider = "minimax"\nvoice = "fake-voice"\n');
  await writeFile(join(root, 'mmx'), `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/calls"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --text) [ "$2" = fail ] && exit 1 ;;
    --out) printf ID3 > "$2"; exit 0 ;;
  esac
  shift
done
exit 1
`, { mode: 0o700 });
  const transport = new StdioClientTransport({ command: process.execPath, args: [script, root, config], env: { PATH: root, HOME: root }, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += String(chunk); });
  const client = new Client({ name: 'test', version: '1' });
  const send = (title: unknown, text = 'spoken') => client.callTool({ name: 'send_voice', arguments: { text, title } });
  try {
    await client.connect(transport);
    const tool = (await client.listTools()).tools.find(tool => tool.name === 'send_voice')!;
    assert.match(JSON.stringify(tool.inputSchema), /给日后翻到这条声音的人留个题名。可以是题献、玩笑、一句没说出口的话，不必总结。想不到就留空。标题不会念出来。/);
    const max = '🌙'.repeat(60);
    for (const bad of [null, { title: 'private' }, 'x' + max, ...['\0','\t','\n','\r','\x1f','\x7f','\x80','\x9f','\u2028','\u2029','\u202a','\u202e','\u2066','\u2069'].map(c => 'private' + c)]) {
      const rejected = await send(bad, 'never');
      assert.equal(rejected.isError, true);
      assert.doesNotMatch(JSON.stringify(rejected), /private|🌙/);
    }
    await assert.rejects(readFile(join(root, 'calls')), { code: 'ENOENT' });
    let id: string | undefined;
    for (const title of ['  private  ', '　 ', ' ' + max, undefined]) {
      const result = await send(title);
      assert.notEqual(result.isError, true);
      const payload = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
      id ??= payload.audioId;
      assert.deepEqual(payload, { kind: 'voice', audioId: id, ...(title?.trim() ? { title: title.trim() } : {}) });
    }
    assert.deepEqual(await readdir(join(root, '.lamplit/audio')), [`${id}.mp3`]);
    const failed = await send('private', 'fail');
    assert.equal(failed.isError, true);
    assert.doesNotMatch(JSON.stringify(failed), /private/);
    const calls = (await readFile(join(root, 'calls'), 'utf8')).trim().split('\n');
    assert.equal(calls.length, 2);
    assert.match(calls[0]!, /--text spoken --voice/);
    assert.match(calls[1]!, /--text fail --voice/);
    assert.doesNotMatch(calls.join(' ') + stderr, /private|🌙/);
  } finally { await client.close(); await rm(root, { recursive: true, force: true }); }
});

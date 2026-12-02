import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, eventually } from './fixture.ts';
import { Store } from '../runtime/store.ts';
import { inputImages, materializeImages } from '../runtime/images.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';
import { createCodexChatBackend } from '../runtime/chat.ts';
import { loadConfig } from '../runtime/config.ts';
import { companionPrompt, compactionPrompt } from '../runtime/prompts.ts';
import { nativeSyncReader } from './native-sync-reader-fixture.ts';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=';
const photo = { type: 'image' as const, mediaType: 'image/png' as const, name: 'steer.png', data: png };
const secondPhoto = { type: 'image' as const, mediaType: 'image/png' as const, name: 'second-steer.png', data: png };

async function nativeCompleted(f: Awaited<ReturnType<typeof fixture>>, id: string): Promise<boolean> {
  const state = await f.nativeState();
  return state.turns.some((turn: { status: string; items: Array<{ type: string; clientId?: string; text?: string }> }) =>
    turn.status === 'completed' && turn.items.some(item => item.type === 'userMessage' && item.clientId === id)
    && turn.items.some(item => item.type === 'agentMessage' && !!item.text));
}

function compactHook(path: string, sessionId: string): string {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../runtime/session-start-hook.mjs', import.meta.url)), path], {
    input: JSON.stringify({ source: 'compact', session_id: sessionId }), encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('resume retains only the matching thread compact bootstrap until history is ready', async () => {
  const f = await fixture();
  const turn = { id: 'bootstrap-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'initial-item', clientId: 'initial-source', content: [{ type: 'text', text: 'synthetic initial' }] },
    { type: 'userMessage', id: 'steer-item', clientId: 'steer-source', content: [{ type: 'text', text: 'synthetic steer' }] },
    { type: 'agentMessage', id: 'final-item', phase: 'final_answer', text: 'synthetic final' },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 100 }));
  let partner = await f.createPartner();
  let starting: ReturnType<typeof f.createPartner> | undefined;
  const path = join(f.workspace, '.lamplit', 'context-bootstrap.json');
  try {
    await partner.historyIdle();
    await partner.close();
    const previous = JSON.parse(await readFile(path, 'utf8')) as { context: string; compact: string; threadId: string };
    await writeFile(join(f.workspace, '.lamplit', 'relationship.jsonl'), JSON.stringify({ at: '2026-01-01T00:00:00.000Z', changes: { seed: true }, state: { mood: 'bright', affinity: 51, signature: 'synthetic' } }) + '\n');
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, JSON.stringify({ holdMethods: ['thread/resume'] }));
    starting = f.createPartner();
    await eventually(async () => (await f.requests()).some(row => row.method === 'thread/resume'));
    const held = JSON.parse(await readFile(path, 'utf8')) as { context: string; compact: string; threadId: string };
    assert.equal(held.compact, held.context + previous.compact.slice(previous.context.length)); assert.equal(held.threadId, previous.threadId);
    const matching = compactHook(path, 'thread-fake');
    assert.match(matching, /synthetic initial/); assert.match(matching, /synthetic steer/); assert.match(matching, /synthetic final/);
    const fallback = compactHook(path, 'another-thread');
    assert.match(fallback, /bright/); assert.match(fallback, /AGENTS\.md Session Start/);
    assert.doesNotMatch(fallback, /synthetic steer/);
    await unlink(path);
    assert.match(compactHook(path, 'thread-fake'), /AGENTS\.md Session Start/);
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    partner = await starting;
    await partner.historyIdle();
    assert.match(compactHook(path, 'thread-fake'), /synthetic steer/);
  } finally {
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    if (starting) partner = await starting.catch(() => partner);
    await partner.close(); await f.close();
  }
});

test('a bootstrap without thread provenance cannot be used by a resumed thread', async () => {
  const f = await fixture();
  let partner = await f.createPartner();
  let starting: ReturnType<typeof f.createPartner> | undefined;
  const path = join(f.workspace, '.lamplit', 'context-bootstrap.json');
  try {
    await partner.close();
    const previous = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    delete previous.threadId;
    previous.compact = 'synthetic stale excerpt';
    await writeFile(path, JSON.stringify(previous));
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, JSON.stringify({ holdMethods: ['thread/resume'] }));
    starting = f.createPartner();
    await eventually(async () => (await f.requests()).some(row => row.method === 'thread/resume'));
    assert.equal(JSON.parse(await readFile(path, 'utf8')).compact, 'synthetic stale excerpt');
    const fallback = compactHook(path, 'thread-fake');
    assert.match(fallback, /companion-context/); assert.match(fallback, /AGENTS\.md Session Start/);
    assert.doesNotMatch(fallback, /synthetic stale excerpt/);
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    partner = await starting;
    assert.match(compactHook(path, 'thread-fake'), /companion-context/);
  } finally {
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    if (starting) partner = await starting.catch(() => partner);
    await partner.close(); await f.close();
  }
});

test('changed compact round limit does not expose the old excerpt while resume is held', async () => {
  const f = await fixture();
  const turns = ['older', 'newer'].map((label, index) => ({ id: `compact-${label}`, status: 'completed', startedAt: 1700000000 + index, items: [
    { type: 'userMessage', id: `user-${label}`, clientId: `source-${label}`, content: [{ type: 'text', text: `synthetic ${label}` }] },
    { type: 'agentMessage', id: `answer-${label}`, phase: 'final_answer', text: `reply ${label}` },
  ] }));
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 100 }));
  let partner = await f.createPartner();
  let starting: ReturnType<typeof f.createPartner> | undefined;
  const path = join(f.workspace, '.lamplit', 'context-bootstrap.json');
  try {
    await partner.historyIdle();
    assert.match(compactHook(path, 'thread-fake'), /synthetic older/);
    await partner.close();
    f.config.codex.context_round_limit = 1;
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, JSON.stringify({ holdMethods: ['thread/resume'] }));
    starting = f.createPartner();
    await eventually(async () => (await f.requests()).some(row => row.method === 'thread/resume'));
    const held = compactHook(path, 'thread-fake');
    assert.match(held, /companion-context/);
    assert.doesNotMatch(held, /synthetic older|synthetic newer/);
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    partner = await starting;
    await partner.historyIdle();
    const refreshed = compactHook(path, 'thread-fake');
    assert.match(refreshed, /synthetic newer/);
    assert.doesNotMatch(refreshed, /synthetic older/);
  } finally {
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    if (starting) partner = await starting.catch(() => partner);
    await partner.close(); await f.close();
  }
});

test('a missing resume bootstrap retains workspace state without declaring history ready', async () => {
  const f = await fixture();
  let partner = await f.createPartner();
  let starting: ReturnType<typeof f.createPartner> | undefined;
  const path = join(f.workspace, '.lamplit', 'context-bootstrap.json');
  try {
    await partner.close();
    await unlink(path);
    await writeFile(join(f.workspace, '.lamplit', 'relationship.jsonl'), JSON.stringify({ at: '2026-01-01T00:00:00.000Z', changes: { seed: true }, state: { mood: 'bright', affinity: 51, signature: 'synthetic' } }) + '\n');
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, JSON.stringify({ holdMethods: ['thread/resume'] }));
    starting = f.createPartner();
    await eventually(async () => (await f.requests()).some(row => row.method === 'thread/resume'));
    const pending = JSON.parse(await readFile(path, 'utf8')) as { compact: string; threadId?: string };
    assert.equal(pending.threadId, undefined); assert.equal(pending.compact, '');
    const fallback = compactHook(path, 'thread-fake');
    assert.match(fallback, /bright/); assert.match(fallback, /AGENTS\.md Session Start/);
    assert.doesNotMatch(fallback, /companion-history/);
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    partner = await starting;
  } finally {
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    if (starting) partner = await starting.catch(() => partner);
    await partner.close(); await f.close();
  }
});

test('changing the workspace thread does not reuse the old thread compact excerpt', async () => {
  const f = await fixture();
  let partner = await f.createPartner();
  let starting: ReturnType<typeof f.createPartner> | undefined;
  const path = join(f.workspace, '.lamplit', 'context-bootstrap.json');
  try {
    const oldSession = partner.historySession();
    await partner.close();
    await writeFile(join(f.workspace, '.lamplit', 'thread.json'), JSON.stringify({ threadId: 'other-thread' }));
    await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'other-thread', turns: [], next: 100 }));
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, JSON.stringify({ holdMethods: ['thread/resume'] }));
    starting = f.createPartner();
    await eventually(async () => (await f.requests()).some(row => row.method === 'thread/resume'));
    assert.match(compactHook(path, oldSession), /companion-context/);
    const fallback = compactHook(path, 'other-thread');
    assert.match(fallback, /companion-context/); assert.match(fallback, /AGENTS\.md Session Start/);
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    partner = await starting;
    assert.match(compactHook(path, 'other-thread'), /companion-context/);
    assert.match(compactHook(path, oldSession), /companion-context/);
  } finally {
    await writeFile(f.appServer.env.FAKE_SERVER_CONTROL!, '{}');
    if (starting) partner = await starting.catch(() => partner);
    await partner.close(); await f.close();
  }
});

test('workspace avatar files are projected without copying them into session state', async () => {
  const f = await fixture();
  const companion = join(f.workspace, '.lamplit', 'companion.png');
  const user = join(f.workspace, '.lamplit', 'user.png');
  await (await import('node:fs/promises')).mkdir(join(f.workspace, '.lamplit'), { recursive: true });
  await writeFile(companion, Buffer.from(png, 'base64'));
  await writeFile(user, Buffer.from(png, 'base64'));
  f.config.avatars = { companion, user };
  const partner = await f.createPartner();
  try {
    const snapshot = await partner.snapshot();
    assert.deepEqual(snapshot.avatars, { companion: '/api/avatars/companion', user: '/api/avatars/user' });
    assert.equal(partner.avatar('companion')?.mediaType, 'image/png');
    assert.deepEqual(partner.avatar('user')?.data, Buffer.from(png, 'base64'));
  } finally { await f.close(); }
});

test('official app-server owns the thread, native turns and history across an ordinary resume', async () => {
  const f = await fixture(); let partner = await f.createPartner();
  let reader = await nativeSyncReader(partner);
  try {
    const id = randomUUID(); await partner.submit(id, 'hello from the Companion');
    await eventually(async () => {
      if (!await nativeCompleted(f, id)) return false;
      const rows = reader.rows();
      return rows.some(row => row.messageId === id) && rows.some(row => row.role === 'agent' && !!row.text);
    });
    const source = reader.rows().find(row => row.messageId === id)!;
    const answers = reader.rows().filter(row => row.role === 'agent' && row.text).map(row => row.text);
    assert.equal(source?.text, 'hello from the Companion');
    assert.match(answers.join('\n\n'), /^fixture reply/);
    const render = JSON.parse(source.renderJson);
    assert.equal('answer' in render, false);
    assert.equal('error' in render, false);
    assert.equal('images' in render, false);
    assert.equal((JSON.parse(await readFile(join(f.workspace, '.lamplit', 'context-bootstrap.json'), 'utf8')) as { startupPending: boolean }).startupPending, false);
    const requests = await f.requests();
    const start = requests.find((request) => request.method === 'thread/start');
    assert(start);
    assert.doesNotMatch(JSON.stringify(start.params), /compact_prompt/);
    assert.equal('dynamicTools' in (start.params as Record<string, unknown>), false);
    assert.equal((await f.requests()).filter((request) => String(request.method).includes('thread/queue')).length, 0);
    await reader.close(); await partner.close();
    partner = await f.createPartner();
    reader = await nativeSyncReader(partner);
    await eventually(async () => reader.rows().some(row => row.messageId === id) && reader.rows().some(row => row.role === 'agent' && !!row.text));
    assert.equal(reader.rows().find(row => row.messageId === id)?.text, 'hello from the Companion');
    assert.deepEqual(reader.rows().filter(row => row.role === 'agent' && row.text).map(row => row.text), answers);
    const afterResumeId = randomUUID();
    await partner.submit(afterResumeId, 'post-resume submission');
    await eventually(() => nativeCompleted(f, afterResumeId));
    assert.equal((await f.requests()).filter((request) => request.method === 'thread/start').length, 1);
    assert.equal((await f.requests()).filter((request) => request.method === 'thread/resume').length, 1);
    const resume = (await f.requests()).find((request) => request.method === 'thread/resume');
    assert(resume);
    assert.doesNotMatch(JSON.stringify(resume.params), /compact_prompt|experimental_local_compaction/);
  } finally { await reader.close(); await partner.close(); await f.close(); }
});

test('resumes with paginated native items and defers a large successful tool output', async (t) => {
  const f = await fixture(); let partner = await f.createPartner();
  let reader = await nativeSyncReader(partner);
  try {
    const id = randomUUID(); await partner.submit(id, 'test-owned source');
    await eventually(async () => {
      if (!await nativeCompleted(f, id)) return false;
      return reader.rows().some(row => row.messageId === id) && reader.rows().some(row => row.role === 'agent' && !!row.text);
    });
    const originalSession = partner.historySession();
    const answers = reader.rows().filter(row => row.role === 'agent').map(row => row.text);
    assert.ok(answers.length > 0);
    await reader.close(); await partner.close();
    f.appServer.env.FAKE_HISTORY_COMMAND_OUTPUT_BYTES = String(8 * 1024 * 1024);
    partner = await f.createPartner();
    reader = await nativeSyncReader(partner);
    await eventually(async () => reader.rows().some(row => row.messageId === id) && reader.rows().some(row => row.role === 'agent' && !!row.text));
    assert.equal(partner.historySession(), originalSession);
    assert.equal(reader.rows().find(row => row.messageId === id)?.text, 'test-owned source');
    assert.deepEqual(reader.rows().filter(row => row.role === 'agent').map(row => row.text), answers);
    // An aligned recent view can use keyed reads alone. Exercise the actual
    // turn-page request explicitly to verify the physical defer-output seam.
    const location = await partner.historyStore.inputSegment(id); assert.ok(location);
    await partner.historyItemPage(location.turn_id);
    const requests = await f.requests();
    const resume = requests.findIndex(request => request.method === 'thread/resume');
    assert.ok(resume >= 0);
    assert.equal((requests[resume]!.params as { threadId: string }).threadId, originalSession);
    assert.ok(requests.slice(resume + 1).some(request => request.method === 'thread/turns/list' && (request.params as { itemsView?: string }).itemsView === 'notLoaded'));
    const pages = requests.slice(resume + 1).filter(request => request.method === 'thread/items/list');
    assert.ok(pages.length > 0);
    assert.ok(pages.every(request => (request.params as { deferOutput?: { commandExecution?: boolean } }).deferOutput?.commandExecution));
    const sizes = requests.slice(resume + 1).filter(request => request.fixtureResponseMethod === 'thread/items/list').map(request => Number(request.fixtureResponseBytes));
    assert.ok(sizes.length > 0 && sizes.every(size => size < 100_000));
    t.diagnostic(`synthetic command output: 8388608 bytes; item pages: ${sizes.length}; largest RPC response: ${Math.max(...sizes)} bytes`);
    assert.equal(requests.filter(request => request.method === 'thread/start').length, 1);
  } finally { await reader.close(); await partner.close(); await f.close(); }
});

test('a transient event snapshot cannot re-admit a known message or block the next send', async () => {
  const f = await fixture();
  f.appServer.env!.FAKE_TRANSIENT_MESSAGE_CONFLICT = 'true';
  const partner = await f.createPartner();
  const reader = await nativeSyncReader(partner);
  try {
    const first = randomUUID();
    await partner.submit(first, 'locally admitted source remains authoritative');
    await eventually(async () => (await f.nativeState()).turns.some((turn: { status: string; items: Array<{ clientId?: string }> }) => turn.status === 'completed' && turn.items.some(item => item.clientId === first)));
    await eventually(async () => reader.rows().some(row => row.messageId === first));
    assert.equal(reader.rows().filter(row => row.messageId === first).length, 1);
    assert.equal(reader.rows().find(row => row.messageId === first)?.text, 'locally admitted source remains authoritative');
    assert.equal((await partner.snapshot()).storageError, false);

    const second = randomUUID();
    await partner.submit(second, 'the Partner remains sendable');
    await eventually(async () => (await f.nativeState()).turns.some((turn: { status: string; items: Array<{ clientId?: string }> }) => turn.status === 'completed' && turn.items.some(item => item.clientId === second)));
    await eventually(async () => reader.rows().some(row => row.messageId === second));
    assert.equal(reader.rows().filter(row => row.messageId === second).length, 1);
    assert.equal((await partner.snapshot()).storageError, false);
  } finally { await reader.close(); await partner.close(); await f.close(); }
});

test('startup waits only for the bundled Companion MCP and ignores optional MCP failures', async () => {
  const f = await fixture();
  const status = (name: string, runtimeStatus: string, toolsError: string | null = null) => ({ name, runtimeStatus, pluginId: null, serverInfo: null, tools: {}, toolsError, resources: [], resourceTemplates: [], authStatus: 'notLoggedIn' });
  f.appServer.env!.FAKE_MCP_STATUS_PAGES = JSON.stringify([[status('companion', 'connected'), status('flicknote', 'disabled')], [status('project', 'notStarted'), status('web', 'connected', 'discovery failed')]]);
  try {
    await f.createPartner();
    const requests = await f.requests(); const start = requests.findIndex((request) => request.method === 'thread/start'); const statuses = requests.filter((request) => request.method === 'mcpServerStatus/list');
    assert.equal(statuses.length, 2); assert.equal(requests.findIndex((request) => request.method === 'mcpServerStatus/list') > start, true);
    assert.equal(statuses.every((request) => (request.params as { threadId?: string }).threadId === 'thread-fake'), true);
  } finally { await f.close(); }
  const starting = await fixture();
  starting.appServer.env!.FAKE_MCP_STATUS_PAGES = JSON.stringify([[
    [status('companion', 'starting'), status('flicknote', 'disabled')], [status('project', 'notStarted'), status('web', 'connected', 'discovery failed')],
  ], [
    [status('companion', 'connected'), status('flicknote', 'disabled')], [status('project', 'notStarted'), status('web', 'connected', 'discovery failed')],
  ]]);
  try { await starting.createPartner(); const statuses = (await starting.requests()).filter((request) => request.method === 'mcpServerStatus/list'); assert.equal(statuses.length, 4); assert.equal(statuses.every((request) => (request.params as { threadId?: string }).threadId === 'thread-fake'), true); } finally { await starting.close(); }
  const failed = await fixture();
  failed.appServer.env!.FAKE_MCP_STATUS_PAGES = JSON.stringify([[status('companion', 'disabled'), status('flicknote', 'connected')], [status('project', 'connected'), status('web', 'connected')]]);
  try { await assert.rejects(failed.createPartner(), /companion/); } finally { await failed.close(); }
});

test('default local compaction is enabled on start and resume', async () => {
  const f = await fixture();
  await f.enableLocalCompaction();
  const configPath = join(f.directory, 'partner.toml');
  await writeFile(configPath, 'name = "Mica"\nprompts = { persona = "persona.md" }\n');
  const loaded = await loadConfig(configPath);
  f.config.prompts = loaded.prompts;
  f.config.codex.local_compaction = loaded.codex.local_compaction;
  let partner = await f.createPartner();
  try {
    const start = (await f.requests()).find((request) => request.method === 'thread/start');
    assert(start);
    assert.equal((start.params as { baseInstructions: string }).baseInstructions, `${companionPrompt}\n\n${await readFile(f.config.prompts.persona, 'utf8')}`);
    assert.equal((start.params as { config: Record<string, unknown> }).config.experimental_local_compaction, true);
    assert.equal((start.params as { config: Record<string, unknown> }).config.compact_prompt, compactionPrompt);

    await partner.close();
    partner = await f.createPartner();
    const resume = (await f.requests()).find((request) => request.method === 'thread/resume');
    assert(resume);
    assert.equal((resume.params as { config: Record<string, unknown> }).config.experimental_local_compaction, true);
    assert.equal((resume.params as { config: Record<string, unknown> }).config.compact_prompt, compactionPrompt);
  } finally {
    await partner.close();
    await f.close();
  }
});

test('configured prompts and persona are sent on start and reloaded on resume', async () => {
  const f = await fixture();
  await f.enableLocalCompaction();
  const companion = join(f.directory, 'companion.md');
  const compaction = join(f.directory, 'compaction.md');
  await writeFile(companion, 'custom companion\n');
  await writeFile(compaction, 'custom compact\n');
  const configPath = join(f.directory, 'custom.toml');
  await writeFile(configPath, 'name = "Mica"\n[prompts]\npersona = "persona.md"\ncompanion = "companion.md"\ncompaction = "compaction.md"\n');
  f.config.prompts = (await loadConfig(configPath)).prompts;
  let partner = await f.createPartner();
  try {
    const start = (await f.requests()).find(request => request.method === 'thread/start');
    assert(start);
    const params = start.params as { baseInstructions: string; config: Record<string, unknown> };
    assert.equal(params.baseInstructions, `custom companion\n\n\n${await readFile(f.config.prompts.persona, 'utf8')}`);
    assert.equal(params.config.compact_prompt, 'custom compact\n');
    assert.equal(params.config.experimental_local_compaction, true);
    await writeFile(companion, 'updated companion');
    await writeFile(compaction, 'updated compact');
    await partner.close();
    partner = await f.createPartner();
    const resume = (await f.requests()).find(request => request.method === 'thread/resume');
    assert(resume);
    const resumed = resume.params as { baseInstructions: string; config: Record<string, unknown> };
    assert.equal(resumed.baseInstructions, `updated companion\n\n${await readFile(f.config.prompts.persona, 'utf8')}`);
    assert.equal(resumed.config.compact_prompt, 'updated compact');
    assert.equal(resumed.config.experimental_local_compaction, true);
  } finally { await partner.close(); await f.close(); }
});

test('an active native turn receives ordered steering inputs without a second turn', async () => {
  const f = await fixture(); const now = new Date(2026, 8, 16, 7, 5).getTime(); const partner = await f.createPartner({ now: () => now });
  const reader = await nativeSyncReader(partner);
  try {
    await f.holdProvider(true);
    const first = randomUUID(); const second = randomUUID();
    await partner.submit(first, 'first turn input');
    await eventually(async () => (await partner.snapshot()).typing);
    await partner.submit(second, 'second steering input');
    await eventually(async () => {
      const view = await partner.snapshot();
      return view.messages.some((message) => message.id === second && message.delivery === 'pending');
    });
    const requests = await f.requests();
    assert.equal(requests.filter((request) => request.method === 'turn/start' && (request.params as { clientUserMessageId?: string }).clientUserMessageId === first).length, 1);
    assert.equal(requests.filter((request) => request.method === 'turn/steer').length, 1);
    assert.equal((requests.find((request) => request.method === 'turn/steer')!.params as { expectedTurnId: string }).expectedTurnId, 'turn-1');
    for (const request of requests.filter((request) => request.method === 'turn/start' || request.method === 'turn/steer')) {
      const params = request.params as { additionalContext?: Record<string, { kind: string; value: string }>; input: unknown[] };
      assert.equal(params.additionalContext?.['codex-for-love.message-time']?.kind, 'application');
      assert.match(params.additionalContext?.['codex-for-love.message-time']?.value ?? '', /07:05/);
      assert.equal((params.input[0] as { text: string }).text, request.method === 'turn/start' ? 'first turn input' : 'second steering input');
    }
    await f.holdProvider(false);
    await eventually(async () => {
      if ((await partner.snapshot()).typing) return false;
      const rows = reader.rows();
      return rows.some(row => row.messageId === first) && rows.some(row => row.messageId === second)
        && rows.some(row => row.role === 'agent' && !!row.text);
    });
    const rows = reader.rows();
    assert.deepEqual(rows.filter(row => row.role === 'user').map(row => row.messageId), [first, second]);
    assert.equal(rows.filter(row => row.role === 'agent' && !!row.text).length, 1);
    const native = await f.nativeState();
    assert.equal(typeof native.turns.find((turn: { id: string }) => turn.id === 'turn-1')?.completedAt, 'number');
    assert.equal((await f.requests()).filter((request) => String(request.method).includes('thread/queue')).length, 0);
  } finally { await reader.close(); await partner.close(); await f.close(); }
});

test('a long active turn retains its first source and durable steers after window eviction', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner();
  const reader = await nativeSyncReader(partner);
  const sourceIds = Array.from({ length: 70 }, () => randomUUID());
  try {
    await partner.submit(sourceIds[0]!, 'synthetic first');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    for (const id of sourceIds.slice(1)) await partner.submit(id, 'synthetic steer');
    await partner.historyFence();
    const native = await f.nativeState(), turnId = native.active;
    for (const id of sourceIds) assert.equal((await partner.historyStore.inputSegment(id))?.turn_id, turnId);
    const current = await partner.snapshot();
    assert.equal(current.results.find(result => result.turnId === turnId)?.sourceIds[0], sourceIds[0]);
    const firstCreated = current.messages.find(message => message.id === sourceIds[0])?.created;
    assert.equal(typeof firstCreated, 'number');
    await f.streamCommand({ action: 'complete', text: 'synthetic final' });
    await eventually(async () => reader.rows().filter(row => row.role === 'user').length === sourceIds.length);
    const rows = reader.rows();
    assert.deepEqual(rows.filter(row => row.role === 'user').map(row => row.messageId), sourceIds);
    assert.equal(rows.find(row => row.messageId === sourceIds[0])?.createdAt, firstCreated);
    assert.equal((await f.requests()).filter(request => request.method === 'turn/start').length, 1);
    assert.equal((await f.requests()).filter(request => request.method === 'turn/steer').length, 69);
  } finally { await reader.close(); await partner.close(); await f.close(); }
});

test('retired acknowledged bodies still project normal steer sources after repeated snapshots and restart', async () => {
  const f = await fixture(); let partner = await f.createPartner();
  try {
    await f.holdProvider(true);
    const first = randomUUID(); const second = randomUUID();
    await partner.submit(first, 'normal first source');
    await eventually(async () => (await partner.snapshot()).typing);
    await partner.submit(second, 'normal second\nwith a line');
    await eventually(async () => {
      const view = await partner.snapshot();
      const activeTurnId = partner.historyActiveTurn();
      if (!activeTurnId) return false;
      for (const id of [first, second]) {
        if (!view.messages.some(message => message.id === id && message.delivery === 'pending')
          || (await partner.historyStore.inputSegment(id))?.turn_id !== activeTurnId || await partner.historyStore.inputPayload(id)) return false;
      }
      return true;
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const view = await partner.snapshot();
      assert.deepEqual(view.messages.map((message) => [message.id, message.input]), [
        [first, 'normal first source'],
        [second, 'normal second\nwith a line'],
      ]);
      assert.deepEqual(view.results?.[0]?.sourceIds, [first, second]);
    }
    await f.holdProvider(false);
    await eventually(async () => (await f.nativeState()).turns.some((turn: { status: string; items: Array<{ clientId?: string }> }) =>
      turn.status === 'completed' && [first, second].every(id => turn.items.some(item => item.clientId === id))));
    await eventually(async () => {
      await partner.historyFence();
      return !partner.historyActiveTurn() && !partner.historyTerminalPending();
    });
    await partner.close();
    const store = new Store(partnerPaths(f.workspace).database);
    try {
      assert.equal(await store.inputPayload(first), undefined);
      assert.equal(await store.inputPayload(second), undefined);
      assert.equal((await store.inputSegment(first))?.segment_index, 0);
      assert.equal((await store.inputSegment(second))?.segment_index, 0);
    } finally { await store.close(); }
    partner = await f.createPartner();
    const reader = await nativeSyncReader(partner);
    try {
      await eventually(async () => [first, second].every(id => reader.rows().some(row => row.messageId === id)) && reader.rows().some(row => row.role === 'agent' && !!row.text));
      assert.deepEqual(reader.rows().filter(row => row.role === 'user').map(row => [row.messageId, row.text]), [
        [first, 'normal first source'],
        [second, 'normal second\nwith a line'],
      ]);
      assert.equal(reader.rows().filter(row => row.role === 'agent' && row.text).length, 1);
    } finally { await reader.close(); }
  } finally { try { await f.holdProvider(false); } finally { await partner.close(); await f.close(); } }
});

for (const [condition, environment] of [
  ['stale target', 'FAKE_STEER_MISMATCH_COUNT'],
  ['completed target', 'FAKE_NO_ACTIVE_STEER_COUNT'],
  ['rejected steer', 'FAKE_REJECT_STEER_COUNT'],
] as const) test(`a ${condition} is not automatically retried or merged`, async () => {
  const f = await fixture(); f.appServer.env[environment] = '1'; await f.holdProvider(true);
  const partner = await f.createPartner();
  try {
    const first = { operationId: randomUUID(), text: 'active input' };
    const second = { operationId: randomUUID(), text: `explicit ${condition}` };
    await partner.submitNativeDelivery(first);
    await eventually(async () => (await partner.snapshot()).typing);
    await partner.submitNativeDelivery(second);
    await eventually(async () => (await partner.lookupNativeDelivery(second.operationId))?.state === 'failed');
    await f.holdProvider(false);
    await eventually(async () => !!await partner.historyStore.inputSegment(first.operationId)
      && (await f.nativeState()).turns.some((turn: { status: string; items: Array<{ clientId?: string }> }) => turn.status === 'completed' && turn.items.some(item => item.clientId === first.operationId)));
    const requests = await f.requests();
    assert.equal(requests.filter(request => request.method === 'turn/start').length, 1);
    assert.equal(requests.filter(request => request.method === 'turn/steer').length, 1);
    assert.equal((await partner.snapshot()).messages.some(message => message.id === second.operationId), false);
  } finally { await partner.close(); await f.close(); }
});

test('a conflicting completed merged native item preserves its admitted sources', async () => {
  const f = await fixture(); f.appServer.env.FAKE_IMAGES_FIXTURE = 'true';
  let partner = await f.createPartner();
  const first = randomUUID(), second = randomUUID();
  try {
    await partner.close();
    const store = new Store(partnerPaths(f.workspace).database);
    try {
      await store.admit(first, 'first source\nwith newline');
      await store.admit(second, 'second source');
    } finally { await store.close(); }
    partner = await f.createPartner();
    const version = partner.historyEventVersion();
    await f.streamCommand({ action: 'consume', inputs: [{ id: `merged:${first},${second}`, text: 'conflicting native body' }] });
    await eventually(async () => partner.historyEventVersion() > version);
    await partner.historyFence();
    const view = await partner.snapshot();
    assert.equal(view.messages.some(message => message.input.includes('conflicting native body')), false);
    assert.equal((await f.requests()).filter(request => request.method === 'turn/start' || request.method === 'turn/steer').length, 0);
    await partner.close();
    const check = new Store(partnerPaths(f.workspace).database);
    try {
      assert.equal((await check.inputPayload(first))?.input, 'first source\nwith newline');
      assert.equal((await check.inputPayload(second))?.input, 'second source');
    } finally { await check.close(); }
  } finally { await partner.close(); await f.close(); }
});

test('existing merged native history projects multiline and image-only sources after restart', async () => {
  const f = await fixture(); let partner = await f.createPartner();
  const first = randomUUID(), second = randomUUID(), third = randomUUID();
  const turnId = 'historical-merged-turn', itemId = 'historical-merged-item';
  const firstText = 'merged base', secondText = 'first line\nsecond line';
  try {
    await partner.close();
    const firstImages = await materializeImages(f.workspace, inputImages(second, [photo]));
    const secondImages = await materializeImages(f.workspace, inputImages(third, [secondPhoto]));
    const store = new Store(partnerPaths(f.workspace).database);
    try {
      await store.admit(first, firstText);
      await store.admit(second, secondText, firstImages);
      await store.admit(third, '', secondImages);
      await store.markObserved(first, { turn_id: turnId, item_id: itemId, segment_index: 0, text_offset: 0, text_length: firstText.length });
      await store.markObserved(second, { turn_id: turnId, item_id: itemId, segment_index: 1, text_offset: firstText.length + 1, text_length: secondText.length });
      await store.markObserved(third, { turn_id: turnId, item_id: itemId, segment_index: 2, text_offset: firstText.length + secondText.length + 2, text_length: 0 });
    } finally { await store.close(); }
    const state = await f.nativeState();
    state.turns.push({ id: turnId, status: 'completed', itemsView: 'full', startedAt: 1700000000, completedAt: 1700000001, error: null, items: [
      { type: 'userMessage', id: itemId, clientId: `merged:${first},${second},${third}`, content: [
        { type: 'text', text: `${firstText}\n${secondText}\n` },
        ...[...firstImages, ...secondImages].map(image => ({ type: 'localImage', path: image.path })),
      ] },
      { type: 'agentMessage', id: 'historical-answer', text: 'historical reply', phase: 'final_answer' },
    ] });
    await writeFile(join(f.directory, 'fake-state.json'), JSON.stringify(state));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      partner = await f.createPartner();
      const reader = await nativeSyncReader(partner);
      try {
        await eventually(async () => [first, second, third, 'historical-answer'].every(id => reader.rows().some(row => row.messageId === id)));
        const rows = reader.rows();
        assert.deepEqual(rows.filter(row => row.role === 'user').map(row => [row.messageId, row.text]), [[first, firstText], [second, secondText], [third, '']]);
        assert.deepEqual(JSON.parse(rows.find(row => row.messageId === second)!.renderJson).images?.map((image: { attachmentId: string }) => image.attachmentId), [firstImages[0]!.id]);
        assert.deepEqual(JSON.parse(rows.find(row => row.messageId === third)!.renderJson).images?.map((image: { attachmentId: string }) => image.attachmentId), [secondImages[0]!.id]);
        assert.equal(rows.find(row => row.messageId === 'historical-answer')?.turnId, turnId);
      } finally { await reader.close(); }
      await partner.close();
    }
    assert.equal((await f.requests()).filter(request => request.method === 'turn/start' || request.method === 'turn/steer').length, 0);
  } finally { await partner.close(); await f.close(); }
});

test('native compact lifecycle, zero token observation and post-compact bootstrap are projected', async () => {
  const f = await fixture(); const partner = await f.createPartner();
  try {
    const id = randomUUID(); await partner.submit(id, 'before compact');
    await eventually(() => nativeCompleted(f, id));
    await partner.compact();
    await eventually(async () => (await partner.snapshot()).lifecycle.latest?.status === 'complete');
    const view = await partner.snapshot();
    assert.deepEqual(view.context, { activeTokens: 0, windowTokens: 200000 });
    assert.equal(view.lifecycle.latest?.status, 'complete');
    const chord = await createCodexChatBackend(partner).read();
    assert.equal(chord.compaction?.status, 'complete');
    const bootstrap = JSON.parse(await readFile(join(f.workspace, '.lamplit', 'context-bootstrap.json'), 'utf8')) as { compact: string; startupPending: boolean };
    assert.equal(bootstrap.startupPending, false);
    assert.match(bootstrap.compact, /<companion-context>/);
    assert.match(bootstrap.compact, /before compact/);
    assert.doesNotMatch(bootstrap.compact, /## The User/);
  } finally { await partner.close(); await f.close(); }
});

test('compact waits for an already queued terminal event before reading its excerpt', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner();
  const generation = partner.historyStore.chatSyncGeneration.bind(partner.historyStore);
  let entered!: () => void, release!: () => void, reported = false;
  const held = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const first = randomUUID(); await partner.submit(first, 'synthetic previous input');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'complete', text: 'synthetic previous reply' });
    await eventually(() => nativeCompleted(f, first));
    await partner.historyFence(); await partner.historyIdle();
    await partner.submit(randomUUID(), 'synthetic input');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    partner.historyStore.chatSyncGeneration = async session => {
      if (partner.historyTerminalPending() && !partner.historyActiveTurn()) {
        if (!reported) { reported = true; entered(); }
        await gate;
      }
      return generation(session);
    };
    await f.streamCommand({ action: 'complete', text: 'synthetic reply' });
    await Promise.race([held, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Terminal gate was not reached')), 3000))]);
    const compact = partner.compact();
    const outcome = compact.then(value => ({ value }), error => ({ error }));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal((await f.requests()).filter(request => request.method === 'thread/compact/start').length, 0);
    release();
    const result = await Promise.race([outcome, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Compact admission did not settle')), 3000))]);
    if ('error' in result) throw result.error;
    assert.equal(result.value.accepted, true);
    assert.equal((await f.requests()).filter(request => request.method === 'thread/compact/start').length, 1);
  } finally { release(); partner.historyStore.chatSyncGeneration = generation; await partner.close(); await f.close(); }
});

test('a compact waiting for history does not block a new native send', async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const partner = await f.createPartner(), itemPage = partner.historyItemPage.bind(partner);
  let entered!: () => void, release!: () => void, blocked = false;
  let compact: ReturnType<typeof partner.compact> | undefined;
  const held = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const first = randomUUID(); await partner.submit(first, 'synthetic first');
    await eventually(async () => !!(await f.nativeState()).streamingItem);
    await f.streamCommand({ action: 'complete', text: 'synthetic reply' });
    await eventually(() => nativeCompleted(f, first));
    await partner.historyFence();
    await eventually(async () => !partner.historyActiveTurn() && !partner.historyTerminalPending());
    await partner.historyIdle();
    partner.historyItemPage = async (...args) => {
      if (!blocked) { blocked = true; entered(); await gate; }
      return itemPage(...args);
    };
    compact = partner.compact({ sessionId: partner.historySession() });
    await Promise.race([held, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Native excerpt page gate was not reached')), 3000))]);
    const next = randomUUID();
    const send = partner.submitNativeDelivery({ operationId: next, text: 'synthetic next' });
    await Promise.race([send, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Send blocked by compact excerpt')), 3000))]);
    await eventually(async () => (await f.requests()).filter(request => request.method === 'turn/start'
      && (request.params as { clientUserMessageId?: string }).clientUserMessageId === next).length === 1, 3000);
    release();
    assert.equal((await compact).accepted, false);
  } finally { release(); await compact?.catch(() => undefined); partner.historyItemPage = itemPage; await partner.close(); await f.close(); }
});

for (const boundary of ['authorization', 'generation lookup'] as const) test(`a native completion during compact ${boundary} invalidates its excerpt`, async () => {
  const f = await fixture(); f.appServer.env.FAKE_STREAM_FIXTURE = 'true';
  const turn = { id: 'prior-completed-turn', status: 'completed', startedAt: 1700000000, completedAt: 1700000001, itemsView: 'full', items: [
    { type: 'userMessage', id: 'prior-user', clientId: 'prior-source', content: [{ type: 'text', text: 'synthetic user' }] },
    { type: 'agentMessage', id: 'prior-answer', phase: 'final_answer', text: 'synthetic reply' },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 100 }));
  const partner = await f.createPartner();
  const generationLookup = partner.historyStore.chatSyncGeneration.bind(partner.historyStore);
  let entered!: () => void, release!: () => void;
  const held = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  let compact: ReturnType<typeof partner.compact> | undefined;
  try {
    await partner.historyIdle();
    const sessionId = partner.historySession(), generation = await partner.historyStore.chatSyncGeneration(sessionId);
    const version = partner.historyEventVersion();
    compact = partner.compact({ sessionId, authorize: async () => {
      if (boundary === 'authorization') { entered(); await gate; }
      else {
        let first = true;
        partner.historyStore.chatSyncGeneration = async (...args) => {
          const result = await generationLookup(...args);
          if (first) { first = false; entered(); await gate; }
          return result;
        };
      }
      return true;
    } });
    await Promise.race([held, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Compact authorization gate was not reached')), 3000))]);
    await f.streamCommand({ action: 'event', notification: { method: 'turn/completed', params: { threadId: sessionId, turn } } });
    await eventually(async () => partner.historyEventVersion() > version);
    await partner.historyFence();
    assert.equal(partner.historyActiveTurn(), null);
    assert.equal(partner.historyTerminalPending(), false);
    assert.equal(await partner.historyStore.chatSyncGeneration(sessionId), generation);
    release();
    assert.equal((await compact).accepted, false);
    assert.equal((await f.requests()).filter(row => row.method === 'thread/compact/start').length, 0);
  } finally { release(); await compact?.catch(() => undefined); partner.historyStore.chatSyncGeneration = generationLookup; await partner.close(); await f.close(); }
});

test('configured context round limit bounds the post-compact conversational tail', async () => {
  const f = await fixture(); f.config.codex.context_round_limit = 1;
  const partner = await f.createPartner();
  try {
    for (const input of ['first retained round', 'second retained round']) {
      const id = randomUUID(); await partner.submit(id, input);
      await eventually(() => nativeCompleted(f, id));
    }
    await partner.historyFence();
    await partner.historyIdle();
    const bootstrap = JSON.parse(await readFile(join(f.workspace, '.lamplit', 'context-bootstrap.json'), 'utf8')) as { compact: string };
    assert.match(bootstrap.compact, /second retained round/);
    assert.doesNotMatch(bootstrap.compact, /first retained round/);
    assert.equal((bootstrap.compact.match(/^Round /gm) ?? []).length, 1);
  } finally { await partner.close(); await f.close(); }
});

for (const boundary of ['before revision', 'after revision'] as const) test(`a delayed start projection cannot overwrite a completed native turn (${boundary})`, async () => {
  const f = await fixture(); await f.holdStartAndProvider(true, true);
  let partner = await f.createPartner();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let arrived!: () => void;
  const ready = new Promise<void>(resolve => { arrived = resolve; });
  let held = false;
  const original = Store.prototype.markObserved;
  let submission: Promise<void> | undefined;
  try {
    const id = randomUUID();
    submission = partner.submit(id, 'generate image with missing image artifact');
    await eventually(async () => (await partner.snapshot()).results.some(result => result.sourceIds.includes(id) && result.status === 'inProgress'));
    if (boundary === 'before revision') {
      mock.method(Store.prototype, 'markObserved', async function (this: Store, ...args: Parameters<Store['markObserved']>) {
        await original.apply(this, args);
        if (!held && args[0] === id) { held = true; arrived(); await gate; }
      });
    } else {
      const position = Store.prototype.commitPresentationRevision;
      mock.method(Store.prototype, 'commitPresentationRevision', async function (this: Store, ...args: Parameters<Store['commitPresentationRevision']>) {
        const result = await position.apply(this, args);
        if (!held && args[0].includes(id)) { held = true; arrived(); await gate; }
        return result;
      });
    }
    await f.holdStartAndProvider(false, true);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([ready, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('start projection did not reach gate')), 10000); })]);
    } finally { clearTimeout(timeout); }
    await f.holdStartAndProvider(false, false);
    await eventually(() => nativeCompleted(f, id));
    release();
    await submission;
    let reader = await nativeSyncReader(partner);
    try {
      await eventually(async () => reader.rows().some(row => row.messageId === id) && reader.rows().some(row => row.text === '已完成创作。'));
      assert.equal(reader.rows().filter(row => row.messageId === id).length, 1);
      assert.equal(reader.rows().filter(row => row.text === '已完成创作。').length, 1);
      assert.equal((await partner.snapshot()).storageError, false);
    } finally { await reader.close(); }
    await partner.close();
    partner = await f.createPartner();
    reader = await nativeSyncReader(partner);
    try {
      await eventually(async () => reader.rows().some(row => row.messageId === id) && reader.rows().some(row => row.text === '已完成创作。'));
      assert.equal(reader.rows().filter(row => row.messageId === id).length, 1);
      assert.equal((await partner.snapshot()).storageError, false);
    } finally { await reader.close(); }
  } finally {
    release();
    await f.holdStartAndProvider(false, false);
    await submission?.catch(() => undefined);
    mock.restoreAll();
    await partner.close(); await f.close();
  }
});

test('a missing native image artifact does not block other history or a later send', async () => {
  const f = await fixture(); let partner = await f.createPartner();
  let reader = await nativeSyncReader(partner);
  try {
    const id = randomUUID(); await partner.submit(id, 'generate image with missing image artifact');
    await eventually(async () => await nativeCompleted(f, id) && reader.rows().some(row => row.messageId === id)
      && reader.rows().some(row => row.role === 'agent' && !!row.text));
    assert.equal(reader.rows().some(row => row.messageId.startsWith('image:')), false);
    assert.equal((await partner.snapshot()).storageError, false);
    await reader.close(); await partner.close();
    partner = await f.createPartner();
    reader = await nativeSyncReader(partner);
    await eventually(async () => reader.rows().some(row => row.messageId === id));
    const next = randomUUID(); await partner.submitNativeDelivery({ operationId: next, text: 'synthetic next' });
    await eventually(async () => (await partner.lookupNativeDelivery(next))?.state === 'submitted');
    assert.equal((await partner.snapshot()).storageError, false);
    assert.equal((await f.requests()).filter(row => row.method === 'turn/start'
      && (row.params as { clientUserMessageId?: string }).clientUserMessageId === next).length, 1);
  } finally { await reader.close(); await partner.close(); await f.close(); }
});

test('model changes resume the same thread and preserve history across restarts', async () => {
  const f = await fixture();
  let partner = await f.createPartner();
  try {
    const id = randomUUID(); await partner.submit(id, 'keep this history when changing models');
    await eventually(() => nativeCompleted(f, id));
    const before = await createCodexChatBackend(partner).read();
    const markerPath = join(partnerPaths(f.workspace).managedRoot, 'thread.json');
    const original = JSON.parse(await readFile(markerPath, 'utf8'));
    await partner.close();
    await writeFile(join(f.workspace, '.lamplit', 'model-preference.json'), JSON.stringify({ model: 'gpt-6.1-terra', fast: true }));
    partner = await f.createPartner();
    const resume = (await f.requests()).find((request) => request.method === 'thread/resume');
    assert.equal((resume?.params as Record<string, unknown>).threadId, original.threadId);
    assert.equal((resume?.params as Record<string, unknown>).model, 'gpt-6.1-terra');
    assert.deepEqual((await createCodexChatBackend(partner).read()).messages, before.messages);
    assert.deepEqual(JSON.parse(await readFile(markerPath, 'utf8')), { threadId: original.threadId, model: 'gpt-6.1-terra' });
    await partner.close();
    partner = await f.createPartner();
    assert.equal((await f.requests()).filter((request) => request.method === 'thread/start').length, 1);
  } finally { await partner.close(); await f.close(); }
});

test('a missing official rollout preserves the selected thread', async () => {
  const f = await fixture(); const partner = await f.createPartner();
  try {
    const marker = join(partnerPaths(f.workspace).managedRoot, 'thread.json');
    const before = await readFile(marker, 'utf8');
    await partner.close();
    await f.missingRollout(true);
    await assert.rejects(f.createPartner(), /no rollout found/);
    const requests = await f.requests();
    assert.equal(requests.filter((request) => request.method === 'thread/resume').length, 1);
    assert.equal(requests.filter((request) => request.method === 'thread/start').length, 1);
    assert.equal(await readFile(marker, 'utf8'), before);
  } finally { await partner.close(); await f.close(); }
});

test('missing native image capability fails explicitly', async () => {
  const unavailable = await fixture();
  unavailable.appServer.env.FAKE_IMAGE_CAPABILITY = 'false';
  await assert.rejects(unavailable.createPartner(), /does not advertise native imageGeneration/);
  await eventually(async () => (await readFile(unavailable.appServer.env!.FAKE_SERVER_LIFECYCLE!, 'utf8')).startsWith('exited:'), 2_000);
  await unavailable.close();
});


test('Saved Fast preference applies on start and restart in both directions on the same native thread', async () => {
  const f = await fixture();
  try {
    for (const fast of [true, false, true, false]) {
      await (await import('node:fs/promises')).mkdir(join(f.workspace, '.lamplit'), { recursive: true });
      await writeFile(join(f.workspace, '.lamplit', 'model-preference.json'), JSON.stringify({ model: 'gpt-6.1-sol', fast }));
      const partner = await f.createPartner();
      const id = randomUUID(); await partner.submit(id, 'tier inheritance');
      await eventually(() => nativeCompleted(f, id));
      await partner.close();
    }
    const requests = await f.requests();
    const threads = requests.filter(request => request.method === 'thread/start' || request.method === 'thread/resume');
    assert.deepEqual(threads.map(request => request.method), ['thread/start', 'thread/resume', 'thread/resume', 'thread/resume']);
    for (const [index, request] of threads.entries()) {
      const params = request.params as Record<string, unknown>;
      assert.equal(params.serviceTier, index % 2 === 0 ? 'priority' : 'default');
      assert.equal((params.config as Record<string, unknown>)['features.fast_mode'], true);
      assert.equal(params.model, 'gpt-6.1-sol');
      assert.equal('reasoningEffort' in params, false);
      if (index) assert.equal(params.threadId, 'thread-fake');
    }
    const turns = requests.filter(request => request.method === 'turn/start');
    assert.equal(turns.length, 4);
    for (const [index, turn] of turns.entries()) {
      const params = turn.params as Record<string, unknown>;
      assert.equal(params.threadId, 'thread-fake');
      assert.equal(params.serviceTierForTurn, index % 2 === 0 ? 'priority' : 'default');
    }
    const state = JSON.parse(await readFile(join(f.directory, 'fake-state.json'), 'utf8'));
    assert.deepEqual(state.turnTiers, [
      { threadId: 'thread-fake', serviceTier: 'priority' },
      { threadId: 'thread-fake', serviceTier: 'default' },
      { threadId: 'thread-fake', serviceTier: 'priority' },
      { threadId: 'thread-fake', serviceTier: 'default' },
    ]);
  } finally { await f.close(); }
});

test('tier mismatch and native tier errors fail initialization without replacing a stored thread', async () => {
  const f = await fixture();
  try {
    f.appServer.env.FAKE_SELECTED_TIER = 'null';
    await assert.rejects(f.createPartner(), /Fast=true: requested priority, received default/);
    await eventually(async () => (await readFile(f.appServer.env.FAKE_SERVER_LIFECYCLE!, 'utf8')).startsWith('exited:'), 2_000);
    const markerPath = join(f.workspace, '.lamplit', 'thread.json');
    const marker = await readFile(markerPath, 'utf8');
    for (const tier of ['null', '"default"']) {
      f.appServer.env.FAKE_SELECTED_TIER = tier;
      await assert.rejects(f.createPartner(), /requested priority, received default/);
      assert.equal(await readFile(markerPath, 'utf8'), marker);
    }
    delete f.appServer.env.FAKE_SELECTED_TIER;
    const partner = await f.createPartner(); await partner.close();
    await writeFile(join(f.workspace, '.lamplit', 'model-preference.json'), JSON.stringify({ model: 'gpt-6.1-sol', fast: false }));
    f.appServer.env.FAKE_SELECTED_TIER = '"priority"';
    await assert.rejects(f.createPartner(), /Fast=false: requested default, received priority/);
    delete f.appServer.env.FAKE_SELECTED_TIER;
    f.appServer.env.FAKE_TIER_ERROR = 'true';
    await assert.rejects(f.createPartner(), /fixture tier unavailable/);
    const requests = await f.requests();
    assert.equal(requests.filter(request => request.method === 'thread/start').length, 1);
    assert.equal(requests.filter(request => request.method === 'turn/start').length, 0);
    assert.equal(await readFile(markerPath, 'utf8'), marker);
    delete f.appServer.env.FAKE_TIER_ERROR;
    f.appServer.env.FAKE_SELECTED_TIER = '"default"';
    const ordinary = await f.createPartner(); await ordinary.close();
  } finally { await f.close(); }
});

test('failed native command output remains in an item page despite deferral', async t => {
  const f = await fixture();
  f.appServer.env.FAKE_HISTORY_COMMAND_OUTPUT_BYTES = String(2 * 1024 * 1024);
  f.appServer.env.FAKE_FAILED_COMMAND_OUTPUT = 'true';
  const turn = { id: 'failed-output-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'failed-output-user', clientId: 'failed-output-source', content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'agentMessage', id: 'failed-output-answer', text: 'synthetic', phase: 'final_answer' },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 10 }));
  const partner = await f.createPartner();
  const reader = await nativeSyncReader(partner);
  try {
    await eventually(async () => reader.rows().some(row => row.messageId === 'failed-output-answer'));
    const responses = (await f.requests()).filter(row => row.fixtureResponseMethod === 'thread/items/list');
    assert.ok(responses.length >= 1);
    const bytes = Math.max(...responses.map(row => Number(row.fixtureResponseBytes)));
    assert.ok(bytes > 2 * 1024 * 1024);
    t.diagnostic(`failed command body: 2097152 bytes; physical item-list response: ${bytes} bytes`);
    assert.equal(reader.rows().find(row => row.messageId === 'failed-output-answer')?.text, 'synthetic');
  } finally { await reader.close(); await partner.close(); await f.close(); }
});

test('long turns read failed tool outputs in small physical item pages', async t => {
  const f = await fixture(); f.appServer.env.FAKE_HISTORY_METRICS = 'true';
  const toolCount = 20, bytesPerTool = 64 * 1024;
  const turn = { id: 'many-tools-turn', status: 'completed', startedAt: 1700000000, items: [
    { type: 'userMessage', id: 'many-tools-user', clientId: 'many-tools-source', content: [{ type: 'text', text: 'synthetic' }] },
    ...Array.from({ length: toolCount }, (_, i) => ({ type: 'commandExecution', id: `failed-tool-${i}`, command: 'synthetic', cwd: f.directory, processId: null, source: 'agent', status: 'completed', commandActions: [], aggregatedOutput: 'x'.repeat(bytesPerTool), exitCode: 1, durationMs: 1 })),
    { type: 'agentMessage', id: 'many-tools-answer', text: 'synthetic', phase: 'final_answer' },
  ] };
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns: [turn], next: 10 }));
  const partner = await f.createPartner();
  const reader = await nativeSyncReader(partner);
  try {
    await eventually(async () => ['many-tools-source', 'many-tools-answer'].every(id => reader.rows().some(row => row.messageId === id)));
    const requests = await f.requests();
    const pages = requests.filter(row => row.method === 'thread/items/list');
    const sizes = requests.filter(row => row.fixtureResponseMethod === 'thread/items/list').map(row => Number(row.fixtureResponseBytes));
    assert.ok(pages.length >= 3);
    assert.ok(pages.every(row => (row.params as { limit: number }).limit <= 8));
    assert.ok(sizes.every(size => size < 8 * bytesPerTool + 8192));
    const rows = reader.rows();
    assert.deepEqual(rows.map(row => row.messageId), ['many-tools-source', 'many-tools-answer']);
    assert.equal(rows[1]?.text, 'synthetic');
    t.diagnostic(`failed tool payload: ${toolCount * bytesPerTool} bytes; pages: ${sizes.length}; maximum response: ${Math.max(...sizes)} bytes`);
  } finally { await reader.close(); await partner.close(); await f.close(); }
});

test('background native sync publishes every turn in order with bounded pages', async t => {
  const f = await fixture();
  const turns = Array.from({ length: 105 }, (_, i) => ({ id: `paged-turn-${i}`, status: 'completed', startedAt: 1700000000 + i, items: [
    { type: 'userMessage', id: `paged-user-${i}`, clientId: `paged-source-${i}`, content: [{ type: 'text', text: 'synthetic' }] },
    { type: 'agentMessage', id: `paged-answer-${i}`, text: 'synthetic', phase: 'final_answer' },
  ] }));
  await writeFile(f.appServer.env.FAKE_SERVER_STATE!, JSON.stringify({ threadId: 'thread-fake', turns, next: 200 }));
  const partner = await f.createPartner();
  const reader = await nativeSyncReader(partner);
  try {
    await eventually(async () => reader.rows().length === 210, 30_000);
    assert.deepEqual(reader.rows().map(row => row.messageId), turns.flatMap((_, i) => [`paged-source-${i}`, `paged-answer-${i}`]));
    const requests = await f.requests();
    const allTurnPages = requests.filter(row => row.method === 'thread/turns/list');
    const itemPages = requests.filter(row => row.method === 'thread/items/list');
    assert.ok(allTurnPages.length > 0 && itemPages.length > 0);
    assert.ok(allTurnPages.every(row => (row.params as { limit: number }).limit <= 1));
    assert.ok(itemPages.every(row => (row.params as { limit: number }).limit <= 8));
    t.diagnostic(`native turn pages: ${allTurnPages.length}; item pages: ${itemPages.length}`);
  } finally { await reader.close(); await partner.close(); await f.close(); }
});

test('a failed initial history page preserves the existing image catalogue', async () => {
  const f = await fixture();
  f.appServer.env.FAKE_HISTORY_ERROR = 'synthetic failure';
  const paths = partnerPaths(f.workspace);
  await mkdir(paths.managedRoot, { recursive: true });
  const prior = JSON.stringify([{ id: 'a'.repeat(64), filename: 'fixture.png', path: join(f.directory, 'fixture.png'), mediaType: 'image/png', created: 1, origin: 'human', available: true }]);
  await writeFile(paths.conversationImages, prior);
  try {
    await assert.rejects(f.createPartner());
    const { readPhotoPage } = await import('../runtime/photo-index.ts');
    const page = await readPhotoPage(paths.database);
    assert.deepEqual(page.images.map(({ id, filename, path, mediaType, created, origin }) => ({ id, filename, path, mediaType, created, origin })),
      [{ id: 'a'.repeat(64), filename: 'fixture.png', path: join(f.directory, 'fixture.png'), mediaType: 'image/png', created: 1, origin: 'human' }]);
  } finally { await f.close(); }
});

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

const root = process.env.FAKE_SERVER_ROOT;
const statePath = process.env.FAKE_SERVER_STATE;
const requestLog = process.env.FAKE_SERVER_REQUESTS;
const controlPath = process.env.FAKE_SERVER_CONTROL;
const nativeRoot = join(root, 'native-images');
const pngCreated = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=', 'base64');
const pngEdited = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');

function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}
function upsertTurnItem(items, item, positions) {
  const id = typeof item.id === 'string' && item.id ? item.id : undefined;
  const index = id === undefined ? -1 : positions ? (positions.get(id) ?? -1) : items.findIndex(value => value.id === id);
  if (index < 0) {
    if (id !== undefined) positions?.set(id, items.length);
    items.push(item);
  } else items[index] = item;
}
function save() { writeFileSync(statePath + '.next', JSON.stringify(state)); renameSync(statePath + '.next', statePath); }
let client;
function send(value) {
  if (client) client.send(JSON.stringify(value));
  else process.stdout.write(`${JSON.stringify(value)}\n`);
  if (value.method === 'item/tool/call') {
    state.toolCalls = (state.toolCalls ?? 0) + 1;
    save();
  }
}
function log(value) { if (requestLog) appendFileSync(requestLog, `${JSON.stringify(value)}\n`); }
function control() { return controlPath ? readJson(controlPath, {}) : {}; }
function textOf(input) {
  return (Array.isArray(input) ? input : []).filter((item) => item.type === 'text').map((item) => item.text).join(' ');
}
function userItem(input, clientId) {
  return { type: 'userMessage', id: `user-${clientId}`, clientId, content: input };
}
function nowSeconds() { return Math.floor(Date.now() / 1000); }
function selectTier(p) {
  if (p.config?.['features.fast_mode'] !== undefined) state.fastModeEnabled = p.config['features.fast_mode'];
  if (process.env.FAKE_TIER_ERROR === 'true') rpcError(-32603, 'fixture tier unavailable');
  state.serviceTier = process.env.FAKE_SELECTED_TIER !== undefined
    ? JSON.parse(process.env.FAKE_SELECTED_TIER)
    : p.config?.['features.fast_mode'] === false ? null : p.serviceTier ?? state.serviceTier ?? null;
  save();
  return state.serviceTier;
}
function threadRecord(cwd, model) {
  const timestamp = nowSeconds();
  return {
    id: state.threadId,
    cliVersion: '0.177.4',
    createdAt: timestamp,
    updatedAt: timestamp,
    recencyAt: null,
    cwd,
    ephemeral: false,
    model: model ?? null,
    modelProvider: 'fixture',
    historyMode: process.env.FAKE_HISTORY_MODE ?? 'paginated',
    preview: '',
    projectId: null,
    sessionId: 'session-fake',
    source: 'appServer',
    status: { type: 'idle' },
    path: state.rolloutPath ?? join(root, 'thread-fake.jsonl'),
    extra: null,
    forkedFromId: null,
    parentThreadId: null,
    reasoningEffort: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: null,
    threadSource: null,
    turns: [],
  };
}

function loadRollout(path) {
  const lines = readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const meta = lines.find((line) => line.type === 'session_meta')?.payload;
  if (!meta?.id) rpcError(-32602, 'rollout lacks session metadata');
  state.threadId = meta.id;
  state.rolloutPath = path;
  const turns = [];
  let active;
  let modelHistory = [];
  for (const line of lines) {
    if (line.type === 'compacted') { modelHistory = line.payload.replacement_history ?? []; continue; }
    if (line.type === 'response_item') modelHistory.push(line.payload);
    if (line.type !== 'event_msg') continue;
    const event = line.payload;
    if (event.type === 'task_started') { active = { id: event.turn_id, status: 'inProgress', items: [], startedAt: event.started_at ?? null, completedAt: null, error: null }; turns.push(active); }
    else if (event.type === 'item_completed' && active) {
      if (event.item.type === 'UserMessage') upsertTurnItem(active.items, { type: 'userMessage', id: event.item.id, clientId: event.item.client_id,
        content: event.item.content.map(part => part.type === 'local_image' ? { ...part, type: 'localImage' } : part) });
      else if (event.item.type === 'AgentMessage') upsertTurnItem(active.items, { type: 'agentMessage', id: event.item.id, text: event.item.content.map((part) => part.text).join(''), phase: event.item.phase });
      else if (event.item.type === 'ContextCompaction') upsertTurnItem(active.items, { type: 'contextCompaction', id: event.item.id });
    }
    else if (event.type === 'task_complete' && active) { active.status = 'completed'; active.completedAt = event.completed_at ?? null; active = undefined; }
  }
  state.turns = turns;
  state.importedHistory = modelHistory;
  runImportedStartupHook();
  save();
}

// The real pinned Codex runtime runs the startup SessionStart hook for a
// history-based thread/resume (the history route is a forked startup). Keep
// that observable bootstrap boundary in the test-owned fake so import tests
// also exercise ordinary CFL resume rather than a second local injector.
function runImportedStartupHook() {
  const command = process.env.FAKE_HOOK_COMMAND;
  if (!command) return;
  const result = spawnSync('/bin/sh', ['-c', command], {
    input: JSON.stringify({ source: 'startup' }) + '\n',
    encoding: 'utf8',
  });
  if (result.status !== 0) rpcError(-32603, result.stderr || `fixture startup hook exited ${result.status}`);
  state.hookRuns = (state.hookRuns ?? 0) + 1;
  state.hookOutputs = [...(state.hookOutputs ?? []), result.stdout];
  save();
}

function page(values, params) {
  const descending = params.sortDirection === 'desc';
  let indices = values.map((_, index) => index);
  if (descending) indices.reverse();
  if (params.cursor) {
    let anchor, inclusive;
    if (typeof params.cursor === 'object') {
      if (!params.turnId || params.cursor.type !== 'item' || typeof params.cursor.itemId !== 'string' || !params.cursor.itemId) throw new Error('Invalid fake item anchor');
      anchor = values.findIndex(value => value.item?.id === params.cursor.itemId);
      if (anchor < 0) throw new Error('Fake item anchor is outside the turn');
      inclusive = false;
    } else {
      const match = /^item:(\d+):(inclusive|exclusive)$/u.exec(params.cursor);
      if (!match) throw new Error('Invalid fake item cursor');
      anchor = Number(match[1]); inclusive = match[2] === 'inclusive';
    }
    indices = indices.filter(index => descending ? (inclusive ? index <= anchor : index < anchor) : (inclusive ? index >= anchor : index > anchor));
  }
  const limit = Number.isInteger(params.limit) && params.limit > 0 ? params.limit : indices.length || 1;
  const chosen = indices.slice(0, limit);
  return { data: chosen.map(index => values[index]),
    nextCursor: indices.length > chosen.length ? `item:${chosen.at(-1)}:exclusive` : null,
    backwardsCursor: chosen.length ? `item:${chosen[0]}:inclusive` : null };
}

// Like the native cursor, this identifies an ordinal and whether to include
// the anchor; it is independent of the direction of a later request.
function turnPage(values, params) {
  const descending = params.sortDirection === 'desc';
  let indices = values.map((_, index) => index);
  if (descending) indices.reverse();
  if (params.cursor) {
    const match = /^turn:(\d+):(inclusive|exclusive)$/u.exec(params.cursor);
    if (!match) throw new Error('Invalid fake turn cursor');
    const anchor = Number(match[1]), inclusive = match[2] === 'inclusive';
    indices = indices.filter(index => descending ? (inclusive ? index <= anchor : index < anchor) : (inclusive ? index >= anchor : index > anchor));
  }
  const limit = Number.isInteger(params.limit) && params.limit > 0 ? params.limit : indices.length || 1;
  const chosen = indices.slice(0, limit);
  return { data: chosen.map(index => values[index]),
    nextCursor: indices.length > chosen.length ? `turn:${chosen.at(-1)}:exclusive` : null,
    backwardsCursor: chosen.length ? `turn:${chosen[0]}:inclusive` : null };
}

function brokenHydrationPage(values, params, fault) {
  if (!values.length) throw new Error('Hydration fault fixture requires history');
  if (!params.cursor) return { data: values.slice(0, 1), nextCursor: '1', backwardsCursor: '0' };
  if (fault.endsWith('empty')) return { data: [], nextCursor: '2', backwardsCursor: null };
  return { data: values.slice(0, 1), nextCursor: params.cursor === '1' ? '2' : '1', backwardsCursor: '0' };
}

function turnView(turn, itemsView) {
  const view = itemsView === 'notLoaded' || itemsView === 'summary' || itemsView === 'full' ? itemsView : 'summary';
  if (view === 'notLoaded') {
    const { items, ...metadata } = turn;
    return { ...metadata, items: [], itemsView: view };
  }
  if (view === 'summary') {
    const firstUser = turn.items.findIndex(item => item.type === 'userMessage');
    const finalAnswer = turn.items.findLastIndex(item => item.type === 'agentMessage' && item.phase === 'final_answer');
    return { ...turn, items: [...new Set([firstUser, finalAnswer])].filter(index => index >= 0).sort((a, b) => a - b).map(index => turn.items[index]), itemsView: view };
  }
  return { ...turn, items: [...turn.items], itemsView: view };
}

const state = readJson(statePath, { threadId: 'thread-fake', next: 1, turns: [], active: null, trusted: false });
state.threadId ??= 'thread-fake';
// Fixture state represents one rollout. Materialize duplicate completions as
// native SQLite does: retain the first position and replace the item snapshot.
for (const turn of state.turns) {
  const items = [], positions = new Map();
  for (const item of turn.items) upsertTurnItem(items, item, positions);
  turn.items = items;
}
const serverRequests = new Map();

function createNativeImage(kind, number) {
  const path = join(nativeRoot, `${kind}-${number}.png`);
  if (!existsSync(path)) {
    mkdirSync(nativeRoot, { recursive: true });
    const png = kind === 'edited' ? pngEdited : pngCreated;
    const size = Number(process.env.FAKE_GENERATED_IMAGE_BYTES ?? png.length);
    writeFileSync(path, Buffer.concat([png, Buffer.alloc(Math.max(0, size - png.length))]), { mode: 0o600 });
  }
  return path;
}

async function waitForTool(id) {
  return new Promise((resolve) => serverRequests.set(id, resolve));
}

async function runTurn(turn) {
  if (process.env.FAKE_STREAM_FIXTURE === 'true') {
    const item = { type: 'agentMessage', id: `answer-${state.next++}`, text: '', phase: 'final_answer', memoryCitation: null, delivery: null, questions: null };
    const startedAtMs = Date.now();
    turn.items.push(item); state.streamingItem = item.id; state.streamingStartedAtMs = startedAtMs; save();
    send({ method: 'item/started', params: { threadId: state.threadId, turnId: turn.id, startedAtMs, item } });
    return;
  }
  if (process.env.FAKE_CHAT_PHASE_FIXTURE === 'true') {
    const commentary = { type: 'agentMessage', id: `commentary-${state.next++}`, text: 'unfinished commentary', phase: 'commentary', memoryCitation: null, delivery: null, questions: null };
    state.fixtureIncompleteItems = [...(state.fixtureIncompleteItems ?? []), commentary.id];
    turn.items.push(commentary); save();
    send({ method: 'item/started', params: { threadId: state.threadId, turnId: turn.id, startedAtMs: Date.now(), item: commentary } });
    while (control().chatPhase === 'partial' && state.active === turn.id) await new Promise(resolve => setTimeout(resolve, 15));
    if (state.active !== turn.id) return;
    commentary.text = 'completed commentary'; state.fixtureIncompleteItems = state.fixtureIncompleteItems.filter(id => id !== commentary.id); save();
    send({ method: 'item/completed', params: { threadId: state.threadId, turnId: turn.id, completedAtMs: Date.now(), item: commentary } });
    const image = { type: 'imageGeneration', id: `failed-image-${state.next++}`, status: 'failed', revisedPrompt: 'fixture image', result: '', failure: null, savedPath: null };
    turn.items.push(image); save();
    send({ method: 'item/completed', params: { threadId: state.threadId, turnId: turn.id, completedAtMs: Date.now(), item: image } });
    const answer = { ...commentary, id: `answer-${state.next++}`, text: 'unfinished final answer', phase: 'final_answer' };
    state.fixtureIncompleteItems.push(answer.id); turn.items.push(answer); save();
    send({ method: 'item/started', params: { threadId: state.threadId, turnId: turn.id, startedAtMs: Date.now(), item: answer } });
    while (control().chatPhase === 'message-completed' && state.active === turn.id) await new Promise(resolve => setTimeout(resolve, 15));
    if (state.active !== turn.id) return;
    if (control().chatPhase === 'fail') {
      turn.status = 'failed'; turn.error = { message: 'fixture failed after commentary' };
    } else {
      answer.text = 'completed final answer'; state.fixtureIncompleteItems = state.fixtureIncompleteItems.filter(id => id !== answer.id); save();
      send({ method: 'item/completed', params: { threadId: state.threadId, turnId: turn.id, completedAtMs: Date.now(), item: answer } });
      turn.status = 'completed';
    }
    turn.completedAt = nowSeconds(); state.active = null; save();
    send({ method: 'turn/completed', params: { threadId: state.threadId, turn } });
    return;
  }
  const wait = () => {
    if (control().hold) return setTimeout(wait, 15);
    const text = textOf(turn.items.filter((item) => item.type === 'userMessage').flatMap((item) => item.content ?? []));
    if (process.env.FAKE_EARLY_TOOL === 'true' && text.includes('relationship tool')) void completeTurn();
    else setTimeout(() => void completeTurn(), 0);
  };
  const completeTurn = async () => {
    if (state.active !== turn.id || turn.status !== 'inProgress') return;
    const input = turn.items.filter((item) => item.type === 'userMessage').flatMap((item) => item.content ?? []);
    const text = textOf(input);
    if (process.env.FAKE_FINAL_MERGED_CONFLICT === 'true') {
      const source = turn.items.find((item) => item.type === 'userMessage');
      if (typeof source?.clientId === 'string' && source.clientId.startsWith('merged:')) {
        source.content = [{ type: 'text', text: 'final conflicting snapshot' }];
      }
    }
    if (process.env.FAKE_TRANSIENT_MESSAGE_CONFLICT === 'true') {
      const source = turn.items.find((item) => item.type === 'userMessage');
      if (source) {
        // Model an in-progress event snapshot that disagrees with the locally
        // admitted body while persisted official turn history remains correct.
        send({ method: 'item/completed', params: {
          threadId: state.threadId,
          turnId: turn.id,
          completedAtMs: Date.now(),
          item: { ...source, content: [{ type: 'text', text: 'transient conflicting snapshot' }] },
        } });
      }
    }
    const items = [];
    if (text.includes('generate image') || text.includes('edit image') || text.includes('/image')) {
      const itemId = `image-item-${state.next++}`;
      const kind = text.includes('edit') ? 'edited' : 'created';
      const savedPath = text.includes('missing image') ? join(nativeRoot, 'missing.png') : createNativeImage(kind, state.next);
      const image = { type: 'imageGeneration', id: itemId, status: 'completed', revisedPrompt: `${kind} fixture image`, result: '', failure: null, savedPath };
      items.push(image);
      send({ method: 'item/started', params: { threadId: state.threadId, turnId: turn.id, startedAtMs: Date.now(), item: { ...image, status: 'in_progress' } } });
      turn.items.push(image);
      send({ method: 'item/completed', params: { threadId: state.threadId, turnId: turn.id, completedAtMs: Date.now(), item: image } });
    }
    if (text.includes('send sticker') && process.env.FAKE_STICKER_RESULT) {
      const result = { content: [{ type: 'text', text: process.env.FAKE_STICKER_RESULT }, ...(process.env.FAKE_STICKER_IMAGE ? [{ type: 'image', mimeType: 'image/jpeg', data: process.env.FAKE_STICKER_IMAGE }] : [])] };
      for (const [tool, status] of [['other_tool', 'completed'], ['send_sticker', 'failed'], ['send_sticker', 'completed']]) {
        const item = { type: 'mcpToolCall', id: `sticker-${state.next++}`, server: 'companion', tool, arguments: {}, status, result };
        turn.items.push(item); send({ method: 'item/completed', params: { threadId: state.threadId, turnId: turn.id, completedAtMs: Date.now(), item } });
      }
    }
    if (text.includes('send voice')) {
      const count = Number(process.env.FAKE_VOICE_COUNT ?? 1);
      if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error('Invalid fake voice count');
      mkdirSync(join(root, 'workspace', '.lamplit', 'audio'), { recursive: true });
      for (let index = 0; index < count; index++) {
        const audioId = count === 1 || process.env.FAKE_VOICE_DUPLICATE === 'true' ? 'a'.repeat(64) : (index + 1).toString(16).padStart(64, '0');
        writeFileSync(join(root, 'workspace', '.lamplit', 'audio', `${audioId}.mp3`), 'ID3');
        const title = process.env.FAKE_VOICE_TITLES && JSON.parse(process.env.FAKE_VOICE_TITLES)[index];
        const content = { type: 'text', text: JSON.stringify({ kind: 'voice', audioId, title }) };
        const voice = { type: 'mcpToolCall', id: `voice-${state.next++}`, server: 'companion', tool: 'send_voice', arguments: process.env.FAKE_VOICE_TITLES ? { title: 'private-argument' } : {}, status: 'completed', result: { content: process.env.FAKE_VOICE_DUPLICATE === 'true' ? [content, content] : [content] } };
        turn.items.push(voice); send({ method: 'item/completed', params: { threadId: state.threadId, turnId: turn.id, completedAtMs: Date.now(), item: voice } });
      }
      while (control().holdVoiceFinal) await new Promise(resolve => setTimeout(resolve, 15));
    }
    const answer = { type: 'agentMessage', id: `answer-${state.next++}`, text: control().completedText ?? (items.length ? `已完成${text.includes('edit') ? '编辑' : '创作'}。` : `fixture reply ${state.next}`), phase: 'final_answer', memoryCitation: null, delivery: null, questions: null };
    turn.items.push(answer);
    send({ method: 'item/completed', params: { threadId: state.threadId, turnId: turn.id, completedAtMs: Date.now(), item: answer } });
    send({ method: 'thread/tokenUsage/updated', params: { threadId: state.threadId, turnId: turn.id, tokenUsage: { total: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: state.next * 10 }, last: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: state.next * 10 }, modelContextWindow: 200000 } } });
    turn.status = 'completed';
    turn.completedAt = nowSeconds();
    state.active = null;
    save();
    send({ method: 'turn/completed', params: { threadId: state.threadId, turn } });
  };
  wait();
}

function startTurn(input, clientUserMessageId) {
  if (process.env.FAKE_IMAGES_FIXTURE === 'true') log({ fixtureExecution: true, operationId: clientUserMessageId, originals: (input ?? []).filter(item => item.type === 'localImage').map(item => ({ path: item.path, base64: readFileSync(item.path).toString('base64') })) });
  const turn = { id: `turn-${state.next++}`, items: [userItem(input, clientUserMessageId)], itemsView: 'full', status: 'inProgress', error: null, startedAt: nowSeconds(), completedAt: null };
  state.turns.push(turn);
  state.active = turn.id;
  save();
  send({ method: 'turn/started', params: { threadId: state.threadId, turn: process.env.FAKE_SUMMARY_START === 'true' ? turnView(turn, 'summary') : turn } });
  void runTurn(turn);
  return turn;
}

function rpcError(code, message, data) {
  const error = new Error(message);
  error.code = code;
  if (data !== undefined) error.data = data;
  throw error;
}

function steerTurn(params) {
  if (process.env.FAKE_IMAGES_FIXTURE === 'true' && control().mode === 'uncertain') rpcError(-32603, 'fixture ambiguous delivery');
  if (process.env.FAKE_IMAGES_FIXTURE === 'true' && ['unconsumed', 'rejected'].includes(control().mode)) rpcError(-32600, 'fixture explicitly rejected steering input before acceptance');
  const turn = state.turns.find((candidate) => candidate.id === state.active);
  if (!turn) rpcError(-32600, 'no active turn to steer');
  const noActiveCount = Number(process.env.FAKE_NO_ACTIVE_STEER_COUNT ?? 0);
  if (noActiveCount > 0) {
    process.env.FAKE_NO_ACTIVE_STEER_COUNT = String(noActiveCount - 1);
    turn.status = 'completed';
    turn.completedAt = nowSeconds();
    state.active = null;
    save();
    send({ method: 'turn/completed', params: { threadId: state.threadId, turn } });
    rpcError(-32600, 'no active turn to steer');
  }
  const mismatchCount = Number(process.env.FAKE_STEER_MISMATCH_COUNT ?? 0);
  if (mismatchCount > 0) {
    process.env.FAKE_STEER_MISMATCH_COUNT = String(mismatchCount - 1);
    rpcError(-32600, `expected active turn id \`stale-turn\` but found \`${turn.id}\``);
  }
  if (turn.id !== params.expectedTurnId) rpcError(-32600, `expected active turn id \`${params.expectedTurnId}\` but found \`${turn.id}\``);
  const rejectCount = Number(process.env.FAKE_REJECT_STEER_COUNT ?? 0);
  if (process.env.FAKE_REJECT_STEER === 'true' || rejectCount > 0) {
    if (rejectCount > 0) process.env.FAKE_REJECT_STEER_COUNT = String(rejectCount - 1);
    const turnKind = process.env.FAKE_REJECT_STEER_KIND === 'compact' ? 'compact' : 'review';
    rpcError(-32600, `cannot steer a ${turnKind} turn`, {
      message: `cannot steer a ${turnKind} turn`,
      codexErrorInfo: { activeTurnNotSteerable: { turnKind } },
      additionalDetails: null,
    });
  }
  if (process.env.FAKE_IMAGES_FIXTURE === 'true') log({ fixtureExecution: true, operationId: params.clientUserMessageId, originals: (params.input ?? []).filter(item => item.type === 'localImage').map(item => ({ path: item.path, base64: readFileSync(item.path).toString('base64') })) });
  const item = userItem(params.input, params.clientUserMessageId);
  turn.items.push(item);
  save();
  if (process.env.FAKE_DELAY_STEER_ITEM !== 'true') {
    if (process.env.FAKE_TIMELINE_USER_START === 'true') send({ method: 'item/started', params: { threadId: state.threadId, turnId: turn.id, startedAtMs: Date.now(), item } });
    send({ method: 'item/completed', params: { threadId: state.threadId, turnId: turn.id, completedAtMs: Date.now(), item } });
  }
  return { turnId: turn.id };
}

async function compact() {
  log({ fixtureCompactExecution: true });
  const turn = { id: `compact-${state.next++}`, items: [], itemsView: 'full', status: 'inProgress', error: null, startedAt: nowSeconds(), completedAt: null };
  state.turns.push(turn);
  state.active = turn.id;
  save();
  while (control().holdCompactStart) await new Promise(resolve => setTimeout(resolve, 15));
  send({ method: 'turn/started', params: { threadId: state.threadId, turn } });
  const item = { type: 'contextCompaction', id: `context-${state.next++}` };
  send({ method: 'item/started', params: { threadId: state.threadId, turnId: turn.id, startedAtMs: Date.now(), item } });
  if (process.env.FAKE_COMPACT_DELAY_MS) await new Promise(resolve => setTimeout(resolve, Number(process.env.FAKE_COMPACT_DELAY_MS)));
  while (control().holdCompact && turn.status === 'inProgress') await new Promise(resolve => setTimeout(resolve, 15));
  if (turn.status !== 'inProgress') return;
  if (process.env.FAKE_COMPACT_STATUS || control().compactFailed) {
    turn.status = process.env.FAKE_COMPACT_STATUS ?? 'failed';
    turn.completedAt = nowSeconds();
    turn.error = turn.status === 'failed' ? { message: 'fixture compaction failed', codexErrorInfo: null, additionalDetails: null } : null;
    state.active = null;
    save();
    send({ method: 'turn/completed', params: { threadId: state.threadId, turn } });
    return;
  }
  send({ method: 'item/completed', params: { threadId: state.threadId, turnId: turn.id, completedAtMs: Date.now(), item } });
  if (process.env.FAKE_QUIET_COMPACT !== 'true') send({ method: 'thread/tokenUsage/updated', params: { threadId: state.threadId, turnId: turn.id, tokenUsage: { total: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 }, last: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 }, modelContextWindow: 200000 } } });
  turn.status = 'completed';
  turn.completedAt = nowSeconds();
  state.active = null;
  save();
  send({ method: 'turn/completed', params: { threadId: state.threadId, turn } });
}

async function handle(request) {
  while (control().holdMethods?.includes(request.method)) await new Promise(resolve => setTimeout(resolve, 10));
  while (request.method === 'thread/turns/list' && request.params?.limit === 1 && request.params?.cursor && control().holdTurnCursor === request.params.cursor) await new Promise(resolve => setTimeout(resolve, 10));
  if (process.env.FAKE_HOLD_METHOD === request.method) await new Promise(() => {});
  if (process.env.FAKE_MALFORMED_METHOD === request.method) return { malformed: true };
  const p = request.params ?? {};
  switch (request.method) {
    case 'initialize': {
      const response = { userAgent: `fixture/${process.env.FAKE_SERVER_VERSION ?? '0.177.4'}`, codexHome: root, platformFamily: 'unix', platformOs: 'linux' };
      if (process.env.FAKE_EXIT_AFTER_INITIALIZE === 'true') setTimeout(() => process.exit(42), 0);
      return response;
    }
    case 'initialized': return undefined;
    case 'model/list': {
      if (control().modelListError) rpcError(-32603, 'fixture catalog unavailable');
      const ids = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-6.1-terra'];
      const names = ['GPT-6.3-Astra', 'GPT-6.2-Sol', 'GPT-6.1-Sol', 'GPT-5.6-Sol', 'GPT-6.1 Terra'];
      const models = ids.map((id, index) => ({ id, model: id, upgrade: null, upgradeInfo: null, availabilityNux: null, displayName: names[index], description: '', hidden: false,
        supportedReasoningEfforts: (id === 'gpt-6.1-terra' ? ['low', 'medium'] : ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']).map(reasoningEffort => ({ reasoningEffort, description: '' })),
        defaultReasoningEffort: index < 2 ? 'low' : 'medium', inputModalities: ['text'], supportsPersonality: false, multiAgentVersion: null,
        additionalSpeedTiers: [], serviceTiers: [], defaultServiceTier: null, availableAccessPrograms: null, isDefault: id === 'gpt-6.1-sol' })).filter(model => !process.env.FAKE_MODEL_IDS || process.env.FAKE_MODEL_IDS.split(',').includes(model.id));
      const offset = Number(p.cursor ?? 0);
      return { data: models.slice(offset, offset + 2), nextCursor: offset + 2 < models.length ? String(offset + 2) : null };
    }
    case 'modelProvider/capabilities/read': return { namespaceTools: true, imageGeneration: process.env.FAKE_IMAGE_CAPABILITY !== 'false', webSearch: true };
    case 'config/mcpServer/reload': return {};
    case 'mcpServerStatus/list': {
      if (p.threadId !== state.threadId) rpcError(-32602, 'MCP status requires the current thread');
      const defaultStatus = ['companion'].map((name) => ({ name, runtimeStatus: 'connected', pluginId: null, serverInfo: null, tools: {}, toolsError: null, resources: [], resourceTemplates: [], authStatus: 'notLoggedIn' }));
      const configured = process.env.FAKE_MCP_STATUS_PAGES ? JSON.parse(process.env.FAKE_MCP_STATUS_PAGES) : [defaultStatus];
      state.mcpStatusObservations ??= 0;
      const observations = Array.isArray(configured[0]?.[0]) ? configured : [configured];
      const pages = observations[Math.min(state.mcpStatusObservations, observations.length - 1)] ?? [defaultStatus];
      const index = Number(p.cursor ?? 0);
      if (index === 0) { state.mcpStatusObservations += 1; save(); }
      return { data: pages[index] ?? [], nextCursor: index + 1 < pages.length ? String(index + 1) : null };
    }
    case 'hooks/list': return { data: [{
      cwd: p.cwds?.[0] ?? process.cwd(),
      hooks: [{ eventName: 'sessionStart', handlerType: 'command', command: process.env.FAKE_HOOK_COMMAND, async: false,
        matcher: 'startup|compact', additionalContextLimit: 0, sourcePath: process.env.FAKE_CONFIG_PATH,
        source: 'project', key: 'fixture-hook', currentHash: 'sha256:fixture', trustStatus: state.trusted ? 'trusted' : 'untrusted',
        displayOrder: 0, enabled: true, isManaged: false, timeoutSec: 10, statusMessage: null, pluginId: null }],
      errors: [], warnings: [],
    }] };
    case 'config/batchWrite': state.trusted = true; save(); return { filePath: process.env.FAKE_CONFIG_PATH, status: 'ok', version: 'fixture-1', overriddenMetadata: null };
    case 'thread/start': {
      state.effectiveEffort = process.env.FAKE_BASELINE_EFFORT ?? null;
      if (process.env.FAKE_STREAM_FIXTURE !== 'true') state.threadId = 'thread-fake';
      save(); return { thread: threadRecord(p.cwd, p.model), model: p.model, modelProvider: 'fixture', serviceTier: selectTier(p), cwd: p.cwd, runtimeWorkspaceRoots: [], instructionSources: [], approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'dangerFullAccess' }, activePermissionProfile: null, reasoningEffort: process.env.FAKE_BASELINE_EFFORT ?? null, multiAgentMode: 'explicitRequestOnly' };
    }
    case 'thread/resume': {
      state.effectiveEffort = process.env.FAKE_BASELINE_EFFORT ?? null;
      if (process.env.FAKE_RESUME_ACTIVE === 'true' && state.active) {
        const active = state.turns.find(turn => turn.id === state.active);
        if (active) void runTurn(active);
      }
      if (typeof p.path === 'string' && p.path) loadRollout(p.path);
      if (control().missingRollout) rpcError(-32600, `no rollout found for thread id ${String(p.threadId ?? '')}`);
      if (control().failResume) rpcError(-32603, 'fixture resume rejected');
      if (Array.isArray(p.history)) {
        if (!p.history.length) rpcError(-32602, 'history must contain at least one item');
        state.importedHistory = p.history;
        state.historyResumeCount = (state.historyResumeCount ?? 0) + 1;
        runImportedStartupHook();
        save();
      }
      return { thread: threadRecord(p.cwd, p.model), model: p.model, modelProvider: 'fixture', serviceTier: selectTier(p), cwd: p.cwd, runtimeWorkspaceRoots: [], instructionSources: [], approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'dangerFullAccess' }, activePermissionProfile: null, reasoningEffort: process.env.FAKE_BASELINE_EFFORT ?? null, multiAgentMode: 'explicitRequestOnly' };
    }
    case 'thread/read': {
      const hidden = control().hiddenHistoryClientIds ?? [];
      const turns = state.turns.map(turn => ({ ...turnView(turn, 'full'), items: turn.items.filter(item => !hidden.includes(item.clientId)) }));
      return { thread: { ...threadRecord(process.cwd()), ...(control().historyReadWrongThread ? { id: 'wrong-thread' } : {}), turns } };
    }
    case 'thread/turns/list': {
      if (control().historyHideHydrationTurns && p.limit === 100) return { data: [], nextCursor: null, backwardsCursor: null };
      if (process.env.FAKE_HISTORY_ERROR) {
        const error = new Error(process.env.FAKE_HISTORY_ERROR);
        error.code = process.env.FAKE_HISTORY_ERROR_CODE ? Number(process.env.FAKE_HISTORY_ERROR_CODE) : -32603;
        throw error;
      }
      const fault = control().historyHydrationFault;
      const hidden = control().historyHydrationHideClientIds ?? [];
      const turns = state.turns.map((turn) => turnView({ ...turn, items: turn.items.filter(item => !hidden.includes(item.clientId)) }, fault?.startsWith('items-') ? 'summary' : p.itemsView));
      if (p.itemsView === 'summary' && control().historySummaryNoUser) for (const turn of turns) turn.items = turn.items.filter(item => item.type !== 'userMessage');
      if (p.itemsView === 'summary' && control().historySummaryMismatch) for (const turn of turns) turn.items = turn.items.map(item => item.type === 'userMessage' ? { ...item, content: [{ type: 'text', text: 'mismatch' }] } : item);
      if (fault?.startsWith('turns-')) return brokenHydrationPage(turns, p, fault);
      const result = turnPage(turns, p);
      const bytes = Number(process.env.FAKE_FULL_HISTORY_OUTPUT_BYTES ?? 0);
      if (bytes && !p.cursor && p.itemsView === 'full' && result.data.length) {
        const turn = result.data[0];
        turn.items.push({ type: 'functionCallOutput', id: 'fixture-large-output', name: 'fixture', namespace: null, output: 'x'.repeat(bytes) });
      }
      return result;
    }
    case 'thread/items/list': {
      if (control().historyItemsError || control().command?.historyItemsError) rpcError(-32603, 'fixture history read failure');
      if (control().historyItemsEmptyPage) return { data: [], nextCursor: '1', backwardsCursor: null };
      if (control().historyItemsRepeatedCursor) return { data: [{ turnId: 'cursor-turn', item: userItem([{ type: 'text', text: 'unrelated' }], 'unrelated') }], nextCursor: '1', backwardsCursor: null };
      const turns = p.turnId ? state.turns.filter((turn) => turn.id === p.turnId) : state.turns;
      const hidden = control().hiddenHistoryClientIds ?? [];
      const overrides = control().historyContentOverrides ?? {};
      const textOverrides = control().historyItemTextOverrides ?? {};
      const items = turns.flatMap((turn) => turn.items.filter(item => !hidden.includes(item.clientId) && !(state.fixtureIncompleteItems ?? []).includes(item.id)).map((item) => ({ turnId: turn.id, item: Object.hasOwn(overrides, item.clientId) ? { ...item, content: overrides[item.clientId] } : Object.hasOwn(textOverrides, item.id) ? { ...item, text: textOverrides[item.id] } : item })));
      const bytes = Number(process.env.FAKE_HISTORY_COMMAND_OUTPUT_BYTES ?? 0);
      if (p.turnId && bytes && turns.length) items.push({ turnId: p.turnId, item: { type: 'commandExecution', id: 'fixture-command', command: 'synthetic', cwd: root, processId: null, source: 'agent', status: 'completed', commandActions: [], aggregatedOutput: 'x'.repeat(bytes), exitCode: process.env.FAKE_FAILED_COMMAND_OUTPUT ? 1 : 0, durationMs: 1 } });
      if (!p.turnId) {
        const fillerOutput = Number(control().historyFillerOutputBytes ?? 0);
        const output = fillerOutput ? 'x'.repeat(fillerOutput) : undefined;
        for (let i = 0; i < (control().historyFillerItems ?? 0); i++) items.push({ turnId: 'filler-turn', item: output === undefined
          ? { type: 'agentMessage', id: `filler-${i}`, text: 'x', phase: 'final_answer' }
          : { type: 'functionCallOutput', id: `filler-${i}`, name: 'fixture', namespace: null, output } });
      }
      const fault = control().historyHydrationFault;
      if (p.turnId && fault?.startsWith('items-')) return brokenHydrationPage(items, p, fault);
      const result = page(items, p);
      if (p.turnId && p.deferOutput) result.data = result.data.map(entry => {
        const item = entry.item;
        if (p.deferOutput.commandExecution && item.type === 'commandExecution' && item.status === 'completed' && item.exitCode === 0 && item.aggregatedOutput) return { ...entry, item: { ...item, aggregatedOutput: null }, outputDeferred: true };
        if (p.deferOutput.mcpToolCall && item.type === 'mcpToolCall' && item.status === 'completed' && item.server !== 'codex_app' && !item.error && !item.appContext && !item.mcpAppUi && !item.mcpAppResourceUri && item.result && !item.result.structuredContent && !item.result._meta && Array.isArray(item.result.content) && item.result.content.length && item.result.content.every(part => part.type === 'text' && part.text)) return { ...entry, item: { ...item, result: { ...item.result, content: [] } }, outputDeferred: true };
        return entry;
      });
      return result;
    }
    case 'thread/items/read': {
      const hidden = control().hiddenHistoryClientIds ?? [];
      const overrides = control().historyContentOverrides ?? {};
      const textOverrides = control().historyItemTextOverrides ?? {};
      const turn = state.turns.find(value => value.id === p.turnId);
      const data = (turn?.items ?? []).filter(item => p.itemIds.includes(item.id) && !hidden.includes(item.clientId) && !(state.fixtureIncompleteItems ?? []).includes(item.id))
        .map(item => ({ turnId: turn.id, item: Object.hasOwn(overrides, item.clientId) ? { ...item, content: overrides[item.clientId] } : Object.hasOwn(textOverrides, item.id) ? { ...item, text: textOverrides[item.id] } : item, startedAtMs: null, completedAtMs: null }));
      return { data };
    }
    case 'turn/start': {
      if (control().acceptKeetThenDisconnect && typeof p.clientUserMessageId === 'string' && p.clientUserMessageId.startsWith('keet:webhook:')) {
        const turn = { id: `turn-${state.next++}`, items: [userItem(p.input, p.clientUserMessageId)], itemsView: 'full', status: 'completed', error: null, startedAt: nowSeconds(), completedAt: nowSeconds() };
        state.turns.push(turn); state.active = null; save();
        log({ fixtureAcceptedKeetBeforeDisconnect: true });
        process.exit(43);
      }
      if (control().holdUnknownStart) { await new Promise(resolve => setTimeout(resolve, 1500)); rpcError(-32603, 'fixture delayed ambiguous admission'); }
      if (process.env.FAKE_IMAGES_FIXTURE === 'true' && ['unconsumed', 'rejected'].includes(control().mode)) rpcError(-32600, 'fixture explicitly rejected input before acceptance');
      if (process.env.FAKE_IMAGES_FIXTURE === 'true' && control().mode === 'uncertain') rpcError(-32603, 'fixture ambiguous delivery');
      if (control().rejectStart) rpcError(process.env.FAKE_REJECT_START_INVALID === 'true' ? -32600 : -32603, 'fixture turn start temporarily unavailable');
      if (state.active) rpcError(-32600, 'cannot start a turn while another turn is active');
      if (p.serviceTierForTurn === 'priority' && state.fastModeEnabled === false) rpcError(-32600, 'fixture FastMode gate disabled');
      state.turnTiers = [...(state.turnTiers ?? []), { threadId: p.threadId, serviceTier: p.serviceTierForTurn ?? p.serviceTier ?? state.serviceTier ?? 'default' }];
      state.effectiveEffort = p.effort ?? state.effectiveEffort ?? process.env.FAKE_BASELINE_EFFORT ?? (['gpt-6.3-astra', 'gpt-6.2-sol'].includes(p.model) ? 'low' : 'medium');
      state.turnEfforts = [...(state.turnEfforts ?? []), state.effectiveEffort];
      const turn = startTurn(p.input, p.clientUserMessageId);
      while (control().holdStartResponse) await new Promise(resolve => setTimeout(resolve, 15));
      return { turn: process.env.FAKE_SUMMARY_START === 'true' ? turnView(turn, 'summary') : turn };
    }
    case 'turn/steer': return steerTurn(p);
    case 'turn/interrupt': {
      const active = state.turns.find((candidate) => candidate.id === state.active);
      if (!active) rpcError(-32600, 'no active turn to interrupt');
      if (active.id !== p.turnId) rpcError(-32600, `expected active turn id ${p.turnId} but found ${active.id}`);
      active.status = 'interrupted'; active.error = { message: 'interrupted' }; state.active = null; save(); send({ method: 'turn/completed', params: { threadId: state.threadId, turn: active } });
      return {};
    }
    case 'thread/compact/start':
      if (control().refuseCompact) rpcError(-32600, 'fixture native admission refused');
      void compact();
      while (control().holdCompactReply) await new Promise(resolve => setTimeout(resolve, 15));
      return {};
    default: throw new Error(`fixture does not implement ${request.method}`);
  }
}

// Held official protocol stream. Commands change native items/events, never public DTOs.
if (process.env.FAKE_STREAM_FIXTURE === 'true') {
  let lastCommand;
  setInterval(() => {
    const command = control().command;
    if (!command || command.id === lastCommand) return;
    lastCommand = command.id;
    const turn = state.turns.find(t => t.id === state.active);
    let item = turn?.items.find(i => i.id === state.streamingItem);
    if (command.action === 'event') send(command.notification);
    else if (command.action === 'removeTurn') {
      const index = state.turns.findIndex(candidate => candidate.id === command.turnId);
      if (index < 0) throw new Error('Unknown fixture turn');
      const [removed] = state.turns.splice(index, 1);
      save();
      send({ method: 'turn/completed', params: { threadId: state.threadId, turn: removed } });
    }
    else if (command.action === 'correct') {
      const target = state.turns.find(candidate => candidate.id === command.turnId);
      const index = target?.items.findIndex(candidate => candidate.id === command.item.id) ?? -1;
      if (!target || index < 0) throw new Error('Unknown fixture item');
      upsertTurnItem(target.items, command.item); save();
      send({ method: 'item/completed', params: { threadId: state.threadId, turnId: target.id, completedAtMs: Date.now(), item: command.item } });
    }
    else if (command.action === 'seedItem' && turn) { upsertTurnItem(turn.items, command.item); save(); }
    else if (command.action === 'timeline' && turn) {
      // Paginated native history retains completion, not an uncompleted start.
      for (const entry of command.entries) {
        if (entry.method === 'item/completed') {
          upsertTurnItem(turn.items, entry.item);
          save();
        }
        send({ method: entry.method, params: { threadId: state.threadId, turnId: turn.id, ...(entry.method === 'item/started' ? { startedAtMs: Date.now() } : { completedAtMs: Date.now() }), item: entry.item } });
      }
    }
    else if (turn && item) {
      if (command.action === 'next') {
        send({ method: 'item/completed', params: { threadId: state.threadId, turnId: turn.id, completedAtMs: Date.now(), item } });
        item = { ...item, id: `answer-${state.next++}`, text: '', phase: command.phase ?? null };
        turn.items.push(item); state.streamingItem = item.id;
        send({ method: 'item/started', params: { threadId: state.threadId, turnId: turn.id, startedAtMs: Date.now(), item } });
      } else if (command.action === 'advance' || command.action === 'complete') {
        if (!command.text.startsWith(item.text)) throw new Error('Stream must extend prefix');
        const delta = command.text.slice(item.text.length); item.text = command.text;
        if (delta) send({ method: 'item/agentMessage/delta', params: { threadId: state.threadId, turnId: turn.id, itemId: item.id, delta } });
        if (command.action === 'complete') {
          send({ method: 'item/completed', params: { threadId: state.threadId, turnId: turn.id, completedAtMs: Date.now(), item } });
          turn.status = 'completed'; turn.completedAt = nowSeconds(); state.active = null;
          const completed = process.env.FAKE_TURN_COMPLETED_SUMMARY === 'true'
            ? { ...turn, items: [item], itemsView: 'summary' } : turn;
          if (process.env.FAKE_TURN_COMPLETED_SUMMARY === 'true') log({ fixtureCompletionView: completed.itemsView, fixtureCompletionItems: completed.items.length });
          send({ method: 'turn/completed', params: { threadId: state.threadId, turn: completed } });
        }
      } else if (command.action === 'fail') {
        turn.status = 'failed'; turn.error = { message: 'Test-owned held stream failed' }; turn.completedAt = nowSeconds(); state.active = null;
        send({ method: 'turn/completed', params: { threadId: state.threadId, turn } });
      }
      save();
    }
    writeFileSync(join(root, 'command-done'), command.id);
  }, 10).unref();
}

if (process.env.FAKE_QUIET_COMPACT === 'true') {
  let lastCommand;
  setInterval(() => {
    const command = control().command;
    if (!command || command.id === lastCommand) return;
    lastCommand = command.id;
    if (command.action === 'usage') send({ method: 'thread/tokenUsage/updated', params: { threadId: command.threadId ?? state.threadId, turnId: state.active ?? 'usage', tokenUsage: {
      last: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: command.tokens ?? -1 }, total: { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 9999999 }, modelContextWindow: command.capacity } } });
    else if (command.action === 'auto') void compact();
    else if (command.action === 'busy') {
      const turn = { id: 'busy-turn', status: command.enabled ? 'inProgress' : 'completed', items: [], itemsView: 'full' };
      state.active = command.enabled ? turn.id : null; save();
      send({ method: command.enabled ? 'turn/started' : 'turn/completed', params: { threadId: state.threadId, turn } });
    }
    writeFileSync(join(root, 'command-done'), command.id);
  }, 10).unref();
}

if (process.env.FAKE_IMAGES_FIXTURE === 'true') {
  let lastCommand;
  setInterval(() => {
    const command = control().command;
    if (!command || command.id === lastCommand) return;
    lastCommand = command.id;
    if (command.action === 'complete') {
      const turn = state.turns.find(turn => turn.id === state.active);
      if (turn) {
        mkdirSync(nativeRoot, { recursive: true });
        const savedPath = join(nativeRoot, 'generated.png'); writeFileSync(savedPath, pngCreated);
        turn.items.push({ type: 'agentMessage', id: `image-reply-${state.next++}`, text: '完整图片回复', phase: 'final_answer' }, { type: 'imageGeneration', id: 'generated', status: 'completed', revisedPrompt: 'fixture', result: '', failure: null, savedPath });
        turn.status = 'completed'; turn.completedAt = nowSeconds(); state.active = null; save();
        send({ method: 'turn/completed', params: { threadId: state.threadId, turn } });
      }
    } else if (command.action === 'replyFailure') {
      const turn = state.turns.find(turn => turn.id === state.active);
      if (turn) { turn.status = 'failed'; turn.error = { message: 'Test-owned reply failure' }; turn.completedAt = nowSeconds(); state.active = null; save(); send({ method: 'turn/completed', params: { threadId: state.threadId, turn } }); }
    } else if (command.action === 'history') {
      const turn = state.turns.at(-1);
      for (let i = 0; i < 32; i++) turn.items.push({ type: 'agentMessage', id: `history-${state.next++}`, text: `历史回复 ${i}`, phase: 'final_answer' });
      save(); send({ method: 'turn/completed', params: { threadId: state.threadId, turn } });
    } else if (command.action === 'consume') {
      const inputs = command.inputs;
      for (const input of inputs) {
        const turn = { id: `seed-${state.next++}`, status: 'completed', itemsView: 'full', startedAt: nowSeconds(), completedAt: nowSeconds(), error: null,
          items: [userItem([{ type: 'text', text: input.text }, ...(input.images ?? []).map(image => ({ type: 'localImage', path: image.path }))], input.id)] };
        state.turns.push(turn); save(); send({ method: 'turn/completed', params: { threadId: state.threadId, turn } });
      }
    }
    writeFileSync(join(root, 'command-done'), command.id);
  }, 10).unref();
}

async function receive(line) {
  if (!line.trim()) return;
  const request = JSON.parse(line);
  log(request);
  if (request.id !== undefined && !request.method && serverRequests.has(request.id)) {
    serverRequests.get(request.id)(request.result);
    serverRequests.delete(request.id);
    return;
  }
  if (request.id !== undefined && request.method === 'item/tool/call') return;
  if (request.id === undefined) return;
  try {
    const result = await handle(request);
    if (request.method === 'thread/items/list' && !request.params?.turnId && control().holdGlobalResponses) {
      log({ fixtureResponseReady: request.method });
      while (control().holdGlobalResponses) await new Promise(resolve => setTimeout(resolve, 10));
    }
    if ((process.env.FAKE_HISTORY_COMMAND_OUTPUT_BYTES && request.method === 'thread/items/list') ||
        (process.env.FAKE_HISTORY_METRICS && ['thread/turns/list', 'thread/items/list', 'thread/items/read'].includes(request.method))) {
      log({ fixtureResponseMethod: request.method, fixtureResponseId: request.id, fixtureResponseBytes: Buffer.byteLength(JSON.stringify({ id: request.id, result })) });
    }
    if (process.env.FAKE_DISCONNECT_METHOD === request.method && client) { client.terminate(); return; }
    if (process.env.FAKE_DROP_RESPONSE_METHOD === request.method) return;
    send({ id: request.id, result });
  }
  catch (error) {
    const code = typeof error?.code === 'number' ? error.code : -32603;
    send({ id: request.id, error: { code, message: error instanceof Error ? error.message : String(error), ...(error?.data !== undefined ? { data: error.data } : {}) } });
  }
}
const listen = process.argv[process.argv.indexOf('--listen') + 1];
if (listen?.startsWith('unix://')) {
  const server = createServer();
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', ws => { client = ws; ws.on('message', data => void receive(String(data))); });
  server.listen(listen.slice('unix://'.length), () => {
    if (process.env.FAKE_NO_LISTEN_LOG === 'true') process.stderr.write('private-fixture-stderr\n');
    else process.stderr.write(JSON.stringify({ target: 'codex_app_server_transport::transport::unix_socket', fields: { message: 'app-server control socket listening' } }) + '\n');
  });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, () => {
    if (process.env.FAKE_SERVER_SIGNAL) writeFileSync(process.env.FAKE_SERVER_SIGNAL, signal);
    setTimeout(() => {
      for (const ws of sockets.clients) ws.terminate();
      server.close(() => process.exit(Number(process.env.FAKE_SHUTDOWN_EXIT_CODE ?? 0)));
    }, Number(process.env.FAKE_SHUTDOWN_DELAY_MS ?? 0));
  });
} else {
  const lines = createInterface({ input: process.stdin });
  lines.on('line', line => void receive(line));
}

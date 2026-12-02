import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';
import { boundedSavedCompact, formatBootstrapContext, selectTextRounds, ensureHookDeclaration, writeBootstrapFile } from '../runtime/context-bootstrap.ts';

const hook = fileURLToPath(new URL('../runtime/session-start-hook.mjs', import.meta.url));

function runHook(script: string, contextPath: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, contextPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on('data', (chunk) => output.push(Buffer.from(chunk)));
    child.stderr.on('data', (chunk) => errors.push(Buffer.from(chunk)));
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve(Buffer.concat(output).toString()) : reject(new Error(Buffer.concat(errors).toString() || `hook exited ${code}`)));
    child.stdin.end(input);
  });
}

test('bootstrap keeps the newest ten conversational text rounds without tool/reasoning or image payloads', () => {
  const turns = Array.from({ length: 12 }, (_, index) => ({
    id: `turn-${index}`, status: 'completed', items: [
      { type: 'userMessage', content: [{ type: 'text', text: `user ${index}` }] },
      ...(index === 4 ? [
        { type: 'commandExecution', command: 'secret tool output' },
        { type: 'reasoning', text: 'secret reasoning output' },
      ] : []),
      ...(index === 5 ? [{ type: 'userMessage', content: [{ type: 'localImage', path: '/private/image.png' }] }] : []),
      { type: 'agentMessage', phase: 'final_answer', text: `partner ${index}` },
    ],
  }));
  const rounds = selectTextRounds(turns, 4_000, 10);
  assert.deepEqual(rounds.map((round) => round.user), ['user 2', 'user 3', 'user 4', 'user 5', 'user 6', 'user 7', 'user 8', 'user 9', 'user 10', 'user 11']);
  assert.deepEqual(rounds.map((round) => round.partner), ['partner 2', 'partner 3', 'partner 4', 'partner 5', 'partner 6', 'partner 7', 'partner 8', 'partner 9', 'partner 10', 'partner 11']);
  const formatted = formatBootstrapContext({ mood: 'bright', affinity: 55, signature: 'Mica' }, rounds);
  assert.doesNotMatch(formatted, /secret tool output|secret reasoning output|private\/image/);
});

test('bootstrap stops reading older turns after the newest usable rounds fill the budget', () => {
  let oldReads = 0;
  const old = { id: 'old', status: 'completed', get items() { oldReads++; return []; } };
  const round = (id: string, text: string) => ({ id, status: 'completed', items: [
    { type: 'userMessage', content: [{ type: 'text', text }] },
    { type: 'agentMessage', phase: 'final_answer', text },
  ] });
  const selected = selectTextRounds([old, round('over-budget', 'x'.repeat(200)), { id: 'incomplete', status: 'completed', items: [] }, round('newest', 'latest')], 20, 10);
  assert.deepEqual(selected.map(value => value.turnId), ['newest']);
  assert.equal(oldReads, 0);
  assert.deepEqual(selectTextRounds([round('oversized', 'x'.repeat(200))], 1, 10), []);
});

test('an oversized latest round keeps Unicode-safe recent text from both sides within budget', () => {
  const budget = 80;
  const turn = { id: 'long', status: 'completed', items: [
    { type: 'userMessage', content: [{ type: 'text', text: '旧'.repeat(600) + '用户尾🙂' }] },
    { type: 'agentMessage', phase: 'final_answer', text: '答'.repeat(300) + '回复尾🙂' },
  ] };
  const [round] = selectTextRounds([turn], budget, 10);
  assert.ok(round);
  assert.ok(Buffer.byteLength(`User: ${round.user}\nPartner: ${round.partner}`) <= budget * 3);
  assert.match(round.user, /用户尾🙂$/u); assert.match(round.partner, /回复尾🙂$/u);
  assert.match(round.user, /truncated/i); assert.match(round.partner, /truncated/i);
  assert.equal(round.user.isWellFormed() && round.partner.isWellFormed(), true);
});

test('a clipped whitespace tail keeps meaningful text and preserves partner trim semantics', () => {
  const turn = { status: 'completed', items: [
    { type: 'userMessage', content: [{ type: 'text', text: `human words${' '.repeat(20_000)}` }] },
    { type: 'agentMessage', phase: 'final_answer', text: `actual answer${' '.repeat(20_000)}` },
  ] };
  const [round] = selectTextRounds([turn]);
  assert.ok(round); assert.match(round.user, /human words/);
  assert.equal(round.partner, 'actual answer');
  assert.match(round.user, /truncated/i);
  assert.ok(Buffer.byteLength(`User: ${round.user}\nPartner: ${round.partner}`) <= 12_000);
});

for (const spaces of [7000, 5980]) test(`combined oversize keeps a meaningful user tail before ${spaces} spaces`, () => {
  const turn = { status: 'completed', items: [
    { type: 'userMessage', content: [{ type: 'text', text: `recent human${' '.repeat(spaces)}` }] },
    { type: 'agentMessage', phase: 'final_answer', text: 'p'.repeat(spaces === 7000 ? 7000 : 20_000) },
  ] };
  const [round] = selectTextRounds([turn]);
  assert.ok(round); assert.match(round.user, /recent human/);
  assert.match(round.user, /truncated/i); assert.match(round.partner, /p+$/);
  assert.ok(Buffer.byteLength(`User: ${round.user}\nPartner: ${round.partner}`) <= 12_000);
});

test('fitting multi-item rounds preserve interior whitespace and original order', () => {
  const turn = { status: 'completed', items: [
    { type: 'userMessage', content: [{ type: 'text', text: 'first user  ' }, { type: 'text', text: '  second user' }] },
    { type: 'agentMessage', phase: 'final_answer', text: '  first answer  ' },
    { type: 'agentMessage', phase: 'final_answer', text: '  second answer  ' },
  ] };
  const [round] = selectTextRounds([turn]);
  assert.ok(round);
  assert.equal(round.user, 'first user  \n\n  second user');
  assert.equal(round.partner, 'first answer  \n\n  second answer');
  assert.doesNotMatch(round.user + round.partner, /truncated/i);
});

test('partner leading whitespace is trimmed only when it is at the round boundary', () => {
  const user = { type: 'userMessage', content: [{ type: 'text', text: 'human' }] };
  const latest = { type: 'agentMessage', phase: 'final_answer', text: `${' '.repeat(20_000)}actual answer` };
  const [single] = selectTextRounds([{ status: 'completed', items: [user, latest] }]);
  assert.ok(single); assert.equal(single.partner, 'actual answer'); assert.doesNotMatch(single.partner, /truncated/i);
  const [multiple] = selectTextRounds([{ status: 'completed', items: [user, { type: 'agentMessage', phase: 'final_answer', text: 'earlier' }, latest] }]);
  assert.ok(multiple); assert.match(multiple.partner, /truncated/i); assert.match(multiple.partner, /actual answer$/);
});

test('near-limit multi-round excerpts remain reusable without truncating fitting rounds', () => {
  const turns = [0, 1].map(index => ({ id: `round-${index}`, status: 'completed', items: [
    { type: 'userMessage', content: [{ type: 'text', text: `${index}u${'u'.repeat(2983)}` }] },
    { type: 'agentMessage', phase: 'final_answer', text: `${index}a${'a'.repeat(2983)}` },
  ] }));
  const rounds = selectTextRounds(turns);
  assert.equal(rounds.length, 2);
  assert.ok(rounds.every(round => !/truncated/i.test(round.user + round.partner)));
  const context = formatBootstrapContext(undefined), compact = formatBootstrapContext(undefined, rounds);
  assert.equal(boundedSavedCompact(context, compact), true);
});

test('bootstrap writes only Companion MCP while preserving an operator-provided MCP and hook emits only for startup or compact', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lamplit-bootstrap-test-'));
  try {
    const workspace = join(directory, 'workspace'); const contextPath = join(workspace, '.lamplit', 'context-bootstrap.json');
    await mkdir(join(workspace, '.codex'), { recursive: true });
    await writeFile(join(workspace, '.codex', 'config.toml'), '[mcp_servers.web]\ncommand = "web"\n');
    const declaration = await ensureHookDeclaration(workspace, contextPath);
    const config = await readFile(declaration.configPath, 'utf8');
    assert.match(config, /mcp_servers/); assert.match(config, /startup\\|compact/); assert.match(config, /additionalContextLimit/);
    const servers = (parse(config) as { mcp_servers?: Record<string, Record<string, unknown>> }).mcp_servers;
    assert.deepEqual(Object.keys(servers ?? {}).sort(), ['companion', 'web']);
    assert.equal(servers?.web?.command, 'web');
    assert.equal(servers?.companion?.command, process.execPath);
    const minimalWorkspace = join(directory, 'minimal-workspace');
    const minimal = await ensureHookDeclaration(minimalWorkspace, join(minimalWorkspace, '.lamplit', 'context-bootstrap.json'));
    const minimalConfig = parse(await readFile(minimal.configPath, 'utf8')) as { mcp_servers?: Record<string, unknown> };
    assert.deepEqual(Object.keys(minimalConfig.mcp_servers ?? {}), ['companion']);
    await writeBootstrapFile(contextPath, { startupPending: true, context: '<context>startup</context>', compact: '<context>compact</context>', threadId: 'session-1' });
    const startup = await runHook(hook, contextPath, JSON.stringify({ source: 'startup' }));
    assert.match(startup, /startup/);
    const secondStartup = await runHook(hook, contextPath, JSON.stringify({ source: 'startup' }));
    assert.equal(secondStartup, '');
    const compact = await runHook(hook, contextPath, JSON.stringify({ source: 'compact', session_id: 'session-1' }));
    assert.match(compact, /compact/);
    await writeBootstrapFile(contextPath, { startupPending: false, context: 'stale', compact: 'stale', threadId: 'session-1' }, () => false);
    assert.equal(await runHook(hook, contextPath, JSON.stringify({ source: 'compact', session_id: 'session-1' })), compact);
    for (const input of [{ source: 'compact', session_id: 'session-2' }, { source: 'compact' }]) {
      const fallback = await runHook(hook, contextPath, JSON.stringify(input));
      assert.match(fallback, /<context>startup<\/context>/);
      assert.match(fallback, /AGENTS\.md Session Start/);
      assert.doesNotMatch(fallback, /<context>compact<\/context>/);
    }
    const ordinary = await runHook(hook, contextPath, JSON.stringify({ source: 'resume' }));
    assert.equal(ordinary, '');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('bootstrap consolidates stale CFL hook paths but preserves an operator hook', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lamplit-bootstrap-hooks-test-'));
  try {
    const workspace = join(directory, 'workspace'); const contextPath = join(workspace, '.lamplit', 'context-bootstrap.json');
    await mkdir(join(workspace, '.codex'), { recursive: true });
    const stale = Array.from({ length: 5 }, (_, index) => {
      const command = `${join('/opt/cfl-release', String(index), 'session-start-hook.mjs')} '${contextPath}'`;
      return `[[hooks.SessionStart]]\nmatcher = "startup|compact"\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command)}\nadditionalContextLimit = 0\n`;
    }).join('\n');
    await writeFile(join(workspace, '.codex', 'config.toml'), `${stale}\n[[hooks.SessionStart]]\nmatcher = "startup"\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = "operator-session-start"\n`);
    const declaration = await ensureHookDeclaration(workspace, contextPath);
    await ensureHookDeclaration(workspace, contextPath);
    const config = parse(await readFile(declaration.configPath, 'utf8')) as { hooks?: { SessionStart?: { matcher?: string; hooks?: { command?: string }[] }[] } };
    const groups = config.hooks?.SessionStart ?? [];
    const owned = groups.flatMap((group) => group.hooks?.filter((handler) => handler.command?.includes('session-start-hook.mjs') && handler.command.includes(contextPath)) ?? []);
    assert.equal(owned.length, 1);
    assert.equal(owned[0]?.command, declaration.command);
    assert.equal(groups.some((group) => group.hooks?.some((handler) => handler.command === 'operator-session-start')), true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('Keet overlay refuses an operator-owned name and does not delete it when disabled', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lamplit-keet-overlay-test-'));
  try {
    const workspace = join(directory, 'workspace'); const configPath = join(workspace, '.codex', 'config.toml'); await mkdir(join(workspace, '.codex'), { recursive: true });
    await writeFile(configPath, '[mcp_servers.keet]\ncommand = "operator-keet"\n');
    await assert.rejects(ensureHookDeclaration(workspace, join(workspace, '.lamplit', 'context.json'), undefined, 'http://127.0.0.1:18769'), /belongs to an operator/);
    await ensureHookDeclaration(workspace, join(workspace, '.lamplit', 'context.json'));
    assert.match(await readFile(configPath, 'utf8'), /operator-keet/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

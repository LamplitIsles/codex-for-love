import { mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { CodexAppServerClientOptions } from '@jaminzhou/codex-app-server-client';
import type { Config, Credentials } from '../runtime/config.ts';
import { createPartner, type Partner, type PartnerDependencies } from '../runtime/partner.ts';

const fakeServer = fileURLToPath(new URL('./fake-app-server-entry.mjs', import.meta.url));
const hookScript = fileURLToPath(new URL('../runtime/session-start-hook.mjs', import.meta.url));

type FixtureAppServer = Partial<CodexAppServerClientOptions> & { env: NodeJS.ProcessEnv };

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export async function fixture(directoryRoot?: string) {
  const directory = directoryRoot ? await realpath(directoryRoot) : await mkdtemp(join(tmpdir(), 'lamplit-partner-test-'));
  const workspace = join(directory, 'workspace');
  await mkdir(join(directory, 'assets'), { recursive: true });
  await mkdir(workspace, { recursive: true });
  const persona = join(directory, 'persona.md');
  await writeFile(persona, 'Your name is Mica. This is a fictional test conversation.');
  const requestsPath = join(directory, 'requests.jsonl');
  const controlPath = join(directory, 'control.json');
  const fakeStatePath = join(directory, 'fake-state.json');
  await writeFile(controlPath, '{}', { mode: 0o600 });
  const config: Config = {
    name: 'Mica', prompts: { persona }, state: directory, workspace, port: 3082, listen_host: '127.0.0.1',
    codex: { command: fakeServer, home: join(directory, 'codex-home'), local_compaction: false, context_round_limit: 10 },
    pet: { enabled: false },
  };
  const credentials: Credentials = {};
  const environment: Record<string, string> = {
    FAKE_SERVER_ROOT: directory,
    FAKE_SERVER_STATE: fakeStatePath,
    FAKE_SERVER_REQUESTS: requestsPath,
    FAKE_SERVER_CONTROL: controlPath,
    FAKE_HOOK_COMMAND: `${shellQuote(process.execPath)} ${shellQuote(hookScript)} ${shellQuote(join(workspace, '.lamplit', 'context-bootstrap.json'))}`,
    FAKE_CONFIG_PATH: join(workspace, '.codex', 'config.toml'),
    FAKE_EARLY_TOOL: 'true',
    FAKE_SERVER_ARGS: join(directory, 'fake-server-args.json'),
    FAKE_SERVER_CONTEXT: join(directory, 'fake-server-context.json'),
    FAKE_SERVER_SENTINEL: 'preserved-by-sdk',
    FAKE_SERVER_LIFECYCLE: join(directory, 'fake-server-lifecycle.txt'),
  };
  const appServer: FixtureAppServer = {
    env: environment,
  };
  let partner: Partner | undefined;
  const requests = async () => {
    let text: string;
    try { text = await readFile(requestsPath, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    const lines = text.split('\n');
    // The fake may be appending its final line while this snapshot is read.
    // Ignore that partial line rather than discarding the completed prefix.
    if (!text.endsWith('\n')) lines.pop();
    return lines.filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
  };
  return {
    directory, workspace, config, credentials, appServer, requests,
    async consumed(id: string) {
      try {
        const state = JSON.parse(await readFile(fakeStatePath, 'utf8')) as { turns: Array<{ items: Array<{ type: string; clientId?: string }> }> };
        return state.turns.some(turn => turn.items.some(item => item.type === 'userMessage' && item.clientId === id));
      } catch { return false; } // The fake engine may be in the middle of its test-owned write.
    },
    async createPartner(dependencies: Omit<PartnerDependencies, 'appServer'> = {}) { partner = await createPartner(config, credentials, { ...dependencies, appServer }); return partner; },
    async streamCommand(command: Record<string, unknown>) {
      const id = crypto.randomUUID(), next = `${controlPath}.${id}`;
      await writeFile(next, JSON.stringify({ command: { ...command, id } }), { mode: 0o600 });
      await rename(next, controlPath);
      await eventually(async () => { try { return await readFile(join(directory, 'command-done'), 'utf8') === id; } catch { return false; } });
    },
    async nativeState() { return JSON.parse(await readFile(fakeStatePath, 'utf8')); },
    async chatPhase(value: 'partial' | 'message-completed' | 'finish' | 'fail') {
      // The fake provider must never interpret a truncated control file as Finish.
      const next = `${controlPath}.${crypto.randomUUID()}`;
      await writeFile(next, JSON.stringify({ chatPhase: value }), { mode: 0o600 });
      await rename(next, controlPath);
    },
    holdProvider(value: boolean) { return writeFile(controlPath, JSON.stringify({ hold: value }), { mode: 0o600 }); },
    async holdStartAndProvider(holdStartResponse: boolean, hold: boolean) {
      const next = `${controlPath}.${crypto.randomUUID()}`;
      await writeFile(next, JSON.stringify({ holdStartResponse, hold }), { mode: 0o600 });
      await rename(next, controlPath);
    },
    rejectStart(value: boolean) { return writeFile(controlPath, JSON.stringify({ rejectStart: value }), { mode: 0o600 }); },
    async holdCompaction(value: boolean, holdStart = false) {
      const next = `${controlPath}.${crypto.randomUUID()}`;
      await writeFile(next, JSON.stringify({ holdCompact: value, holdCompactStart: holdStart }), { mode: 0o600 });
      await rename(next, controlPath);
    },
    holdVoiceFinal(value: boolean) { return writeFile(controlPath, JSON.stringify({ holdVoiceFinal: value }), { mode: 0o600 }); },
    missingRollout(value: boolean) { return writeFile(controlPath, JSON.stringify({ missingRollout: value }), { mode: 0o600 }); },
    async enableLocalCompaction() {
      const executable = join(directory, 'codex.mjs');
      await writeFile(executable, `#!/usr/bin/env node\nimport ${JSON.stringify(pathToFileURL(fakeServer).href)};\n`, { mode: 0o755 });
      config.codex.command = executable;
      config.codex.local_compaction = true;
    },
    async close() { try { await partner?.close(); } finally { await rm(directory, { recursive: true, force: true }); } },
  };
}

export async function eventually(check: () => Promise<boolean>, timeoutMs = 10_000) {
  const until = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() > until) throw new Error('Timed out waiting for observable state');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

import { open } from 'node:fs/promises';
import { closeSync, constants, fstatSync, openSync, readlinkSync, readSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';
import { parse } from 'smol-toml';
import { z } from 'zod';
import { openMigratedVault } from './migrated-vault.ts';

/** The app-server protocol contract tested by this application. */
export const SUPPORTED_CODEX_VERSION = '0.177.4';
export const DEFAULT_CODEX_MODEL = 'gpt-6.3-astra';
export const DEFAULT_CONTEXT_ROUND_LIMIT = 10;
const ttsSchema = z.object({ provider: z.enum(['minimax', 'alibaba', 'bytedance', 'elevenlabs']), voice: z.string().min(1), speed: z.number().finite().min(0.5).max(2).optional() }).strict().superRefine((tts, context) => {
  if (tts.provider === 'alibaba' && tts.speed !== undefined) context.addIssue({ code: 'custom', path: ['speed'], message: 'Alibaba TTS speed is unavailable on the configured non-realtime API' });
  if (tts.provider === 'elevenlabs' && tts.speed !== undefined) context.addIssue({ code: 'custom', path: ['speed'], message: 'ElevenLabs v4 TTS speed is unavailable' });
});
const keetNames = z.array(z.string().min(1).refine(value => Array.from(value).length <= 512 && value.trim() === value && !/[\r\n\u2028\u2029]/u.test(value), 'Name must be nonempty, trimmed, at most 512 characters and on one line')).max(32).refine(values => new Set(values).size === values.length, 'Names must be unique');

const schema = z.object({
  name: z.string().min(1),
  prompts: z.object({
    persona: z.string().min(1),
    companion: z.string().refine(value => value.trim().length > 0, 'Prompt path must not be empty').optional(),
    compaction: z.string().refine(value => value.trim().length > 0, 'Prompt path must not be empty').optional(),
  }).strict(),
  state: z.string().default('./state'),
  workspace: z.string().optional(),
  frontend: z.union([z.literal('latest'), z.string().regex(/^[a-f0-9]{40}$/u, 'Frontend must be latest or a full lowercase commit SHA')]).optional(),
  avatars: z.object({
    companion: z.string().min(1),
    user: z.string().min(1),
  }).strict().optional(),
  backgrounds: z.object({
    landscape: z.string().min(1),
    portrait: z.string().min(1),
  }).strict().optional(),
  port: z.number().int().min(1024).max(65535).default(3082),
  origin: z.string().refine(value => {
    try {
      const url = new URL(value);
      return value === url.origin && !url.username && !url.password && !isIP(url.hostname.replace(/^\[|\]$/gu, ''))
        && (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost'));
    } catch { return false; }
  }, 'Origin must be a canonical HTTPS hostname origin or http://localhost:PORT').optional(),
  listen_host: z.string().refine((value) => isIP(value) === 4, 'Listen host must be an IPv4 address').default('127.0.0.1'),
  codex: z.object({
    // Accepted only to discard legacy Partner settings; workspace preference owns both.
    model: z.unknown().optional(),
    fast: z.unknown().optional(),
    command: z.string().min(1).default('codex-app-server'),
    home: z.string().min(1).optional(),
    socket_path: z.string().min(1).optional(),
    local_compaction: z.boolean().default(true),
    context_round_limit: z.number().int().min(0).default(DEFAULT_CONTEXT_ROUND_LIMIT),
  }).strict().transform(({ model: _model, fast: _fast, ...codex }) => codex).default({ command: 'codex-app-server', local_compaction: true, context_round_limit: DEFAULT_CONTEXT_ROUND_LIMIT }),
  speech: z.object({
    // Retired whole-audio endpoint: accept any legacy value, then discard it.
    endpoint: z.unknown().optional(),
    tts: ttsSchema.optional(),
  }).strict().transform(({ endpoint: _endpoint, ...speech }) => speech).optional(),
  keet: z.object({
    endpoint: z.string().min(1).optional(),
    trusted_groups: keetNames.optional(),
    trigger_aliases: keetNames.optional(),
  }).strict().optional(),
  post: z.object({ endpoint: z.string().min(1), agent_id: z.string().min(1).max(256) }).strict().optional(),
  manuscripts: z.object({ offline_sources: z.array(z.string()).optional() }).strict().optional(),
  pet: z.object({ enabled: z.boolean().default(false) }).strict().default({ enabled: false }),
}).strict().superRefine((config, context) => {
  if (config.prompts.compaction && !config.codex.local_compaction) {
    context.addIssue({ code: 'custom', path: ['prompts', 'compaction'], message: 'Compaction prompt requires codex.local_compaction = true' });
  }
});

export type Config = z.infer<typeof schema> & { configPath?: string; configTarget?: string | null };

// Keep relative settings anchored to the supplied TOML path. On the Linux
// manuscript host bind protection to the file actually opened through it.
function configTarget(fd: number) {
  return new TextDecoder('utf8', { fatal: true }).decode(readlinkSync(`/proc/self/fd/${fd}`, { encoding: 'buffer' }));
}

async function readConfig(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error('Configuration unavailable');
    const bytes = await file.readFile();
    // Other config consumers need only the bytes. Keep a missing binding
    // explicit so manuscript access can reject an unverifiable target.
    let target: string | null = null;
    if (process.platform === 'linux') {
      try { target = configTarget(file.fd); } catch { /* manuscript verification unavailable */ }
    }
    return { bytes, target };
  } finally { await file.close(); }
}

export async function loadConfig(path: string): Promise<Config> {
  let snapshot;
  try { snapshot = await readConfig(path); }
  catch { throw new Error('Partner configuration unavailable'); }
  return parseConfig(path, snapshot.bytes, snapshot.target);
}

function parseConfig(path: string, bytes: Buffer, target: string | null): Config {
  // TOML diagnostics may include the entire offending line. Never propagate it.
  let raw;
  try { raw = parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new Error('Invalid Partner TOML'); }
  const result = schema.safeParse(raw);
  if (!result.success) {
    if (result.error.issues.some(issue => issue.path[0] === 'manuscripts')) throw new Error('Invalid manuscripts configuration');
    throw result.error;
  }
  const config = result.data;
  const base = dirname(resolve(path));
  return {
    ...config,
    configPath: resolve(path),
    configTarget: target,
    state: resolve(base, config.state),
    prompts: {
      persona: resolve(base, config.prompts.persona),
      companion: config.prompts.companion ? resolve(base, config.prompts.companion) : undefined,
      compaction: config.prompts.compaction ? resolve(base, config.prompts.compaction) : undefined,
    },
    workspace: resolve(base, config.workspace ?? `${config.state}/workspace`),
    avatars: config.avatars ? {
      companion: resolve(base, config.avatars.companion),
      user: resolve(base, config.avatars.user),
    } : undefined,
    backgrounds: config.backgrounds ? {
      landscape: resolve(base, config.backgrounds.landscape),
      portrait: resolve(base, config.backgrounds.portrait),
    } : undefined,
    codex: {
      ...config.codex,
      home: config.codex.home ? resolve(base, config.codex.home) : undefined,
      socket_path: config.codex.socket_path ? resolve(base, config.codex.socket_path) : undefined,
    },
    post: config.post ? { ...config.post, endpoint: postEndpoint(config.post.endpoint) } : undefined,
    keet: config.keet ? {
      ...(config.keet.endpoint ? { endpoint: keetEndpoint(config.keet.endpoint) } : {}),
      trusted_groups: config.keet.trusted_groups ?? [],
      trigger_aliases: config.keet.trigger_aliases ?? [],
    } : undefined,
  };
}

// Reparse only the TOML. Do not reload credentials, launch services or
// transfer a new workspace's grants to the running Partner.
export function manuscriptAccess(config: Config) {
  const { configPath, workspace } = config;
  if (!configPath || !workspace) return undefined;
  const privatePaths = (value: Config) => [
    value.state, dirname(configPath), value.configTarget && dirname(value.configTarget), value.configTarget,
    value.codex.home, value.prompts.persona, value.prompts.companion,
    value.prompts.compaction, value.codex.socket_path,
  ].filter((path): path is string => !!path);
  return { workspace, state: config.state, async sources() {
    const { bytes, target } = await readConfig(configPath);
    const fresh = parseConfig(configPath, bytes, target);
    if (fresh.workspace !== workspace || fresh.state !== config.state) throw new Error('Workspace changed');
    // Re-reading the current target cannot recover the startup binding.
    const targetUnavailable = !config.configTarget || !target;
    return {
      targetUnavailable,
      privatePaths: [...new Set([...privatePaths(config), ...privatePaths(fresh)])],
      paths: fresh.manuscripts?.offline_sources ?? [],
      current: () => !targetUnavailable && unchanged(configPath, bytes, target),
    };
  } };
}

// Last, synchronous delivery check. Timestamp and inode alone can repeat
// during a fast edit. Read at most the length of the approved snapshot.
function unchanged(path: string, bytes: Buffer, target: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size !== bytes.length || configTarget(fd) !== target) return false;
    const now = Buffer.alloc(bytes.length);
    return readSync(fd, now) === bytes.length && now.equals(bytes);
  } finally { closeSync(fd); }
}

function keetEndpoint(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Keet endpoint must be a loopback http URL'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) throw new Error('Keet endpoint must be a bare http://127.0.0.1:PORT URL');
  return url.origin;
}

export function postEndpoint(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Post endpoint must be an origin'); }
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)))
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Post requires loopback HTTP or HTTPS origin without credentials');
  return url.origin;
}

/** Alibaba TTS uses speech; ByteDance TTS keeps its separate secret. */
export const credentialSchema = z.object({ speech: z.string().min(1).optional(), tts: z.string().min(1).optional(), keet: z.string().min(1).optional(), keet_receiver: z.string().min(1).optional(), post: z.string().min(1).optional(), post_receiver: z.string().min(1).optional() }).strict();
export type Credentials = z.infer<typeof credentialSchema>;

export async function loadCredentials(state: string): Promise<Credentials> {
  const vault = await openMigratedVault(state);
  try {
    let stored: Record<string, unknown> = {};
    try {
      const file = await open(resolve(state, 'credentials.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 65536 || (process.getuid && info.uid !== process.getuid())) throw new Error('Credentials unavailable');
        stored = JSON.parse(await file.readFile('utf8'));
      } finally { await file.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Credentials unavailable');
    }
    const result = credentialSchema.safeParse(stored);
    if (!result.success) throw new Error('Credentials unavailable');
    const parsed = result.data;
    // A retired writer must not silently reintroduce plaintext after migration.
    if (parsed.speech !== undefined || parsed.tts !== undefined) throw new Error('Credentials unavailable');
    return vault.transaction(tx => {
      const speech = tx.get('cli.speech'), tts = tx.get('cli.tts');
      return { ...parsed, ...(speech === undefined ? {} : { speech }), ...(tts === undefined ? {} : { tts }) };
    });
  } finally { vault.close(); }
}

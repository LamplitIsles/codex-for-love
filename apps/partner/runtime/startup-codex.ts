import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { acquirePrivateFileLock } from './private-file-lock.ts';
import { packageToken, runFrontendCommand } from './startup-frontend.ts';

const release = 'v0.177.4-cfl.1';
const digest = '40e0c0a62478fd5d1d24a6fc5e22d09f78f1aa7af2f8685b3fb95e17fd3813f7';
const files: Record<string, string> = {
  'bin/codex-app-server': '07d4ddb4d1c6d6ec44683140303bb4d5f62e11c651c8aa53f3c99a7605e15f90',
  'bin/codex-code-mode-host': '474a5207b4124f527318bf391460727269e56a9654238f412009926824e62052',
  'licenses/LICENSE': 'd17f227e4df5da1600391338865ce0f3055211760a36688f816941d58232d8dc',
  'licenses/NOTICE': '9d71575ecfd9a843fc1677b0efb08053c6ba9fd686a0de1a6f5382fd3c220915',
  'provenance.json': '4dd11846089284c535faef4590f7b974bbc2c0587926cf02db8fc2658ec255c8',
};
type Pin = { release: string; version: string; digest: string; files: Record<string, string> };
const pin: Pin = { release, version: '0.177.4', digest, files };
const downloadSeconds = 900;
const processTimeoutMs = (downloadSeconds + 5) * 1000;
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
async function hashFile(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
async function verify(directory: string, expected: Pin) {
  const root = await lstat(directory);
  if (!root.isDirectory() || (process.getuid && root.uid !== process.getuid()) || (root.mode & 0o077)) throw new Error('Invalid Codex cache directory');
  const found: string[] = [];
  async function walk(relative = ''): Promise<void> {
    for (const name of await readdir(join(directory, relative))) {
      const path = relative ? `${relative}/${name}` : name;
      const info = await lstat(join(directory, path));
      if (info.isDirectory()) { if (path !== 'bin' && path !== 'licenses') throw new Error(`Unexpected cache directory ${path}`); await walk(path); }
      else if (info.isFile()) {
        if (!Object.hasOwn(expected.files, path) || (path.startsWith('bin/') && (info.mode & 0o100) === 0) || await hashFile(join(directory, path)) !== expected.files[path]) throw new Error(`Invalid cached Codex file ${path}`);
        found.push(path);
      } else throw new Error(`Unexpected cache entry ${path}`);
    }
  }
  await walk();
  if (found.length !== Object.keys(expected.files).length) throw new Error('Incomplete Codex cache');
  const provenance = JSON.parse(await readFile(join(directory, 'provenance.json'), 'utf8')) as { release?: string; upstream_tag?: string; target?: string };
  if (provenance.release !== expected.release || provenance.upstream_tag !== `rust-v${expected.version}` || provenance.target !== 'x86_64-unknown-linux-musl') throw new Error('Codex release provenance mismatch');
}
async function extract(archive: Buffer, destination: string, expected: Pin) {
  if (sha(archive) !== expected.digest) throw new Error('Codex archive SHA-256 mismatch');
  const data = gunzipSync(archive, { maxOutputLength: 512 * 1024 * 1024 });
  let offset = 0, ended = false;
  const seen = new Set<string>();
  const field = (block: Buffer, start: number, length: number) => block.subarray(start, start + length).toString('utf8').replace(/\0.*$/su, '');
  const octal = (value: string) => { const s = value.trim(); if (!/^[0-7]*$/u.test(s)) throw new Error('Invalid Codex archive number'); return s ? parseInt(s, 8) : 0; };
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512); offset += 512;
    if (header.every(b => b === 0)) { ended = true; break; }
    let checksum = 0; for (let i = 0; i < 512; i++) checksum += i >= 148 && i < 156 ? 32 : header[i]!;
    if (checksum !== octal(field(header, 148, 8))) throw new Error('Invalid Codex archive checksum');
    const size = octal(field(header, 124, 12));
    if (!Number.isSafeInteger(size) || offset + size > data.length) throw new Error('Truncated Codex archive');
    const content = data.subarray(offset, offset + size); offset += Math.ceil(size / 512) * 512;
    const prefix = field(header, 345, 155), name = field(header, 0, 100);
    const path = prefix ? `${prefix}/${name}` : name;
    if (!Object.hasOwn(expected.files, path) || seen.has(path) || !['0', '\0'].includes(String.fromCharCode(header[156]!))) throw new Error(`Unexpected Codex archive entry ${path}`);
    if (sha(content) !== expected.files[path]) throw new Error(`Invalid Codex archive file ${path}`);
    seen.add(path); await mkdir(dirname(join(destination, path)), { recursive: true, mode: 0o700 });
    await writeFile(join(destination, path), content, { flag: 'wx', mode: path.startsWith('bin/') ? 0o700 : 0o600 });
  }
  if (!ended || data.subarray(offset).some(byte => byte !== 0) || seen.size !== Object.keys(expected.files).length) throw new Error('Incomplete or unexpected Codex archive content');
}

async function downloadPackage(url: string, archive: string, stage: string, npmrc?: string) {
  const token = await packageToken(npmrc);
  let status: string;
  try {
    status = await runFrontendCommand('curl', [
      '--disable', '--config', '-', '--silent', '--show-error', '--proto', '=https',
      '--connect-timeout', '30', '--speed-limit', '1024', '--speed-time', '60',
      '--max-time', String(downloadSeconds), '--max-filesize', '268435456', '--output', archive, '--write-out', '%{http_code}', url,
    ], stage, stage, processTimeoutMs, `header = "Authorization: token ${token}"\n`);
  } catch {
    throw new Error('Codex package request failed. Check network and package access.');
  }
  if (status !== '200') throw new Error(`Codex package request returned HTTP ${/^\d{3}$/u.test(status) ? status : 'invalid status'}`);
}

/** Pin and download overrides are test seams; packaged startup uses the fixed release. */
export async function prepareCodex(options: { cache?: string; pin?: Pin; npmrc?: string; download?: (url: string, archive: string, stage: string) => Promise<void> } = {}): Promise<string> {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error(`Unsupported Codex platform ${process.platform}-${process.arch}; only Linux x64 is available`);
  const selected = options.pin ?? pin;
  if (!/^v[0-9A-Za-z.-]+$/u.test(selected.release)) throw new Error('Invalid Codex release');
  const cache = options.cache ?? join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'lamplitisles/codex-for-love/codex');
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const cacheInfo = await lstat(cache);
  if (!cacheInfo.isDirectory() || (process.getuid && cacheInfo.uid !== process.getuid()) || (cacheInfo.mode & 0o077)) throw new Error('Codex cache must be a private directory owned by the current user');
  let lock: Awaited<ReturnType<typeof acquirePrivateFileLock>> = null;
  // A concurrent startup may hold this lock for the full download and extraction.
  const deadline = performance.now() + processTimeoutMs + 60_000;
  while (!lock && performance.now() < deadline) {
    lock = await acquirePrivateFileLock(join(cache, '.lock'));
    if (!lock) await new Promise(resolve => setTimeout(resolve, 500));
  }
  if (!lock) throw new Error('Timed out waiting for Codex cache lock');
  const candidate = join(cache, selected.release);
  let stage: string | undefined;
  try {
    try { await verify(candidate, selected); return candidate; } catch { /* Missing or corrupt cache is replaced only under the lock. */ }
    stage = await mkdtemp(join(cache, '.stage-'));
    const archive = join(stage, 'release.tar.gz');
    const url = `https://code.sfang.space/api/packages/LamplitIsles/generic/codex-build/${selected.release}/codex-linux-x64-musl.tar.gz`;
    if (options.download) await options.download(url, archive, stage);
    else await downloadPackage(url, archive, stage, options.npmrc);
    const info = await lstat(archive);
    if (!info.isFile() || info.size > 268435456) throw new Error('Codex archive exceeds size limit');
    const built = join(stage, 'candidate'); await mkdir(built, { mode: 0o700 });
    await extract(await readFile(archive), built, selected); await verify(built, selected);
    await rm(candidate, { recursive: true, force: true }); await rename(built, candidate);
    return candidate;
  } catch (error) { throw new Error(`Codex ${selected.release} preparation failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
  finally { if (stage) await rm(stage, { recursive: true, force: true }); await lock.close(); }
}

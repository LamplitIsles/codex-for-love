import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { lstat, mkdir, readFile, readdir, readlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { S2Config } from '@livestore/sync-s2/s2-proxy-helpers';

export async function privateChatSyncDirectory(path: string) {
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid()) || (info.mode & 0o077)) throw new Error('Chat sync directory is not private');
}

async function ownsListener(pid: number, port: number): Promise<boolean> {
  try {
    const links = await Promise.all((await readdir(`/proc/${pid}/fd`)).map(name => readlink(`/proc/${pid}/fd/${name}`).catch(() => '')));
    const inodes = new Set(links.flatMap(link => /^socket:\[(\d+)\]$/u.exec(link)?.[1] ?? []));
    const entries = (await readFile('/proc/net/tcp', 'utf8')).trim().split('\n').slice(1);
    const endpoint = `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`;
    return entries.some(line => { const fields = line.trim().split(/\s+/u); return fields[1] === endpoint && fields[3] === '0A' && inodes.has(fields[9]!); });
  } catch { return false; }
}

/** The binary is an explicit packaged path, or a test-owned injected path. */
export async function startS2Lite(state: string, binary: string, options: { sha256?: string; onExit?: () => void } = {}) {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !isAbsolute(binary)) throw new Error('S2 Lite requires a Linux x64 executable path');
  if (options.sha256) {
    const actual = createHash('sha256').update(await readFile(binary)).digest('hex');
    if (actual !== options.sha256) throw new Error('S2 Lite executable checksum mismatch');
  }
  const root = join(state, 'chat-sync'), data = join(root, 's2');
  await privateChatSyncDirectory(root); await privateChatSyncDirectory(data);
  const reservation = createServer();
  await new Promise<void>((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = reservation.address();
  if (!address || typeof address === 'string') throw new Error('S2 Lite port unavailable');
  const port = address.port;
  await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  const child = spawn(binary, ['lite', '--port', String(port), '--bind-address', '127.0.0.1', '--local-root', data, '--no-cors', '--no-dashboard'], {
    env: { RUST_LOG: 'warn' }, stdio: ['ignore', 'ignore', 'ignore'],
  });
  let closing = false, failed = false;
  child.once('error', () => { failed = true; if (!closing) options.onExit?.(); });
  child.once('exit', () => { failed = true; if (!closing) options.onExit?.(); });
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
  const stop = async () => {
    if (!closing) { closing = true; if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); }
    await Promise.race([exited, delay(5000, undefined, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
  };
  try {
    const end = Date.now() + 15000;
    while (Date.now() < end && !failed) {
      if (child.pid && await ownsListener(child.pid, port)) {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
          if (response.ok && !failed && await ownsListener(child.pid, port)) {
            const base = `http://127.0.0.1:${port}/v1`;
            const config: S2Config = { basin: 'cfl-chat', token: 'unused', lite: true, accountBase: base, basinBase: base };
            return { config, stop, alive: () => !failed && !closing };
          }
        } catch { /* wait for this child to become ready */ }
      }
      await delay(50);
    }
    throw new Error('S2 Lite child did not become ready');
  } catch (error) { await stop(); throw error; }
}

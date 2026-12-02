import { createHash, randomBytes } from 'node:crypto';
import { open, readdir, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { acquirePrivateFileLock, privateFileIdentity, unlockPrivateFileLock } from './private-file-lock.ts';

export type MediaKind = 'voice' | 'file';
export function voiceMessageId(resultId: string, itemId: string, audioId: string): string {
  return `voice:${createHash('sha256').update(JSON.stringify([resultId, itemId, audioId])).digest('hex')}`;
}
export function mediaKey(): string { return randomBytes(32).toString('hex'); }
const lockPath = (path: string, generation: string) => join(dirname(path), `conversation-media-${generation}.lock`);
/** The caller holds the stable writer lock, so no generation owner is live. */
async function cleanupMediaLocks(path: string): Promise<void> {
  for (const name of await readdir(dirname(path))) {
    if (!/^conversation-media-[a-f0-9]{32}\.lock$/u.test(name)) continue;
    const candidate = join(dirname(path), name);
    let file: Awaited<ReturnType<typeof open>> | undefined;
    try {
      file = await open(candidate, constants.O_RDWR | constants.O_NOFOLLOW);
      if (await privateFileIdentity(candidate, file)) await unlink(candidate);
    } catch { /* Cleanup is best effort; readers still require a live lock. */ }
    finally { await file?.close().catch(() => undefined); }
  }
}
export async function createMediaPublisher(path: string) {
  // The stable lock serializes publishers across shutdown/startup. It is never
  // unlinked: replacing its inode would permit two independent owners.
  const writerPath = join(dirname(path), 'conversation-media-writer.lock');
  const writer = await acquirePrivateFileLock(writerPath);
  if (!writer) throw new Error('Another media publisher is active');
  try {
    if (!await privateFileIdentity(writerPath, writer)) throw new Error('Invalid media writer lock');
    await cleanupMediaLocks(path).catch(() => undefined);
  } catch (error) { await writer.close().catch(() => undefined); throw error; }
  const generation = randomBytes(16).toString('hex'), lock = lockPath(path, generation);
  let created: Awaited<ReturnType<typeof open>>;
  try { created = await open(lock, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600); }
  catch (error) { await writer.close().catch(() => undefined); throw error; }
  let held: Awaited<ReturnType<typeof acquirePrivateFileLock>> = null;
  try {
    held = await acquirePrivateFileLock(lock, { existing: true });
    const original = await created.stat(), current = held && await held.stat();
    if (!held || !current || original.dev !== current.dev || original.ino !== current.ino || !await privateFileIdentity(lock, held)) throw new Error('Media lock unavailable');
  } catch (error) {
    await held?.close().catch(() => undefined);
    if (await privateFileIdentity(lock, created).catch(() => undefined)) await unlink(lock).catch(() => undefined);
    await writer.close().catch(() => undefined);
    throw error;
  } finally { await created.close().catch(() => undefined); }
  const owner = held;
  let revoked = false, closed = false;
  async function revoke() {
    if (revoked) return;
    revoked = true;
    // Unlock first so readers fail closed even when removing the pathname or
    // closing the descriptor subsequently encounters a filesystem error.
    await unlockPrivateFileLock(owner).catch(() => undefined);
    try {
      if (await privateFileIdentity(lock, owner).catch(() => undefined)) await unlink(lock).catch(() => undefined);
    } finally { await owner.close(); }
  }
  return {
    generation,
    async assertOwned() {
      if (revoked || closed || !await privateFileIdentity(lock, owner) || !await privateFileIdentity(writerPath, writer)) throw new Error('Media publisher unavailable');
    },
    assertActive() { if (revoked || closed) throw new Error('Media publisher unavailable'); },
    revoke,
    async close() {
      if (closed) return;
      closed = true;
      try { await revoke(); } finally { await writer.close(); }
    },
  };
}

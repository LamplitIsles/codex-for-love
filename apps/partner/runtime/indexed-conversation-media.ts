import { createHmac, timingSafeEqual } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { readMediaIndexPage, readMediaIndexView, mediaIndexIdentity, type MediaIndexEntry } from './media-index.ts';
import { privateFileLockHeld } from './private-file-lock.ts';
import { ownerId } from './auth.ts';
import type { MediaKind } from './conversation-media.ts';

const cursorSchema = z.tuple([z.string(), z.enum(['voice', 'file']), z.number().int().nonnegative(), z.string()]);
const markerSchema = z.object({ threadId: z.string().min(1) }).passthrough();
const fileSchema = z.object({ name: z.string(), media_type: z.string(), size: z.number().int().nonnegative(), path: z.string() });

/** Read only a published page and its exact file records, then recheck the view after filesystem probes. */
export async function readIndexedMediaPage(database: string, markerPath: string, expectedSession: string | undefined, kind: MediaKind, cursor?: string, includeVoiceTitles = false): Promise<{ items: unknown[]; nextCursor: string | null }> {
  const marker = await readFile(markerPath, 'utf8');
  const sessionId = markerSchema.parse(JSON.parse(marker)).threadId;
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const select = () => {
      db.exec('BEGIN');
      try {
        const view = readMediaIndexView(db, 'live');
        if (!view || view.kind !== 'live' || view.sessionId !== sessionId || (expectedSession !== undefined && expectedSession !== sessionId)
          || !/^[a-f0-9]{32}$/u.test(view.generation) || !/^[a-f0-9]{64}$/u.test(view.cursorKey)) throw new Error('Wrong or unavailable session');
        const sign = (payload: string) => createHmac('sha256', Buffer.from(view.cursorKey, 'hex')).update(payload).digest();
        let after: { createdAt: number; identity: string } | undefined;
        if (cursor) {
          const [payload, signature, extra] = cursor.split('.');
          if (!payload || !signature || extra || cursor.length > 4096) throw new Error('Invalid cursor');
          const actual = Buffer.from(signature, 'base64url'), expected = sign(payload);
          if (actual.toString('base64url') !== signature || Buffer.from(payload, 'base64url').toString('base64url') !== payload
            || actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error('Invalid cursor');
          const decoded = cursorSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString()));
          if (decoded[0] !== sessionId || decoded[1] !== kind) throw new Error('Invalid cursor scope');
          after = { createdAt: decoded[2], identity: decoded[3] };
        }
        const entries = readMediaIndexPage(db, view.collectionId, kind, 31, after, includeVoiceTitles);
        const lookup = db.prepare('SELECT name,media_type,size,path FROM input_files WHERE id=? AND operation_id=? AND owner_id=? AND session_id=?');
        const selected = entries.slice(0, 30).map(entry => {
          if (entry.kind !== 'file') return { entry };
          const row = fileSchema.parse(lookup.get(entry.attachmentId, entry.messageId, ownerId, sessionId));
          return { entry, file: { name: z.string().parse(JSON.parse(row.name)), mediaType: z.string().parse(JSON.parse(row.media_type)), size: row.size, path: row.path } };
        });
        db.exec('COMMIT');
        return { view, entries, selected };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    };
    const first = select();
    const lock = join(dirname(database), `conversation-media-${first.view.generation}.lock`);
    if (!await privateFileLockHeld(lock)) throw new Error('Media directory unavailable');
    const items = await Promise.all(first.selected.map(async ({ entry, file }) => {
      if (entry.kind === 'voice') return { messageId: entry.messageId, createdAt: entry.createdAt, voice: { id: entry.audioId, ...(entry.title ? { title: entry.title } : {}) } };
      if (entry.kind !== 'file' || !file) throw new Error('Invalid media member');
      const availability = await lstat(file.path).then(info => info.isFile() && !info.isSymbolicLink() && info.size === file.size ? 'available' : 'missing', () => 'missing');
      return { messageId: entry.messageId, createdAt: entry.createdAt, file: { attachmentId: entry.attachmentId, name: file.name, size: file.size, mediaType: file.mediaType, availability } };
    }));
    const final = select();
    if (JSON.stringify(first) !== JSON.stringify(final) || marker !== await readFile(markerPath, 'utf8') || !await privateFileLockHeld(lock)) throw new Error('Media directory changed during read');
    const last = first.entries.at(Math.min(first.entries.length, 30) - 1);
    const payload = last && first.entries.length > 30 ? Buffer.from(JSON.stringify([sessionId, kind, last.createdAt, mediaIndexIdentity(last as MediaIndexEntry)])).toString('base64url') : undefined;
    const signature = payload && createHmac('sha256', Buffer.from(first.view.cursorKey, 'hex')).update(payload).digest('base64url');
    return { items, nextCursor: payload ? `${payload}.${signature}` : null };
  } finally { db.close(); }
}

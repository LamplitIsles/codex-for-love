import { randomUUID } from 'node:crypto';
import { fstatSync, statSync } from 'node:fs';
import { open, stat, unlink } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { readMediaIndexPage, readMediaIndexPhoto, readMediaIndexPhotoAtPath, readMediaIndexView, type MediaIndexEntry } from './media-index.ts';
import type { Store } from './store.ts';
import { cursorFor, readCursor, withAvailability, type ConversationImage } from './conversation-images.ts';

const legacyPhoto = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/u), filename: z.string(), path: z.string(), mediaType: z.string(),
  created: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), origin: z.enum(['human', 'agent', 'historical']),
}).passthrough();
const whitespace = (character: string) => character === ' ' || character === '\t' || character === '\r' || character === '\n';
type SnapshotIdentity = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint };
function sameSnapshot(before: SnapshotIdentity, current: SnapshotIdentity): boolean {
  return current.dev === before.dev && current.ino === before.ino && current.size === before.size
    && current.mtimeNs === before.mtimeNs && current.ctimeNs === before.ctimeNs;
}

/** Stream one legacy JSON array without retaining the catalogue in memory. */
async function* photoValues(source: AsyncIterable<string>): AsyncGenerator<unknown> {
  let state: 'start' | 'first' | 'next' | 'value' | 'after' | 'done' = 'start';
  let body = '', depth = 0, string = false, escaped = false;
  for await (const chunk of source) for (const character of chunk) {
    if (state === 'value') {
      body += character;
      if (string) {
        if (escaped) escaped = false;
        else if (character === '\\') escaped = true;
        else if (character === '"') string = false;
      } else if (character === '"') string = true;
      else if (character === '{' || character === '[') depth++;
      else if (character === '}' || character === ']') {
        if (--depth === 0) { const value: unknown = JSON.parse(body); body = ''; state = 'after'; yield value; }
        else if (depth < 0) throw new Error('Invalid legacy photo snapshot');
      }
      continue;
    }
    if (whitespace(character)) continue;
    if (state === 'start' && character === '[') { state = 'first'; continue; }
    if ((state === 'first' || state === 'next') && character === '{') { body = '{'; depth = 1; state = 'value'; continue; }
    if ((state === 'first' || state === 'after') && character === ']') { state = 'done'; continue; }
    if (state === 'after' && character === ',') { state = 'next'; continue; }
    throw new Error('Invalid legacy photo snapshot');
  }
  if (state !== 'done') throw new Error('Incomplete legacy photo snapshot');
}

/** Import a complete old snapshot before publishing it; the source is never removed here. */
export async function importLegacyPhotos(store: Store, database: string, path: string, beforeCommit?: () => void): Promise<{ collectionId: string; imported: false } | { collectionId: string; imported: true; snapshot: SnapshotIdentity } | undefined> {
  const reader = new DatabaseSync(database, { readOnly: true });
  try {
    const existing = readMediaIndexView(reader, 'photos');
    if (existing) return { collectionId: existing.collectionId, imported: false };
    let source: Awaited<ReturnType<typeof open>>;
    try { source = await open(path, 'r'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
    const collectionId = randomUUID();
    try {
      const before = await source.stat({ bigint: true });
      let batch: MediaIndexEntry[] = [];
      const pending = new Set<string>();
      for await (const value of photoValues(source.createReadStream({ encoding: 'utf8', autoClose: false }))) {
        const image = legacyPhoto.parse(value);
        if (pending.has(image.id) || readMediaIndexPhoto(reader, collectionId, image.id)) throw new Error('Duplicate legacy photo identity');
        pending.add(image.id);
        batch.push({ kind: 'photo', id: image.id, createdAt: image.created, filename: image.filename, path: image.path, mediaType: image.mediaType, origin: image.origin });
        if (batch.length === 64) { await store.writeMediaIndex(collectionId, batch, undefined, beforeCommit); batch = []; pending.clear(); }
      }
      if (batch.length) await store.writeMediaIndex(collectionId, batch, undefined, beforeCommit);
      const [opened, named] = await Promise.all([source.stat({ bigint: true }), stat(path, { bigint: true })]);
      if (!sameSnapshot(before, opened) || !sameSnapshot(before, named)) throw new Error('Legacy photo snapshot changed during import');
      await store.writeMediaIndex(collectionId, [], { kind: 'photos', collectionId }, () => {
        beforeCommit?.();
        if (!sameSnapshot(before, fstatSync(source.fd, { bigint: true })) || !sameSnapshot(before, statSync(path, { bigint: true }))) throw new Error('Legacy photo snapshot changed during import');
      });
      return { collectionId, imported: true, snapshot: { dev: before.dev, ino: before.ino, size: before.size, mtimeNs: before.mtimeNs, ctimeNs: before.ctimeNs } };
    } finally { await source.close(); }
  } finally { reader.close(); }
}

/** Remove only the verified snapshot, after its replacement is published. */
export async function removeImportedPhotoSnapshot(path: string, snapshot: SnapshotIdentity): Promise<void> {
  try { if (sameSnapshot(snapshot, await stat(path, { bigint: true }))) await unlink(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

type IndexedPhoto = ConversationImage & { attachmentId?: string; turnId?: string };
export function readPhotoEntry(database: string, collectionId: string, id: string) {
  const db = new DatabaseSync(database, { readOnly: true });
  try { return readMediaIndexPhoto(db, collectionId, id); } finally { db.close(); }
}
function asImage(entry: Extract<MediaIndexEntry, { kind: 'photo' }>): IndexedPhoto {
  return { id: entry.id, filename: entry.filename, path: entry.path, mediaType: entry.mediaType,
    created: entry.createdAt, origin: entry.origin, available: false,
    ...(entry.attachmentId ? { attachmentId: entry.attachmentId } : {}), ...(entry.turnId ? { turnId: entry.turnId } : {}) };
}

/** Read a consistent published snapshot with an indexed cursor; only this page is probed. */
export async function readPhotoPage(database: string, limit = 5, cursor?: string): Promise<{ images: IndexedPhoto[]; nextCursor?: string }> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error('Invalid photo page limit');
  const after = readCursor(cursor);
  if (cursor && !after) throw new Error('Invalid conversation image cursor');
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    db.exec('BEGIN');
    const view = readMediaIndexView(db, 'photos');
    if (!view) throw new Error('Photo catalogue unavailable');
    const rows = readMediaIndexPage(db, view.collectionId, 'photo', limit + 1,
      after ? { createdAt: after[0], identity: after[1] } : undefined);
    db.exec('COMMIT');
    const hasMore = rows.length > limit;
    const images = (await withAvailability(rows.slice(0, limit).map(row => asImage(row as Extract<MediaIndexEntry, { kind: 'photo' }>)))) as IndexedPhoto[];
    return { images, ...(hasMore && images.length ? { nextCursor: cursorFor(images.at(-1)!) } : {}) };
  } finally { db.close(); }
}

export async function readPhoto(database: string, id: string, aliasPath?: string): Promise<IndexedPhoto | undefined> {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    db.exec('BEGIN');
    const view = readMediaIndexView(db, 'photos');
    const photo = view && (readMediaIndexPhoto(db, view.collectionId, id)
      ?? (aliasPath === undefined ? undefined : readMediaIndexPhotoAtPath(db, view.collectionId, aliasPath)));
    db.exec('COMMIT');
    return photo ? (await withAvailability([asImage(photo)]))[0] as IndexedPhoto : undefined;
  } finally { db.close(); }
}

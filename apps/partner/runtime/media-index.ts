import { optionalVoiceTitle } from './voice-title.ts';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ConversationImageOrigin } from './conversation-images.ts';

type Photo = { kind: 'photo'; id: string; createdAt: number; turnId?: string; attachmentId?: string;
  filename: string; path: string; mediaType: string; origin: ConversationImageOrigin };
type File = { kind: 'file'; messageId: string; turnId: string; createdAt: number; attachmentId: string };
type Voice = { kind: 'voice'; messageId: string; turnId: string; createdAt: number; audioId: string; itemId?: string; title?: string };
export type LiveMediaMember = Pick<File, 'kind' | 'turnId' | 'messageId' | 'attachmentId'>
  | Pick<Voice, 'kind' | 'turnId' | 'messageId'>;
export type MediaIndexEntry = Photo | File | Voice;
export type MediaIndexView = { kind: 'photos'; collectionId: string }
  | { kind: 'live'; collectionId: string; sessionId: string; generation: string; cursorKey: string };
export type MediaIndexBoundary = { createdAt: number; identity: string };

export function historyMediaCollection(sessionId: string, historyId: string): string {
  return createHash('sha256').update(JSON.stringify(['chat-media-v1', sessionId, historyId])).digest('hex');
}

export const mediaIndexSchema = `
  CREATE TABLE IF NOT EXISTS chat_media_scan (
    session_id TEXT PRIMARY KEY REFERENCES chat_history_generations(session_id) ON DELETE CASCADE,
    position TEXT NOT NULL CHECK(json_valid(position))
  );
  CREATE TABLE IF NOT EXISTS chat_media_entries (
    entry_id INTEGER PRIMARY KEY,
    collection_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('photo','file','voice')),
    identity TEXT NOT NULL,
    sort_key BLOB NOT NULL,
    created_at INTEGER NOT NULL CHECK(created_at >= 0),
    turn_id TEXT,
    owner_session TEXT,
    scan_pass TEXT NOT NULL DEFAULT '',
    message_id TEXT,
    native_item_id TEXT,
    ref_id TEXT,
    photo_name TEXT,
    photo_path TEXT,
    photo_type TEXT,
    photo_origin TEXT CHECK(photo_origin IN ('human','agent','historical')),
    voice_title TEXT,
    UNIQUE(collection_id,kind,identity),
    CHECK((kind = 'photo' AND photo_name IS NOT NULL AND photo_path IS NOT NULL AND photo_type IS NOT NULL AND photo_origin IS NOT NULL)
          OR (kind != 'photo' AND turn_id IS NOT NULL AND message_id IS NOT NULL AND ref_id IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS chat_media_entries_page ON chat_media_entries(collection_id,kind,created_at DESC,sort_key DESC);
  CREATE INDEX IF NOT EXISTS chat_media_entries_turn ON chat_media_entries(collection_id,turn_id,kind) WHERE turn_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS chat_media_entries_scan ON chat_media_entries(collection_id,owner_session,turn_id,kind,scan_pass);
  CREATE INDEX IF NOT EXISTS chat_media_entries_voice_item ON chat_media_entries(collection_id,owner_session,turn_id,native_item_id,entry_id)
    WHERE native_item_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS chat_media_entries_photo_path ON chat_media_entries(collection_id,photo_path) WHERE kind='photo';
  CREATE TABLE IF NOT EXISTS chat_media_publications (
    kind TEXT NOT NULL PRIMARY KEY CHECK(kind IN ('photos','live')),
    collection_id TEXT NOT NULL,
    session_id TEXT,
    generation TEXT,
    cursor_key TEXT,
    CHECK(kind = 'photos' OR (session_id IS NOT NULL AND generation IS NOT NULL AND cursor_key IS NOT NULL))
  );
`;

export function mediaIndexIdentity(entry: MediaIndexEntry | LiveMediaMember): string {
  return entry.kind === 'photo' ? entry.id : JSON.stringify([entry.messageId, entry.kind === 'file' ? entry.attachmentId : '']);
}

// The existing cursor compares JS strings. Big-endian UTF-16 preserves that order in SQLite.
function sortKey(identity: string): Buffer { return Buffer.from(identity, 'utf16le').swap16(); }

/** Called only in the session writer's transaction. */
export function writeMediaIndex(db: DatabaseSync, collectionId: string, entries: readonly MediaIndexEntry[], publish?: MediaIndexView, sessionId?: string, scanPass?: string): void {
  // A shared or previously unowned catalogue ID cannot prove exclusive ownership.
  // A positively observed live member joins an in-progress scan of the same session and turn.
  const insert = db.prepare(`
    INSERT INTO chat_media_entries(collection_id,kind,identity,sort_key,created_at,turn_id,message_id,ref_id,photo_name,photo_path,photo_type,photo_origin,owner_session,native_item_id,voice_title,scan_pass)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,COALESCE(?,(
      SELECT json_extract(position,'$.current.pass') FROM chat_media_scan
      WHERE session_id=? AND json_extract(position,'$.current.turnId')=?
    ),''))
    ON CONFLICT(collection_id,kind,identity) DO UPDATE SET
      owner_session=CASE WHEN owner_session=excluded.owner_session AND turn_id IS excluded.turn_id THEN owner_session END,
      native_item_id=CASE WHEN owner_session=excluded.owner_session AND turn_id IS excluded.turn_id
        THEN COALESCE(native_item_id,excluded.native_item_id) END,
      voice_title=excluded.voice_title,
      scan_pass=CASE WHEN excluded.scan_pass<>'' THEN excluded.scan_pass WHEN turn_id=excluded.turn_id THEN scan_pass ELSE '' END,
      created_at=excluded.created_at,turn_id=excluded.turn_id,message_id=excluded.message_id,ref_id=excluded.ref_id,
      photo_name=excluded.photo_name,photo_path=excluded.photo_path,photo_type=excluded.photo_type,photo_origin=excluded.photo_origin
  `);
  for (const entry of entries) {
    const identity = mediaIndexIdentity(entry);
    const key = sortKey(identity);
    if (entry.kind === 'photo') insert.run(collectionId, entry.kind, identity, key, entry.createdAt, entry.turnId ?? null, null,
      entry.attachmentId ?? null, entry.filename, entry.path, entry.mediaType, entry.origin, sessionId ?? null, null, null, scanPass ?? null, sessionId ?? null, entry.turnId ?? null);
    else insert.run(collectionId, entry.kind, identity, key, entry.createdAt, entry.turnId, entry.messageId,
      entry.kind === 'file' ? entry.attachmentId : entry.audioId, null, null, null, null, sessionId ?? null, entry.kind === 'voice' ? entry.itemId ?? null : null,
      entry.kind === 'voice' ? entry.title ?? null : null, scanPass ?? null, sessionId ?? null, entry.turnId ?? null);
  }
  if (!publish) return;
  if (publish.collectionId !== collectionId) throw new Error('Media publication does not match its collection');
  db.prepare(`INSERT INTO chat_media_publications(kind,collection_id,session_id,generation,cursor_key) VALUES(?,?,?,?,?)
    ON CONFLICT(kind) DO UPDATE SET collection_id=excluded.collection_id,session_id=excluded.session_id,
    generation=excluded.generation,cursor_key=excluded.cursor_key`).run(publish.kind, collectionId,
      publish.kind === 'live' ? publish.sessionId : null, publish.kind === 'live' ? publish.generation : null, publish.kind === 'live' ? publish.cursorKey : null);
}

export function readMediaIndexView(db: DatabaseSync, kind: MediaIndexView['kind']): MediaIndexView | undefined {
  const row = db.prepare('SELECT collection_id,session_id,generation,cursor_key FROM chat_media_publications WHERE kind=?').get(kind);
  if (!row || typeof row.collection_id !== 'string') return;
  if (kind === 'photos') return { kind, collectionId: row.collection_id };
  if (typeof row.session_id === 'string' && typeof row.generation === 'string' && typeof row.cursor_key === 'string') {
    return { kind, collectionId: row.collection_id, sessionId: row.session_id, generation: row.generation, cursorKey: row.cursor_key };
  }
}

type Row = {
  voice_title?: Uint8Array | null;
  kind: MediaIndexEntry['kind']; identity: string; created_at: number; turn_id: string | null; message_id: string | null; ref_id: string | null;
  photo_name: string | null; photo_path: string | null; photo_type: string | null; photo_origin: ConversationImageOrigin | null;
};
const columns = 'kind,identity,created_at,turn_id,message_id,ref_id,photo_name,photo_path,photo_type,photo_origin';

function photoEntry(row: Row): Photo {
  return { kind: 'photo', id: row.identity, createdAt: row.created_at,
    ...(row.turn_id === null ? {} : { turnId: row.turn_id }), ...(row.ref_id === null ? {} : { attachmentId: row.ref_id }),
    filename: row.photo_name!, path: row.photo_path!, mediaType: row.photo_type!, origin: row.photo_origin! };
}

function mediaEntry(row: Row): MediaIndexEntry {
  if (row.kind === 'photo') return photoEntry(row);
  const common = { turnId: row.turn_id!, messageId: row.message_id!, createdAt: row.created_at };
  if (row.kind === 'file') return { kind: row.kind, ...common, attachmentId: row.ref_id! };
  const voice: Voice = { kind: row.kind, ...common, audioId: row.ref_id! };
  if (row.voice_title) {
    // SQLite text bindings can truncate embedded NUL. Validate the complete UTF-8 bytes.
    try {
      const title = optionalVoiceTitle(new TextDecoder('utf-8', { fatal: true }).decode(row.voice_title));
      if (title) voice.title = title;
    } catch { /* Omit a corrupt title without losing the message. */ }
  }
  return voice;
}

export function readMediaIndexPage(db: DatabaseSync, collectionId: string, kind: MediaIndexEntry['kind'], limit: number, after?: MediaIndexBoundary, includeVoiceTitles = false): MediaIndexEntry[] {
  const title = includeVoiceTitles && kind === 'voice'
    ? ",CASE WHEN typeof(voice_title)='text' AND length(CAST(voice_title AS BLOB))<=360 THEN CAST(voice_title AS BLOB) END AS voice_title" : '';
  const query = db.prepare(`SELECT ${columns}${title} FROM chat_media_entries WHERE collection_id=? AND kind=?
    ${after ? 'AND (created_at,sort_key)<(?,?)' : ''} ORDER BY created_at DESC,sort_key DESC LIMIT ?`);
  const rows = (after ? query.all(collectionId, kind, after.createdAt, sortKey(after.identity), limit) : query.all(collectionId, kind, limit)) as Row[];
  return rows.map(mediaEntry);
}

export function readMediaIndexPhoto(db: DatabaseSync, collectionId: string, id: string): Photo | undefined {
  const row = db.prepare(`SELECT ${columns} FROM chat_media_entries WHERE collection_id=? AND kind='photo' AND identity=?`).get(collectionId, id) as Row | undefined;
  return row && photoEntry(row);
}

/** Aliases for the same path use the first photo registered in the catalogue. */
export function readMediaIndexPhotoAtPath(db: DatabaseSync, collectionId: string, path: string): Photo | undefined {
  const row = db.prepare(`SELECT ${columns} FROM chat_media_entries WHERE collection_id=? AND kind='photo' AND photo_path=? ORDER BY entry_id LIMIT 1`)
    .get(collectionId, path) as Row | undefined;
  return row && photoEntry(row);
}

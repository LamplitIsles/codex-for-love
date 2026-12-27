import { postInput, postInputId, postPresentation } from './post.ts';
import type { EventV1 } from './post-contract.ts';
import { type MatrixEvent, type MatrixContext } from './matrix.ts';
import { createHash, randomUUID } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { closeSync, constants as fsConstants } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { basename, dirname, resolve } from 'node:path';
import type { Submission, ImageRef, FileRef } from '@lamplit/contracts';
import type { MaterializedInputImage } from './images.ts';
import type { ContextObservation } from './continuity.ts';
import { acquirePrivateFileLockSync } from './private-file-lock.ts';
import { historyMediaCollection, mediaIndexIdentity, mediaIndexSchema, writeMediaIndex, type LiveMediaMember, type MediaIndexEntry, type MediaIndexView } from './media-index.ts';
import type { S2Boundary } from './s2-records.ts';

/** UI/domain metadata only. Official Codex owns the conversation transcript. */
export type MessageMeta = { id: string; created: number; sequence: number; revision: number };
type NativeTurnAnchor = { turnId: string; turnCursor: string };
/** Collected from the newest physical item page of the turn being finished. */
export type MediaTurnTail = { lastItemId: string | null; lastPageHash: string };
type MediaPagePosition =
  | { phase: 'source'; cursor: string | null }
  | { phase: 'items'; cursor: string | null; firstSourceId: string; sourceOffset: number }
  | { phase: 'end' };
export type MediaScanState = {
  historyId: string;
  // Native page to resume and latest turn covered can differ when scanning backwards.
  nextTurnCursor: string | null;
  latest: (NativeTurnAnchor & MediaTurnTail) | null;
  complete: boolean;
  current: (NativeTurnAnchor & { photoCollection: string; pass: string; page: MediaPagePosition }) | null;
};
type LivePublication = Extract<MediaIndexView, { kind: 'live' }>;
type HistoryMediaTarget = { collectionId: string; kinds: readonly MediaIndexEntry['kind'][] };
export class HistoryScanMismatch extends Error {}
/** Confirmed publication and local source discovery advance independently. */
export type NativeChatSyncProgress = {
  older: { turnCursor: string | null; itemCursor: string | null; done: boolean; afterMessageId: string | null } | null;
  newer: { turnCursor: string; turnId: string; itemId: string | null; lastMessageId: string | null } | null;
  search: ({ turnId: string; turnCursor: string } & (
    { phase: 'discover'; itemCursor: string } | { phase: 'ready'; firstSourceId: string }
  )) | null;
  /** null = no remote proof yet; 'empty' = caller observed a zero S2 tail. */
  upstream: S2Boundary | 'empty' | null;
};

export type PendingMessage = MessageMeta & { input: string };
export type DeliveryAttempt = { attempt: number; state: 'unknown' | 'failed' | 'accepted' };
export type StoredInput = { input: string; images: StoredImage[] };
/** Non-body ownership metadata for an acknowledged source input. */
export type StoredInputSegment = {
  message_id: string;
  turn_id: string;
  item_id: string;
  segment_index: number;
  text_offset: number;
  text_length: number;
};
/** Facts owned by the Companion rather than official turn execution. */
export type LocalOutcome = { status: 'attachment-error'; error: string | null };
export type MessagePageOptions = { before?: number; after?: number };
export type StoredImage = Omit<MaterializedInputImage, 'data'>;
export type StoredGeneratedImage = StoredImage;
type GeneratedImageScope = { sessionId: string; sticker: { id: string; version: string } | null };
type ScopedGeneratedImage = { image: StoredGeneratedImage; sticker: GeneratedImageScope['sticker'] };
type ScopedGeneratedImageRow = StoredGeneratedImage & { sticker_id: string | null; sticker_version: string | null };

function scopedGeneratedImage(row: ScopedGeneratedImageRow | undefined): ScopedGeneratedImage | undefined {
  if (!row) return;
  const { sticker_id, sticker_version, ...image } = row;
  return { image, sticker: sticker_id === null || sticker_version === null ? null : { id: sticker_id, version: sticker_version } };
}

export type StoredFile = { id: string; operation_id: string; owner_id: string; session_id: string; position: number; name: string; media_type: string; size: number; path: string };
export type StagedFiles = { files: StoredFile[]; refs: FileRef[] };
export type FileManifest = { sessionId: string; operationId: string; files: Array<{ id: string; name: string; mediaType: string; size: number }> };
export type FileReservationRow = { file_id: string; position: number; digest: string | null; path: string | null; attachment_id: string | null };
export type FileReservation = { manifest: FileManifest; status: 'uploading' | 'complete'; dirKey: string; files: FileReservationRow[]; staged?: StagedFiles };
export class FileOperationRetired extends Error {
  constructor() { super('File operation retired; start a new attempt explicitly.'); }
}
export class FileOperationNotFound extends Error {
  constructor() { super('File operation not found'); }
}
export type StagedImages = { images: StoredImage[]; refs: ImageRef[]; variants: Array<({ preview?: never; model?: never } | { preview: string; model: string } | { previewPath: string; modelPath: string }) & { stickerTags?: string[] }> };
type StagedImageEntry = { image: StoredImage; ref: ImageRef; variant: StagedImages['variants'][number] };
export type KeetDestination = { groupName: string; kind: 'group' | 'broadcast' | 'dm' };
export type KeetGroupRecord = { senderLabel: string; text: string; replyTo?: { deviceId: string; seq: number } };
export type KeetReactionContext = { targetMessageId: { deviceId: string; seq: number }; targetText: string; emoji: string; externalCount: number };
export type KeetEvent = {
  eventId: string; sequence: number; destination: KeetDestination; senderLabel: string; text: string;
  originalText: string;
  imageNote?: string;
  messageId: { deviceId: string; seq: number }; timestamp: number; localTime: string;
  trigger?: 'mention' | 'label' | 'reply' | 'dm'; replyTo?: { deviceId: string; seq: number };
  reactionContext?: readonly KeetReactionContext[];
  input?: { id: string; text: string; images?: readonly StoredImage[] };
};

function identityConflict(): Error & { code: 'MESSAGE_IDENTITY_CONFLICT' } {
  return Object.assign(new Error('Message ID already belongs to different content'), { code: 'MESSAGE_IDENTITY_CONFLICT' as const });
}

function alarmRejection(id: string, sessionId: string): string {
  if (!id.startsWith('alarm:') || !sessionId) throw new Error('Alarm rejection requires an occurrence and native session');
  return JSON.stringify({ kind: 'alarm-start-rejected', sessionId });
}

function fileDirectoryKey(path: string): string | undefined {
  const target = resolve(path), directory = dirname(target), key = basename(directory);
  if (/^[a-f0-9]{32}$/u.test(key) && basename(dirname(directory)) === '.file-operations') return key;
  const targetKey = basename(target);
  return /^[a-f0-9]{32}$/u.test(targetKey) && basename(directory) === '.file-operations' ? targetKey : undefined;
}

export type KeetProvenance = { kind: 'group' | 'dm'; destination: string; senderLabel: string; text: string; imageNote?: string; messageId: { deviceId: string; seq: number }; timestamp: number; localTime: string };
export type KeetContext = { provenance: KeetProvenance; groupContext?: string; reactionContext?: string };
const CONTEXT_LIMIT = 800; // Byte budget leaves room under the native 1,000-token fragment cap.
function bounded(value: string): string { let out = ''; for (const char of value) { if (Buffer.byteLength(out + char) > CONTEXT_LIMIT) break; out += char; } return out; }
function groupContext(records: readonly KeetGroupRecord[]): string | undefined {
  const lines = records.map(record => `[${record.senderLabel}] ${record.text}`);
  while (lines.length > 1 && Buffer.byteLength(lines.join('\n')) > CONTEXT_LIMIT) lines.shift();
  return lines.length ? bounded(lines.join('\n')) : undefined;
}

function reactionReceiptKey(destination: KeetDestination, fact: KeetReactionContext): string {
  return JSON.stringify([destination.kind, destination.groupName, fact.targetMessageId.deviceId, fact.targetMessageId.seq, fact.emoji, fact.externalCount]);
}

export class Store {
  private readonly db: DatabaseSync;
  private readonly writerLock: number;
  private writes: Promise<unknown> = Promise.resolve();
  private closePromise: Promise<void> | undefined;

  constructor(path: string) {
    const writer = acquirePrivateFileLockSync(`${path}.writer.lock`);
    if (writer === null) throw new Error('Another session store writer is active');
    this.writerLock = writer;
    let db: DatabaseSync | undefined;
    try {
      this.db = db = new DatabaseSync(path);
      // The writer lock spans this connection. WAL readers can read committed metadata.
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS staged_images (operation_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, fingerprint TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS staged_image_attachments (
          session_id TEXT NOT NULL,
          attachment_id TEXT NOT NULL,
          operation_id TEXT NOT NULL REFERENCES staged_images(operation_id) ON DELETE CASCADE,
          slot INTEGER NOT NULL CHECK(slot >= 0),
          PRIMARY KEY(session_id,attachment_id)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS staged_image_attachment_backfill (
          id INTEGER PRIMARY KEY CHECK(id=1),
          after_rowid INTEGER NOT NULL,
          through_rowid INTEGER NOT NULL CHECK(through_rowid >= after_rowid)
        );
        INSERT INTO staged_image_attachment_backfill(id,after_rowid,through_rowid)
          SELECT 1,0,COALESCE((SELECT MAX(rowid) FROM staged_images),0)
          WHERE NOT EXISTS(SELECT 1 FROM staged_image_attachment_backfill WHERE id=1);
        CREATE TABLE IF NOT EXISTS staged_files (operation_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_id TEXT NOT NULL, fingerprint TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS file_upload_operations (
          operation_id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          manifest TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('uploading','complete')),
          created_at INTEGER NOT NULL CHECK(created_at >= 0),
          updated_at INTEGER NOT NULL CHECK(updated_at >= 0),
          dir_key TEXT NOT NULL CHECK(length(dir_key) = 32 AND dir_key NOT GLOB '*[^0-9a-f]*')
        );
        CREATE INDEX IF NOT EXISTS file_upload_operations_scope ON file_upload_operations(owner_id,session_id,status);
        CREATE TABLE IF NOT EXISTS file_upload_files (
          operation_id TEXT NOT NULL REFERENCES file_upload_operations(operation_id) ON DELETE CASCADE,
          file_id TEXT NOT NULL,
          position INTEGER NOT NULL CHECK(position >= 0 AND position < 6),
          name TEXT NOT NULL,
          media_type TEXT NOT NULL,
          size INTEGER NOT NULL CHECK(size >= 0 AND size <= 100000000),
          digest TEXT,
          path TEXT,
          attachment_id TEXT,
          uploaded_at INTEGER,
          CHECK((digest IS NULL AND path IS NULL AND attachment_id IS NULL AND uploaded_at IS NULL) OR
                (digest IS NOT NULL AND length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*' AND
                 path IS NOT NULL AND attachment_id IS NOT NULL AND length(attachment_id) = 64 AND
                 attachment_id NOT GLOB '*[^0-9a-f]*' AND uploaded_at IS NOT NULL AND uploaded_at >= 0)),
          PRIMARY KEY(operation_id,file_id),
          UNIQUE(operation_id,position)
        );
        CREATE TABLE IF NOT EXISTS file_upload_retirements (
          operation_id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          reason TEXT NOT NULL CHECK(reason IN ('expired_uploading','abandoned_complete')),
          state TEXT NOT NULL CHECK(state IN ('cleanup_pending','retired')),
          retired_at INTEGER NOT NULL CHECK(retired_at >= 0)
        );
        CREATE TABLE IF NOT EXISTS shared_submissions (operation_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, fingerprint TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS delivery_attempts (
          operation_id TEXT PRIMARY KEY REFERENCES shared_submissions(operation_id),
          attempt INTEGER NOT NULL CHECK(attempt BETWEEN 1 AND 9007199254740991),
          state TEXT NOT NULL CHECK(state IN ('unknown','failed','accepted'))
        );
        CREATE TABLE IF NOT EXISTS rejected_inputs (message_id TEXT PRIMARY KEY, error TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS chat_completed_items (turn_id TEXT NOT NULL, item_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS chat_timeline_slots (
          session_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('user','text','image','voice','ui')),
          position INTEGER NOT NULL CHECK(position >= 0),
          PRIMARY KEY(session_id,turn_id,item_id),
          UNIQUE(session_id,turn_id,position)
        );
        CREATE TABLE IF NOT EXISTS chat_history_generations (
          session_id TEXT NOT NULL PRIMARY KEY CHECK(length(session_id) > 0),
          history_id TEXT NOT NULL CHECK(length(history_id) > 0)
        );
        CREATE TABLE IF NOT EXISTS chat_sync_checkpoints (
          session_id TEXT NOT NULL PRIMARY KEY REFERENCES chat_history_generations(session_id) ON DELETE CASCADE,
          before_cursor TEXT CHECK(length(before_cursor) > 0),
          after_message_id TEXT CHECK(length(after_message_id) > 0),
          newer_after TEXT CHECK(length(newer_after) > 0),
          newer_message_id TEXT CHECK(length(newer_message_id) > 0),
          s2_position INTEGER CHECK(s2_position IS NULL OR (typeof(s2_position) = 'integer' AND s2_position BETWEEN 0 AND 9007199254740991)),
          s2_digest BLOB CHECK(s2_digest IS NULL OR (typeof(s2_digest) = 'blob' AND length(s2_digest) = 32)),
          source_search TEXT CHECK(source_search IS NULL OR json_valid(source_search)),
          empty_stream INTEGER NOT NULL DEFAULT 0 CHECK(empty_stream IN (0,1) AND (empty_stream=0 OR s2_position IS NULL)),
          CHECK((s2_position IS NULL) = (s2_digest IS NULL)),
          CHECK(s2_position IS NOT NULL OR (after_message_id IS NULL AND newer_message_id IS NULL))
        );
        CREATE TABLE IF NOT EXISTS message_meta (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          created INTEGER NOT NULL,
          fingerprint TEXT
        );
        CREATE TABLE IF NOT EXISTS pending_inputs (
          message_id TEXT PRIMARY KEY REFERENCES message_meta(id) ON DELETE CASCADE,
          input TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS input_segments (
          message_id TEXT PRIMARY KEY REFERENCES message_meta(id) ON DELETE CASCADE,
          turn_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          segment_index INTEGER NOT NULL CHECK(segment_index >= 0),
          text_offset INTEGER NOT NULL CHECK(text_offset >= 0),
          text_length INTEGER NOT NULL CHECK(text_length >= 0)
        );
        CREATE TABLE IF NOT EXISTS message_outcomes (
          message_id TEXT PRIMARY KEY REFERENCES message_meta(id) ON DELETE CASCADE,
          status TEXT NOT NULL CHECK(status = 'attachment-error'),
          error TEXT
        );
        CREATE TABLE IF NOT EXISTS context_observation (
          id INTEGER PRIMARY KEY CHECK(id=1),
          active_tokens INTEGER,
          window_tokens INTEGER
        );
        CREATE TABLE IF NOT EXISTS input_images (
          id TEXT PRIMARY KEY,
          operation_id TEXT NOT NULL,
          name TEXT NOT NULL,
          media_type TEXT NOT NULL,
          path TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS input_images_path ON input_images(path);
        CREATE TABLE IF NOT EXISTS input_files (
          id TEXT PRIMARY KEY,
          operation_id TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          position INTEGER NOT NULL CHECK(position >= 0 AND position < 6),
          name TEXT NOT NULL,
          media_type TEXT NOT NULL,
          size INTEGER NOT NULL CHECK(size >= 0 AND size <= 100000000),
          path TEXT NOT NULL,
          UNIQUE(operation_id, position)
        );
        CREATE TABLE IF NOT EXISTS generated_images (
          id TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          name TEXT NOT NULL,
          media_type TEXT NOT NULL,
          path TEXT NOT NULL,
          PRIMARY KEY(operation_id,id)
        );
        CREATE TABLE IF NOT EXISTS generated_image_scopes (
          session_id TEXT NOT NULL CHECK(length(session_id)>0),
          image_id TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          item_id TEXT NOT NULL CHECK(length(item_id)>0),
          sticker_id TEXT,
          sticker_version TEXT,
          PRIMARY KEY(session_id,operation_id,item_id),
          FOREIGN KEY(operation_id,image_id) REFERENCES generated_images(operation_id,id) ON DELETE CASCADE,
          CHECK((sticker_id IS NULL AND sticker_version IS NULL) OR
            (sticker_id IS NOT NULL AND length(sticker_id)>0 AND sticker_version IS NOT NULL AND
              length(sticker_version)=64 AND sticker_version NOT GLOB '*[^0-9a-f]*'))
        );
        CREATE INDEX IF NOT EXISTS generated_image_scopes_image ON generated_image_scopes(session_id,image_id);
        CREATE INDEX IF NOT EXISTS generated_images_path ON generated_images(path);
        CREATE INDEX IF NOT EXISTS generated_images_id ON generated_images(id);
        CREATE TABLE IF NOT EXISTS generated_image_items (
          operation_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          image_id TEXT NOT NULL,
          PRIMARY KEY(operation_id,item_id)
        );
        CREATE TABLE IF NOT EXISTS post_receipts_v1 (service TEXT NOT NULL, agent TEXT NOT NULL, delivery TEXT NOT NULL, body TEXT NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(service,agent,delivery));
        CREATE TABLE IF NOT EXISTS post_sources_v1 (message_id TEXT PRIMARY KEY REFERENCES message_meta(id), service TEXT NOT NULL, canonical_key TEXT NOT NULL UNIQUE, native_key TEXT NOT NULL UNIQUE, event TEXT NOT NULL, media TEXT NOT NULL DEFAULT '{}', ready INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS post_media_v1 (message_id TEXT NOT NULL, asset_id TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, result TEXT, PRIMARY KEY(message_id,asset_id));
        CREATE TABLE IF NOT EXISTS matrix_sources (message_id TEXT PRIMARY KEY REFERENCES message_meta(id) ON DELETE CASCADE, context TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS keet_webhook_events (event_id TEXT PRIMARY KEY, sequence INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS keet_group_buffers (group_name TEXT PRIMARY KEY, records TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS keet_reaction_receipts (fact_key TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS keet_sources (
          message_id TEXT PRIMARY KEY REFERENCES message_meta(id) ON DELETE CASCADE,
          context TEXT NOT NULL,
          dispatch_state TEXT,
          dispatch_session TEXT
        );
        ${mediaIndexSchema}
      `);
      if (!this.db.prepare('PRAGMA table_info(chat_media_entries)').all().some(column => column.name === 'voice_title')) {
        this.db.exec('ALTER TABLE chat_media_entries ADD COLUMN voice_title TEXT');
      }
      const keetColumns = this.db.prepare('PRAGMA table_info(keet_sources)').all();
      // A pre-upgrade pending source has no proof that its native request was never sent.
      if (!keetColumns.some(column => column.name === 'dispatch_state')) this.db.exec('ALTER TABLE keet_sources ADD COLUMN dispatch_state TEXT');
      if (!keetColumns.some(column => column.name === 'dispatch_session')) this.db.exec('ALTER TABLE keet_sources ADD COLUMN dispatch_session TEXT');
      const uploadColumns = this.db.prepare('PRAGMA table_info(file_upload_operations)').all() as Array<{ name: string; type: string; notnull: number }>;
      const directory = uploadColumns.find(column => column.name === 'dir_key');
      if (!directory || directory.type.toUpperCase() !== 'TEXT' || directory.notnull !== 1) throw new Error('Unrecognized file upload directory schema');
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS file_upload_operations_dir_key ON file_upload_operations(dir_key)');
      this.migrateFileSizeLimit();
      this.migrateTimelineSlots();
      this.migrateLegacyDelivery();
      if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='message_revisions'").get()) {
        // All writers maintain revisions transactionally once this table exists.
        this.db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE message_revisions (
            revision INTEGER PRIMARY KEY AUTOINCREMENT,
            message_id TEXT NOT NULL UNIQUE REFERENCES message_meta(id) ON DELETE CASCADE
          );
          INSERT INTO message_revisions(message_id) SELECT id FROM message_meta ORDER BY sequence;
          COMMIT;
        `);
      }
    } catch (error) {
      try { db?.close(); }
      finally { closeSync(this.writerLock); }
      throw error;
    }
  }

  // SQLite cannot change a CHECK in place. Copy metadata only; attachment
  // bytes and paths remain untouched. Fail closed on an unfamiliar schema.
  private migrateFileSizeLimit(): void {
    const schema = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='input_files'").get() as { sql: string } | undefined;
    if (!schema?.sql) throw new Error('Missing input_files schema');
    const sizeCheck = /size\s+INTEGER\s+NOT\s+NULL\s+CHECK\s*\(\s*size\s*>=\s*0\s+AND\s+size\s*<=\s*(\d+)\s*\)/iu.exec(schema.sql);
    if (!sizeCheck || !['8000000', '100000000'].includes(sizeCheck[1]!)) throw new Error('Unrecognized input_files size constraint');
    if (sizeCheck[1] === '100000000') return;
    // Rebuilding a customized table would silently discard extra constraints or
    // column defaults. Only migrate the schema shipped by the previous version.
    const definition = schema.sql.slice(schema.sql.indexOf('(')).replace(/\s+/gu, '').toLowerCase();
    const legacyDefinition = `(id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, owner_id TEXT NOT NULL,
      session_id TEXT NOT NULL, position INTEGER NOT NULL CHECK(position >= 0 AND position < 6),
      name TEXT NOT NULL, media_type TEXT NOT NULL, size INTEGER NOT NULL CHECK(size >= 0 AND size <= 8000000),
      path TEXT NOT NULL, UNIQUE(operation_id, position))`.replace(/\s+/gu, '').toLowerCase();
    if (definition !== legacyDefinition) throw new Error('Unrecognized input_files schema');
    const columns = this.db.prepare('PRAGMA table_info(input_files)').all() as Array<{ name: string }>;
    const expected = ['id', 'operation_id', 'owner_id', 'session_id', 'position', 'name', 'media_type', 'size', 'path'];
    if (JSON.stringify(columns.map(column => column.name)) !== JSON.stringify(expected) ||
        !/UNIQUE\s*\(\s*operation_id\s*,\s*position\s*\)/iu.test(schema.sql)) {
      throw new Error('Unrecognized input_files schema');
    }
    // Unknown foreign keys must not be silently redirected by a table rebuild.
    const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
    for (const { name } of tables) {
      const escaped = name.replaceAll('"', '""');
      const foreign = this.db.prepare(`PRAGMA foreign_key_list("${escaped}")`).all() as Array<{ table: string }>;
      if (foreign.some(key => key.table === 'input_files')) throw new Error('Unsupported foreign key to input_files');
    }
    const dependent = this.db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='input_files' AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name").all() as Array<{ sql: string }>;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(`
        CREATE TABLE input_files_large_v2 (
          id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, owner_id TEXT NOT NULL, session_id TEXT NOT NULL,
          position INTEGER NOT NULL CHECK(position >= 0 AND position < 6), name TEXT NOT NULL,
          media_type TEXT NOT NULL, size INTEGER NOT NULL CHECK(size >= 0 AND size <= 100000000),
          path TEXT NOT NULL, UNIQUE(operation_id, position)
        );
        INSERT INTO input_files_large_v2(id,operation_id,owner_id,session_id,position,name,media_type,size,path)
          SELECT id,operation_id,owner_id,session_id,position,name,media_type,size,path FROM input_files;
        DROP TABLE input_files;
        ALTER TABLE input_files_large_v2 RENAME TO input_files;
      `);
      for (const { sql } of dependent) this.db.exec(sql);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // Preserve positions and identities while extending the old CHECK constraint.
  private migrateTimelineSlots(): void {
    const schema = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='chat_timeline_slots'").get() as { sql: string } | undefined;
    if (!schema?.sql) throw new Error('Missing chat_timeline_slots schema');
    const normalize = (sql: string) => sql.replace(/\s+/gu, '').toLowerCase();
    const definition = normalize(schema.sql.slice(schema.sql.indexOf('(')));
    const expected = (kinds: string) => normalize(`(session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      item_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN (${kinds})),
      position INTEGER NOT NULL CHECK(position >= 0), PRIMARY KEY(session_id,turn_id,item_id),
      UNIQUE(session_id,turn_id,position))`);
    if (definition === expected("'user','text','image','voice','ui'")) return;
    if (definition !== expected("'user','text','image','voice'")) throw new Error('Unrecognized chat_timeline_slots schema');
    const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
    for (const { name } of tables) {
      const escaped = name.replaceAll('"', '""');
      const foreign = this.db.prepare(`PRAGMA foreign_key_list("${escaped}")`).all() as Array<{ table: string }>;
      if (foreign.some(key => key.table === 'chat_timeline_slots')) throw new Error('Unsupported foreign key to chat_timeline_slots');
    }
    const dependent = this.db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='chat_timeline_slots' AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name").all() as Array<{ sql: string }>;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(`
        CREATE TABLE chat_timeline_slots_ui_v2 (
          session_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('user','text','image','voice','ui')),
          position INTEGER NOT NULL CHECK(position >= 0),
          PRIMARY KEY(session_id,turn_id,item_id), UNIQUE(session_id,turn_id,position)
        );
        INSERT INTO chat_timeline_slots_ui_v2 SELECT session_id,turn_id,item_id,kind,position FROM chat_timeline_slots;
        DROP TABLE chat_timeline_slots;
        ALTER TABLE chat_timeline_slots_ui_v2 RENAME TO chat_timeline_slots;
      `);
      for (const { sql } of dependent) this.db.exec(sql);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private migrateLegacyDelivery(): void {
    const schema = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='message_outcomes'").get() as { sql: string };
    const legacyOutcomes = schema.sql.includes("'replaced'");
    const legacyDrafts = this.db.prepare(`
      SELECT 1 FROM sqlite_master WHERE type='table'
      AND name IN ('failed_submissions', 'retry_attempts', 'deleted_failures') LIMIT 1
    `).get();
    if (!legacyOutcomes && !legacyDrafts) return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (legacyOutcomes) {
        // Retire the old local input as well as its marker. A source with
        // independent native, inbound, or delivery evidence remains valid.
        const retired = this.db.prepare(`
          DELETE FROM message_meta WHERE id IN (
            SELECT message_id FROM message_outcomes o WHERE o.status='replaced'
              AND NOT EXISTS (SELECT 1 FROM input_segments WHERE message_id=o.message_id)
              AND NOT EXISTS (SELECT 1 FROM post_sources_v1 WHERE message_id=o.message_id)
              AND NOT EXISTS (SELECT 1 FROM post_receipts_v1 WHERE message_id=o.message_id)
              AND NOT EXISTS (SELECT 1 FROM matrix_sources WHERE message_id=o.message_id)
              AND NOT EXISTS (SELECT 1 FROM keet_sources WHERE message_id=o.message_id)
              AND NOT EXISTS (SELECT 1 FROM delivery_attempts WHERE operation_id=o.message_id)
          ) RETURNING id
        `).all() as Array<{ id: string }>;
        const deleteRejection = this.db.prepare('DELETE FROM rejected_inputs WHERE message_id=?');
        for (const { id } of retired) deleteRejection.run(id);
        this.db.exec(`
          CREATE TABLE message_outcomes_attachment_only (
            message_id TEXT PRIMARY KEY REFERENCES message_meta(id) ON DELETE CASCADE,
            status TEXT NOT NULL CHECK(status = 'attachment-error'),
            error TEXT
          );
          INSERT INTO message_outcomes_attachment_only SELECT message_id,status,error FROM message_outcomes
            WHERE status='attachment-error';
          DROP TABLE message_outcomes;
          ALTER TABLE message_outcomes_attachment_only RENAME TO message_outcomes;
        `);
      }
      this.db.exec(`
        DROP TABLE IF EXISTS failed_submissions;
        DROP TABLE IF EXISTS retry_attempts;
        DROP TABLE IF EXISTS deleted_failures;
      `);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private transaction<T>(callback: () => T | Promise<T>, beforeCommit?: () => void): Promise<T> {
    if (this.closePromise) return Promise.reject(new Error('Session store is closed'));
    const result = this.writes.then(async () => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const value = await callback();
        beforeCommit?.();
        this.db.exec('COMMIT');
        return value;
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    });
    this.writes = result.catch(() => undefined);
    return result;
  }

  async writeMediaIndex(collectionId: string, entries: readonly MediaIndexEntry[], publish?: MediaIndexView, beforeCommit?: () => void, sessionId?: string): Promise<void> {
    await this.transaction(() => writeMediaIndex(this.db, collectionId, entries, publish, sessionId), beforeCommit);
  }

  private liveMediaCollection(sessionId: string, historyId: string): string {
    if (!this.db.prepare('SELECT 1 FROM chat_history_generations WHERE session_id=? AND history_id=?').get(sessionId, historyId)) {
      throw new HistoryScanMismatch('Live media generation changed');
    }
    return historyMediaCollection(sessionId, historyId);
  }

  async voiceMembersForItem(sessionId: string, historyId: string, turnId: string, itemId: string, afterEntryId = 0) {
    if (!Number.isSafeInteger(afterEntryId) || afterEntryId < 0) throw new RangeError('Invalid voice entry cursor');
    // The turn index also satisfies the rowid ordering but walks unrelated voices.
    return this.transaction(() => this.db.prepare(`SELECT entry_id AS entryId,message_id AS messageId,created_at AS createdAt,voice_title AS title
      FROM chat_media_entries INDEXED BY chat_media_entries_voice_item
      WHERE collection_id=? AND owner_session=? AND turn_id=? AND kind='voice' AND native_item_id=?
      AND entry_id>? ORDER BY entry_id LIMIT 8`).all(this.liveMediaCollection(sessionId, historyId), sessionId, turnId, itemId, afterEntryId) as Array<{ entryId: number; messageId: string; createdAt: number; title: string | null }>);
  }

  /** Apply one observed item's membership changes without inspecting its turn's other members. */
  async updateLiveMediaMembers(sessionId: string, historyId: string, turnId: string, changes: {
    remove: readonly LiveMediaMember[];
    upsert: readonly Exclude<MediaIndexEntry, { kind: 'photo' }>[];
  }, beforeCommit: () => void): Promise<void> {
    if (!sessionId || !turnId || [...changes.remove, ...changes.upsert].some(entry =>
      entry.turnId !== turnId || (entry.kind !== 'file' && entry.kind !== 'voice') || !entry.messageId ||
      (entry.kind === 'file' && !entry.attachmentId))) {
      throw new Error('Live media member is outside its turn or missing its identity');
    }
    await this.transaction(() => {
      const collection = this.liveMediaCollection(sessionId, historyId);
      const remove = this.db.prepare(`DELETE FROM chat_media_entries
        WHERE collection_id=? AND kind=? AND identity=? AND owner_session=? AND turn_id=?`);
      for (const entry of changes.remove) remove.run(collection, entry.kind, mediaIndexIdentity(entry), sessionId, turnId);

      // An identity collision is not authority to change an unowned or shared entry.
      const protectedMember = this.db.prepare(`SELECT 1 FROM chat_media_entries
        WHERE collection_id=? AND kind=? AND identity=? AND (owner_session IS NOT ? OR turn_id IS NOT ?)`);
      const owned = changes.upsert.filter(entry => !protectedMember.get(collection, entry.kind, mediaIndexIdentity(entry), sessionId, turnId));
      if (owned.length) writeMediaIndex(this.db, collection, owned, undefined, sessionId);
    }, beforeCommit);
  }

  /** Replace the complete set of the specified media kinds for one observed turn. */
  async replaceMediaIndexTurn(collectionId: string, turnId: string, kinds: readonly MediaIndexEntry['kind'][],
    entries: readonly MediaIndexEntry[], sessionId: string, beforeCommit?: () => void): Promise<void> {
    if (!sessionId || !turnId || !kinds.length || entries.some(entry => entry.turnId !== turnId || !kinds.includes(entry.kind))) {
      throw new Error('Media replacement contains entries outside its turn or kinds');
    }
    await this.transaction(() => {
      const retained = JSON.stringify(entries.map(entry => [entry.kind, mediaIndexIdentity(entry)]));
      this.db.prepare(`DELETE FROM chat_media_entries WHERE collection_id=? AND owner_session=? AND turn_id=? AND kind IN (${kinds.map(() => '?').join(',')})
        AND (kind,identity) NOT IN (SELECT value->>0,value->>1 FROM json_each(?))`).run(collectionId, sessionId, turnId, ...kinds, retained);
      if (entries.length) writeMediaIndex(this.db, collectionId, entries, undefined, sessionId);
    }, beforeCommit);
  }

  /** Discard one batch from a collection after its replacement is published. */
  async pruneUnpublishedMediaIndex(collectionId: string): Promise<number> {
    return this.transaction(() => Number(this.db.prepare(`
      DELETE FROM chat_media_entries WHERE rowid IN (
        SELECT rowid FROM chat_media_entries WHERE collection_id=?
        AND NOT EXISTS(SELECT 1 FROM chat_media_publications WHERE collection_id=?) LIMIT 128
      )
    `).run(collectionId, collectionId).changes));
  }

  async markChatItemCompleted(turnId: string, itemId: string): Promise<void> {
    await this.transaction(() => { this.db.prepare('INSERT OR IGNORE INTO chat_completed_items(turn_id,item_id) VALUES(?,?)').run(turnId,itemId); });
  }
  async completedChatItems(turnId: string, itemIds?: readonly string[]): Promise<Set<string>> {
    if (itemIds && itemIds.length > 100) throw new RangeError('Too many native item IDs');
    return this.transaction(() => {
      const rows = itemIds
        ? this.db.prepare('SELECT item_id FROM chat_completed_items WHERE turn_id=? AND item_id IN (SELECT value FROM json_each(?))').all(turnId, JSON.stringify(itemIds))
        : this.db.prepare('SELECT item_id FROM chat_completed_items WHERE turn_id=?').all(turnId);
      return new Set(rows.map(row => String(row.item_id)));
    });
  }

  async recordTimelineSlot(sessionId: string, turnId: string, itemId: string, kind: 'user' | 'text' | 'image' | 'voice' | 'ui'): Promise<void> {
    await this.transaction(() => {
      const previous = this.db.prepare('SELECT kind FROM chat_timeline_slots WHERE session_id=? AND turn_id=? AND item_id=?').get(sessionId, turnId, itemId) as { kind: string } | undefined;
      if (previous) { if (previous.kind !== kind) throw identityConflict(); return; }
      this.db.prepare('INSERT INTO chat_timeline_slots(session_id,turn_id,item_id,kind,position) SELECT ?,?,?,?,COALESCE(MAX(position)+1,0) FROM chat_timeline_slots WHERE session_id=? AND turn_id=?').run(sessionId, turnId, itemId, kind, sessionId, turnId);
    });
  }
  async timelineSlots(sessionId: string, turnId: string, itemIds?: readonly string[]): Promise<Array<{ itemId: string; kind: 'user' | 'text' | 'image' | 'voice' | 'ui'; position: number }>> {
    if (itemIds && itemIds.length > 100) throw new RangeError('Too many native item IDs');
    return this.transaction(() => {
      const rows = itemIds
        ? this.db.prepare(`SELECT item_id,kind,position FROM json_each(?) AS ids CROSS JOIN chat_timeline_slots AS s
            WHERE s.session_id=? AND s.turn_id=? AND s.item_id=ids.value ORDER BY s.position`).all(JSON.stringify([...new Set(itemIds)]), sessionId, turnId)
        : this.db.prepare('SELECT item_id,kind,position FROM chat_timeline_slots WHERE session_id=? AND turn_id=? ORDER BY position').all(sessionId, turnId);
      return (rows as Array<{ item_id: string; kind: 'user' | 'text' | 'image' | 'voice' | 'ui'; position: number }>)
        .map(row => ({ itemId: row.item_id, kind: row.kind, position: row.position }));
    });
  }

  async chatSyncGeneration(sessionId: string): Promise<string> {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT history_id FROM chat_history_generations WHERE session_id=?').get(sessionId);
      if (row) return String(row.history_id);
      const historyId = randomUUID();
      this.db.prepare('INSERT INTO chat_history_generations(session_id,history_id) VALUES(?,?)').run(sessionId, historyId);
      return historyId;
    });
  }

  /** Replace the affected session's derived state after an observed native history change. */
  async replaceChatSyncGeneration(sessionId: string, expectedHistoryId: string, beforeCommit: () => void): Promise<string> {
    return this.transaction(() => {
      const historyId = randomUUID();
      // Updating in place leaves retired index rows in existing databases untouched.
      const result = this.db.prepare('UPDATE chat_history_generations SET history_id=? WHERE session_id=? AND history_id=?')
        .run(historyId, sessionId, expectedHistoryId);
      if (result.changes !== 1) throw new HistoryScanMismatch('History generation changed before rebuild');
      this.db.prepare('DELETE FROM chat_sync_checkpoints WHERE session_id=?').run(sessionId);
      this.db.prepare('DELETE FROM chat_media_scan WHERE session_id=?').run(sessionId);
      this.db.prepare("DELETE FROM chat_media_publications WHERE kind='live' AND session_id=?").run(sessionId);
      return historyId;
    }, beforeCommit);
  }

  private readNativeChatSyncProgress(sessionId: string, historyId: string): NativeChatSyncProgress {
    const row = this.db.prepare(`
      SELECT c.before_cursor,c.after_message_id,c.newer_after,c.newer_message_id,c.source_search,c.s2_position,c.s2_digest,c.empty_stream
      FROM chat_history_generations g LEFT JOIN chat_sync_checkpoints c USING(session_id)
      WHERE g.session_id=? AND g.history_id=?
    `).get(sessionId, historyId) as { before_cursor: string | null; after_message_id: string | null; newer_after: string | null;
      newer_message_id: string | null; source_search: string | null; s2_position: number | null; s2_digest: Uint8Array | null; empty_stream: number | null } | undefined;
    if (!row) throw new HistoryScanMismatch('Chat sync generation changed');
    return {
      older: row.before_cursor === null ? null : { ...JSON.parse(row.before_cursor), afterMessageId: row.after_message_id },
      newer: row.newer_after === null ? null : { ...JSON.parse(row.newer_after), lastMessageId: row.newer_message_id },
      search: row.source_search === null ? null : JSON.parse(row.source_search),
      upstream: row.s2_position === null ? (row.empty_stream ? 'empty' : null)
        : { position: row.s2_position, digest: Buffer.from(row.s2_digest!).toString('hex') },
    };
  }

  async nativeChatSyncProgress(sessionId: string, historyId: string): Promise<NativeChatSyncProgress> {
    return this.transaction(() => this.readNativeChatSyncProgress(sessionId, historyId));
  }

  /** A stale page must reconcile with the winning cursor before another attempt. */
  async advanceNativeChatSync(sessionId: string, historyId: string, expected: NativeChatSyncProgress,
    change: Partial<NativeChatSyncProgress>): Promise<NativeChatSyncProgress> {
    return this.transaction(() => {
      const current = this.readNativeChatSyncProgress(sessionId, historyId);
      if (!isDeepStrictEqual(current, expected)) throw new HistoryScanMismatch('Chat sync checkpoint changed');
      const next = { ...current, ...change };
      if (('older' in change || 'newer' in change) && !change.upstream) throw new HistoryScanMismatch('Missing S2 publication proof');
      const previous = current.upstream;
      const proof = next.upstream;
      const anchor = proof && proof !== 'empty' ? proof : null;
      if ((anchor && (!Number.isSafeInteger(anchor.position) || anchor.position < 0 || !/^[0-9a-f]{64}$/u.test(anchor.digest)))
        || (previous && !proof) || (previous && previous !== 'empty' && (!anchor || anchor.position < previous.position
          || (anchor.position === previous.position && anchor.digest !== previous.digest)))) throw new HistoryScanMismatch('Chat sync S2 boundary changed');
      const { afterMessageId, ...older } = next.older ?? { afterMessageId: null };
      const { lastMessageId, ...newer } = next.newer ?? { lastMessageId: null };
      this.db.prepare(`
        INSERT INTO chat_sync_checkpoints(session_id,before_cursor,after_message_id,newer_after,newer_message_id,source_search,s2_position,s2_digest,empty_stream)
        VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(session_id) DO UPDATE SET before_cursor=excluded.before_cursor,after_message_id=excluded.after_message_id,
          newer_after=excluded.newer_after,newer_message_id=excluded.newer_message_id,source_search=excluded.source_search,
          s2_position=excluded.s2_position,s2_digest=excluded.s2_digest,empty_stream=excluded.empty_stream
      `).run(sessionId, next.older ? JSON.stringify(older) : null, afterMessageId, next.newer ? JSON.stringify(newer) : null, lastMessageId,
        next.search ? JSON.stringify(next.search) : null, anchor?.position ?? null, anchor ? Buffer.from(anchor.digest, 'hex') : null, Number(proof === 'empty'));
      return next;
    });
  }

  private readMediaScan(sessionId: string, historyId: string): MediaScanState {
    const row = this.db.prepare(`SELECT m.position FROM chat_history_generations g
      LEFT JOIN chat_media_scan m USING(session_id) WHERE g.session_id=? AND g.history_id=?`).get(sessionId, historyId);
    if (!row) throw new HistoryScanMismatch('Media scan generation changed');
    const position = row.position ? JSON.parse(String(row.position)) : { nextTurnCursor: null, latest: null, complete: false, current: null };
    return { historyId, ...position };
  }

  async mediaScanState(sessionId: string, historyId: string): Promise<MediaScanState> {
    return this.transaction(() => this.readMediaScan(sessionId, historyId));
  }

  private checkMediaScan(sessionId: string, expected: MediaScanState): void {
    if (!isDeepStrictEqual(this.readMediaScan(sessionId, expected.historyId), expected)) throw new HistoryScanMismatch('Media scan position changed');
  }

  private saveMediaScan(sessionId: string, next: MediaScanState): MediaScanState {
    const { historyId: _, ...position } = next;
    this.db.prepare(`INSERT INTO chat_media_scan(session_id,position) VALUES(?,?)
      ON CONFLICT(session_id) DO UPDATE SET position=excluded.position`).run(sessionId, JSON.stringify(position));
    return next;
  }

  /** Re-entering the same turn after an edit starts a fresh membership pass. */
  async beginMediaTurn(sessionId: string, expected: MediaScanState, anchor: NativeTurnAnchor, photoCollection: string,
    guard: () => void): Promise<MediaScanState> {
    return this.transaction(() => {
      this.checkMediaScan(sessionId, expected);
      if (!anchor.turnId || !anchor.turnCursor || !photoCollection || photoCollection === historyMediaCollection(sessionId, expected.historyId)
        || (expected.current && expected.current.turnId !== anchor.turnId)) throw new HistoryScanMismatch('Invalid media turn');
      return this.saveMediaScan(sessionId, { ...expected, complete: false, current: { ...anchor, photoCollection,
        pass: randomUUID(), page: { phase: 'source', cursor: null } } });
    }, guard);
  }

  async advanceMediaPage(sessionId: string, expected: MediaScanState, page: MediaPagePosition, entries: readonly MediaIndexEntry[],
    guard: () => void): Promise<MediaScanState> {
    return this.transaction(() => {
      this.checkMediaScan(sessionId, expected);
      const turn = expected.current;
      if (!turn || turn.page.phase === 'end' || entries.some(entry => entry.turnId !== turn.turnId)
        || (page.phase === 'source' && (entries.length || turn.page.phase !== 'source' || !page.cursor))
        || (page.phase === 'items' && (!page.firstSourceId || !Number.isSafeInteger(page.sourceOffset) || page.sourceOffset < 0
          || (page.cursor === null && page.sourceOffset !== 0)
          || (turn.page.phase === 'items' && (turn.page.firstSourceId !== page.firstSourceId || turn.page.sourceOffset > page.sourceOffset))))) {
        throw new HistoryScanMismatch('Invalid media page');
      }
      const live = historyMediaCollection(sessionId, expected.historyId);
      writeMediaIndex(this.db, turn.photoCollection, entries.filter(entry => entry.kind === 'photo'), undefined, sessionId, turn.pass);
      writeMediaIndex(this.db, live, entries.filter(entry => entry.kind !== 'photo'), undefined, sessionId, turn.pass);
      return this.saveMediaScan(sessionId, { ...expected, current: { ...turn, page } });
    }, guard);
  }

  private staleNativeMedia(sessionId: string, state: MediaScanState, limit: number): number[] {
    if (state.current?.page.phase !== 'end') throw new HistoryScanMismatch('Media scan has more items');
    const { turnId, pass, photoCollection } = state.current;
    return this.unseenTurnMediaIds(sessionId, turnId, pass, [
      { collectionId: photoCollection, kinds: ['photo'] },
      { collectionId: historyMediaCollection(sessionId, state.historyId), kinds: ['file', 'voice'] },
    ], limit);
  }

  async pruneMediaTurn(sessionId: string, expected: MediaScanState, guard: () => void): Promise<number> {
    return this.transaction(() => {
      this.checkMediaScan(sessionId, expected);
      return this.removeMediaIds(this.staleNativeMedia(sessionId, expected, 128));
    }, guard);
  }

  /** The owner checks the native end or active boundary before publishing. */
  private publishScannedMedia(sessionId: string, state: MediaScanState, view: LivePublication): MediaScanState {
    if (state.current || state.nextTurnCursor !== null || view.sessionId !== sessionId || view.collectionId !== historyMediaCollection(sessionId, state.historyId)) {
      throw new HistoryScanMismatch('Invalid media publication boundary');
    }
    if (state.complete && !this.db.prepare("SELECT 1 FROM chat_media_publications WHERE kind='live' AND session_id=? AND collection_id=?").get(sessionId, view.collectionId)) {
      throw new HistoryScanMismatch('Completed media scan has no publication');
    }
    writeMediaIndex(this.db, view.collectionId, [], view);
    return { ...state, complete: true };
  }

  async finishMediaTurn(sessionId: string, expected: MediaScanState, nextTurnCursor: string | null, tail: MediaTurnTail | null,
    view: LivePublication | undefined, guard: () => void): Promise<MediaScanState> {
    return this.transaction(() => {
      this.checkMediaScan(sessionId, expected);
      if (this.staleNativeMedia(sessionId, expected, 1).length) throw new HistoryScanMismatch('Unreconciled media at end of turn');
      // Older turns can advance without replacing the newest covered native boundary.
      const turn = expected.current!;
      if (tail && ((tail.lastItemId !== null && (typeof tail.lastItemId !== 'string' || !tail.lastItemId.length))
        || !/^[0-9a-f]{64}$/u.test(tail.lastPageHash))) throw new HistoryScanMismatch('Invalid media tail');
      const latest = tail ? { turnId: turn.turnId, turnCursor: turn.turnCursor, lastItemId: tail.lastItemId, lastPageHash: tail.lastPageHash } : expected.latest;
      const next = { ...expected, current: null, nextTurnCursor, latest };
      return this.saveMediaScan(sessionId, view ? this.publishScannedMedia(sessionId, next, view) : next);
    }, guard);
  }

  async publishMediaBoundary(sessionId: string, expected: MediaScanState, view: LivePublication, guard: () => void): Promise<MediaScanState> {
    return this.transaction(() => {
      this.checkMediaScan(sessionId, expected);
      return this.saveMediaScan(sessionId, this.publishScannedMedia(sessionId, expected, view));
    }, guard);
  }

  private unseenTurnMediaIds(sessionId: string, turnId: string, pass: string, targets: readonly HistoryMediaTarget[], limit: number): number[] {
    const ids = new Set<number>();
    for (const { collectionId, kinds } of targets) for (const kind of kinds) {
      // Two index ranges skip all rows marked by this pass, including when none are stale.
      for (const op of ['<', '>']) {
        const rows = this.db.prepare(`SELECT entry_id FROM chat_media_entries
          WHERE collection_id=? AND owner_session=? AND turn_id=? AND kind=? AND scan_pass ${op} ? LIMIT ?`)
          .all(collectionId, sessionId, turnId, kind, pass, limit - ids.size);
        for (const row of rows) ids.add(Number(row.entry_id));
        if (ids.size === limit) return [...ids];
      }
    }
    return [...ids];
  }

  private removeMediaIds(ids: readonly number[]): number {
    const remove = this.db.prepare('DELETE FROM chat_media_entries WHERE entry_id=?');
    for (const id of ids) remove.run(id);
    return ids.length;
  }

  private async revision(): Promise<number> {
    return this.transaction(() => Number((this.db.prepare('SELECT COALESCE(MAX(revision), 0) AS value FROM message_revisions').get() as { value: number }).value));
  }

  async admit(id: string, input: string, images: readonly StoredImage[] = [], shared?: { sessionId: string; input: Submission }, authorize?: () => Promise<void>, beforeCommit?: () => void, fileScope?: { ownerId: string; sessionId: string; files: StoredFile[] }, nativeDelivery = false): Promise<MessageMeta> {
    return this.transaction(async () => {
      if (nativeDelivery && !shared) throw new Error('Native delivery requires a shared identity');
      this.assertNotRetired(id);
      this.assertPathsNotRetired(fileScope?.files ?? []);
      this.assertPathsNotRetired(images);
      // The transaction may have waited behind other writes after admission began.
      if (authorize) await authorize();
      const reservedFiles = this.db.prepare('SELECT owner_id,session_id,status FROM file_upload_operations WHERE operation_id=?').get(id) as { owner_id: string; session_id: string; status: string } | undefined;
      if (reservedFiles && (reservedFiles.status !== 'complete' || !fileScope || fileScope.ownerId !== reservedFiles.owner_id || fileScope.sessionId !== reservedFiles.session_id)) throw identityConflict();
      const fingerprint = createHash('sha256').update(JSON.stringify([input, images.map((image) => image.id).sort()])).digest('hex');
      const existing = this.db.prepare('SELECT sequence,id,created,fingerprint FROM message_meta WHERE id=?').get(id) as { sequence: number; id: string; created: number; fingerprint: string | null } | undefined;
      if (existing) {
        const pending = this.db.prepare('SELECT input FROM pending_inputs WHERE message_id=?').get(id) as { input: string } | undefined;
        if ((existing.fingerprint && existing.fingerprint !== fingerprint) || (pending && pending.input !== input)) throw identityConflict();
        const oldImages = this.db.prepare('SELECT id FROM input_images WHERE operation_id=? ORDER BY id').all(id).map((row) => String((row as { id: string }).id));
        const newImages = images.map((image) => image.id).sort();
        if (JSON.stringify(oldImages) !== JSON.stringify(newImages)) throw identityConflict();
        return this.meta(existing);
      }
      if (shared) {
        const row = this.db.prepare('SELECT owner_id,session_id,payload FROM staged_files WHERE operation_id=?').get(id) as { owner_id: string; session_id: string; payload: string } | undefined;
        const staged = row ? JSON.parse(row.payload) as StagedFiles : undefined;
        if (fileScope) {
          if (!row || row.owner_id !== fileScope.ownerId || row.session_id !== shared.sessionId || fileScope.sessionId !== shared.sessionId || JSON.stringify(staged?.files) !== JSON.stringify(fileScope.files) || JSON.stringify(staged?.refs) !== JSON.stringify(shared.input.files)) throw identityConflict();
          if (fileScope.files.length > 6 || fileScope.files.reduce((sum, file) => sum + file.size, 0) > 200_000_000 || fileScope.files.some((file, index) => {
            const ref = staged!.refs[index];
            return file.operation_id !== id || file.owner_id !== fileScope.ownerId || file.session_id !== fileScope.sessionId || file.position !== index || file.size < 0 || file.size > 100_000_000 || !ref || ref.attachmentId !== file.id || ref.name !== file.name || ref.mediaType !== file.media_type || ref.size !== file.size || ref.availability !== 'available';
          })) throw identityConflict();
        } else if (row || shared.input.files?.length) throw identityConflict();
      }
      if (shared) {
        const sharedFingerprint = createHash('sha256').update(JSON.stringify(shared.input)).digest('hex');
        const reserved = this.db.prepare('SELECT session_id,fingerprint FROM shared_submissions WHERE operation_id=?').get(id) as { session_id: string; fingerprint: string } | undefined;
        if (reserved) {
          const attempt = this.db.prepare('SELECT state FROM delivery_attempts WHERE operation_id=?').get(id) as { state: string } | undefined;
          if (!nativeDelivery || reserved.session_id !== shared.sessionId || reserved.fingerprint !== sharedFingerprint || attempt?.state !== 'unknown') throw identityConflict();
        } else {
          this.db.prepare('INSERT INTO shared_submissions(operation_id,session_id,fingerprint) VALUES(?,?,?)').run(id, shared.sessionId, sharedFingerprint);
          if (nativeDelivery) this.db.prepare("INSERT INTO delivery_attempts(operation_id,attempt,state) VALUES(?,1,'unknown')").run(id);
        }
      }
      const created = Date.now();
      this.db.prepare('INSERT INTO message_meta(id,created,fingerprint) VALUES(?,?,?)').run(id, created, fingerprint);
      if (!nativeDelivery) this.db.prepare('INSERT INTO pending_inputs(message_id,input) VALUES(?,?)').run(id, input);
      for (const image of images) {
        this.db.prepare('INSERT INTO input_images(id,operation_id,name,media_type,path) VALUES(?,?,?,?,?)')
          .run(image.id, id, image.name, image.media_type, image.path);
      }
      // JSON strings preserve even isolated surrogate code units through SQLite UTF-8.
      for (const file of fileScope?.files ?? []) this.db.prepare('INSERT INTO input_files(id,operation_id,owner_id,session_id,position,name,media_type,size,path) VALUES(?,?,?,?,?,?,?,?,?)').run(file.id,id,file.owner_id,file.session_id,file.position,JSON.stringify(file.name),JSON.stringify(file.media_type),file.size,file.path);
      this.addRevision(id);
      return this.meta(this.db.prepare('SELECT sequence,id,created FROM message_meta WHERE id=?').get(id) as { sequence: number; id: string; created: number });
    }, beforeCommit);
  }

  private reservation(operationId: string, ownerId: string, sessionId: string): FileReservation | undefined {
    const retired = this.db.prepare('SELECT owner_id,session_id FROM file_upload_retirements WHERE operation_id=?').get(operationId) as { owner_id: string; session_id: string } | undefined;
    if (retired) { if (retired.owner_id === ownerId && retired.session_id === sessionId) throw new FileOperationRetired(); return undefined; }
    const row = this.db.prepare('SELECT manifest,status,dir_key FROM file_upload_operations WHERE operation_id=? AND owner_id=? AND session_id=?').get(operationId, ownerId, sessionId) as { manifest: string; status: 'uploading' | 'complete'; dir_key: string } | undefined;
    if (!row) return undefined;
    const files = this.db.prepare('SELECT file_id,position,digest,path,attachment_id FROM file_upload_files WHERE operation_id=? ORDER BY position').all(operationId) as FileReservationRow[];
    const staged = row.status === 'complete' ? this.db.prepare('SELECT payload FROM staged_files WHERE operation_id=? AND owner_id=? AND session_id=?').get(operationId, ownerId, sessionId) as { payload: string } | undefined : undefined;
    if (row.status === 'complete' && !staged) throw new Error('Completed file staging unavailable');
    return { manifest: JSON.parse(row.manifest), status: row.status, dirKey: row.dir_key, files, ...(staged ? { staged: JSON.parse(staged.payload) } : {}) };
  }
  async fileReservation(operationId: string, ownerId: string, sessionId: string): Promise<FileReservation | undefined> {
    return this.transaction(() => this.reservation(operationId, ownerId, sessionId));
  }
  private fileOperationIdentityTaken(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM staged_files WHERE operation_id=? UNION ALL SELECT 1 FROM message_meta WHERE id=? UNION ALL SELECT 1 FROM shared_submissions WHERE operation_id=? UNION ALL SELECT 1 FROM file_upload_retirements WHERE operation_id=? LIMIT 1').get(id, id, id, id);
  }
  private assertNotRetired(id: string): void {
    if (this.db.prepare('SELECT 1 FROM file_upload_retirements WHERE operation_id=?').get(id)) throw identityConflict();
  }
  private assertPathsNotRetired(files: readonly { path: string }[]): void {
    for (const file of files) {
      const path = resolve(file.path);
      const key = fileDirectoryKey(path);
      if (!key) continue;
      const row = this.db.prepare('SELECT f.path,r.operation_id AS retired FROM file_upload_operations o LEFT JOIN file_upload_retirements r ON r.operation_id=o.operation_id LEFT JOIN file_upload_files f ON f.operation_id=o.operation_id AND f.path=? WHERE o.dir_key=?').get(path,key) as { path: string | null; retired: string | null } | undefined;
      if (!row?.path || row.retired) throw identityConflict();
    }
  }
  async reserveFiles(manifest: FileManifest, ownerId: string, dirKey: string, beforeCommit?: () => void): Promise<FileReservation> {
    return this.transaction(() => {
      const previous = this.reservation(manifest.operationId, ownerId, manifest.sessionId);
      if (previous) {
        if (JSON.stringify(previous.manifest) !== JSON.stringify(manifest) || (previous.status === 'uploading' && this.fileOperationIdentityTaken(manifest.operationId))) throw identityConflict();
        this.db.prepare('UPDATE file_upload_operations SET updated_at=? WHERE operation_id=?').run(Date.now(), manifest.operationId);
        return previous;
      }
      if (this.db.prepare('SELECT 1 FROM file_upload_operations WHERE operation_id=? UNION ALL SELECT 1 FROM file_upload_retirements WHERE operation_id=?').get(manifest.operationId, manifest.operationId)) throw new FileOperationNotFound();
      if (this.fileOperationIdentityTaken(manifest.operationId)) throw identityConflict();
      const now = Date.now();
      this.db.prepare("INSERT INTO file_upload_operations(operation_id,owner_id,session_id,manifest,status,created_at,updated_at,dir_key) VALUES(?,?,?,?, 'uploading',?,?,?)").run(manifest.operationId, ownerId, manifest.sessionId, JSON.stringify(manifest), now, now, dirKey);
      const insert = this.db.prepare('INSERT INTO file_upload_files(operation_id,file_id,position,name,media_type,size) VALUES(?,?,?,?,?,?)');
      manifest.files.forEach((file, position) => insert.run(manifest.operationId, file.id, position, JSON.stringify(file.name), JSON.stringify(file.mediaType), file.size));
      return this.reservation(manifest.operationId, ownerId, manifest.sessionId)!;
    }, beforeCommit);
  }
  async recordFileUpload(manifest: FileManifest, ownerId: string, fileId: string, uploaded: { digest: string; path: string; attachmentId: string }, beforeCommit?: () => void): Promise<void> {
    await this.transaction(() => {
      const op = this.reservation(manifest.operationId, ownerId, manifest.sessionId);
      if (!op) throw new FileOperationNotFound();
      if (JSON.stringify(op.manifest) !== JSON.stringify(manifest)) throw identityConflict();
      const file = op.files.find(row => row.file_id === fileId);
      if (!file) throw identityConflict();
      if (fileDirectoryKey(uploaded.path) !== op.dirKey || basename(uploaded.path) !== `p${file.position}-${uploaded.digest}.file`) throw identityConflict();
      if (file.digest !== null) {
        if (file.digest !== uploaded.digest || file.attachment_id !== uploaded.attachmentId) throw identityConflict();
        this.db.prepare('UPDATE file_upload_operations SET updated_at=? WHERE operation_id=?').run(Date.now(), manifest.operationId);
        return;
      }
      if (op.status !== 'uploading') throw identityConflict();
      this.db.prepare('UPDATE file_upload_files SET digest=?,path=?,attachment_id=?,uploaded_at=? WHERE operation_id=? AND file_id=? AND digest IS NULL').run(uploaded.digest, uploaded.path, uploaded.attachmentId, Date.now(), manifest.operationId, fileId);
      this.db.prepare('UPDATE file_upload_operations SET updated_at=? WHERE operation_id=?').run(Date.now(), manifest.operationId);
    }, beforeCommit);
  }
  async completeFileReservation(manifest: FileManifest, ownerId: string, payload: StagedFiles, beforeCommit?: () => void): Promise<StagedFiles> {
    return this.transaction(() => {
      const op = this.reservation(manifest.operationId, ownerId, manifest.sessionId);
      if (!op) throw new FileOperationNotFound();
      if (JSON.stringify(op.manifest) !== JSON.stringify(manifest)) throw identityConflict();
      if (op.status === 'complete') { if (JSON.stringify(op.staged) !== JSON.stringify(payload)) throw identityConflict(); this.db.prepare('UPDATE file_upload_operations SET updated_at=? WHERE operation_id=?').run(Date.now(), manifest.operationId); return op.staged!; }
      if (op.files.length !== payload.files.length || op.files.some((file, index) => !file.digest || file.path !== payload.files[index]?.path || file.attachment_id !== payload.files[index]?.id)) throw identityConflict();
      if (this.fileOperationIdentityTaken(manifest.operationId)) throw identityConflict();
      const fingerprint = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
      this.db.prepare('INSERT INTO staged_files(operation_id,owner_id,session_id,fingerprint,payload) VALUES(?,?,?,?,?)').run(manifest.operationId, ownerId, manifest.sessionId, fingerprint, JSON.stringify(payload));
      this.db.prepare("UPDATE file_upload_operations SET status='complete',updated_at=? WHERE operation_id=?").run(Date.now(), manifest.operationId);
      return payload;
    }, beforeCommit);
  }
  async hasFileDirectoryKey(key: string): Promise<boolean> {
    return this.transaction(() => !!this.db.prepare('SELECT 1 FROM file_upload_operations WHERE dir_key=?').get(key));
  }
  async stageFiles(operationId: string, ownerId: string, sessionId: string, fingerprint: string, payload: StagedFiles, beforeCommit?: () => void): Promise<void> {
    await this.transaction(() => {
      this.assertNotRetired(operationId);
      this.assertPathsNotRetired(payload.files);
      if (this.db.prepare('SELECT 1 FROM file_upload_operations WHERE operation_id=?').get(operationId)) throw identityConflict();
      const old = this.db.prepare('SELECT owner_id,session_id,fingerprint FROM staged_files WHERE operation_id=?').get(operationId) as { owner_id: string; session_id: string; fingerprint: string } | undefined;
      if (old) { if (old.owner_id !== ownerId || old.session_id !== sessionId || old.fingerprint !== fingerprint) throw identityConflict(); return; }
      if (this.db.prepare('SELECT 1 FROM message_meta WHERE id=? UNION ALL SELECT 1 FROM shared_submissions WHERE operation_id=? LIMIT 1').get(operationId,operationId)) throw identityConflict();
      this.db.prepare('INSERT INTO staged_files(operation_id,owner_id,session_id,fingerprint,payload) VALUES(?,?,?,?,?)').run(operationId,ownerId,sessionId,fingerprint,JSON.stringify(payload));
    }, beforeCommit);
  }
  async stagedFiles(operationId: string, ownerId: string, sessionId: string): Promise<StagedFiles | undefined> {
    return this.transaction(() => { const row = this.db.prepare('SELECT payload FROM staged_files WHERE operation_id=? AND owner_id=? AND session_id=?').get(operationId,ownerId,sessionId) as { payload: string } | undefined; return row ? JSON.parse(row.payload) : undefined; });
  }
  async file(id: string, ownerId: string, sessionId: string): Promise<StoredFile | undefined> {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM input_files WHERE id=? AND owner_id=? AND session_id=?').get(id,ownerId,sessionId) as StoredFile | undefined;
      if (row) return { ...row, name: JSON.parse(row.name), media_type: JSON.parse(row.media_type) };
      const staged = this.db.prepare('SELECT payload FROM staged_files WHERE owner_id=? AND session_id=?').all(ownerId,sessionId) as Array<{ payload: string }>;
      for (const entry of staged) { const file = (JSON.parse(entry.payload) as StagedFiles).files.find(item => item.id === id); if (file) return file; }
      return undefined;
    });
  }
  async inputFiles(operationId: string, ownerId: string, sessionId: string): Promise<StoredFile[]> {
    return this.transaction(() => (this.db.prepare('SELECT * FROM input_files WHERE operation_id=? AND owner_id=? AND session_id=? ORDER BY position').all(operationId,ownerId,sessionId) as StoredFile[]).map(row => ({ ...row, name: JSON.parse(row.name), media_type: JSON.parse(row.media_type) })));
  }

  async stageImages(operationId: string, sessionId: string, fingerprint: string, payload: StagedImages, beforeCommit?: () => void): Promise<void> {
    await this.transaction(() => {
      this.assertNotRetired(operationId);
      const variants: Array<{ path: string }> = [];
      for (const variant of payload.variants) if ('previewPath' in variant || 'modelPath' in variant) {
        if (!('previewPath' in variant) || !('modelPath' in variant) || typeof variant.previewPath !== 'string' || typeof variant.modelPath !== 'string') throw identityConflict();
        variants.push({ path: variant.previewPath }, { path: variant.modelPath });
      }
      this.assertPathsNotRetired([...payload.images, ...variants]);
      const old = this.db.prepare('SELECT session_id,fingerprint FROM staged_images WHERE operation_id=?').get(operationId) as { session_id: string; fingerprint: string } | undefined;
      if (old) { if (old.session_id !== sessionId || old.fingerprint !== fingerprint) throw identityConflict(); return; }
      if (this.db.prepare('SELECT 1 FROM message_meta WHERE id=? UNION ALL SELECT 1 FROM shared_submissions WHERE operation_id=? LIMIT 1').get(operationId,operationId)) throw identityConflict();
      this.db.prepare('INSERT INTO staged_images(operation_id,session_id,fingerprint,payload) VALUES(?,?,?,?)').run(operationId, sessionId, fingerprint, JSON.stringify(payload));
      const locate = this.db.prepare('INSERT INTO staged_image_attachments(session_id,attachment_id,operation_id,slot) VALUES(?,?,?,?)');
      for (const [slot, image] of payload.images.entries()) locate.run(sessionId, image.id, operationId, slot);
    }, beforeCommit);
  }
  async stagedImages(operationId: string, sessionId: string): Promise<StagedImages | undefined> {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT payload FROM staged_images WHERE operation_id=? AND session_id=?').get(operationId, sessionId) as { payload: string } | undefined;
      return row ? JSON.parse(row.payload) : undefined;
    });
  }
  async assertImageStageActive(operationId: string): Promise<void> {
    await this.transaction(() => this.assertNotRetired(operationId));
  }
  private readStagedImage(id: string, sessionId: string, operationId: string, withVariant: boolean, slot?: number): StagedImageEntry | undefined {
    const row = this.db.prepare(`
      SELECT image.value AS image, json_extract(stage.payload,'$.refs[' || image.key || ']') AS ref,
        CASE WHEN ? THEN json_extract(stage.payload,'$.variants[' || image.key || ']') END AS variant
      FROM staged_images AS stage CROSS JOIN json_each(stage.payload,'$.images') AS image
      WHERE stage.operation_id=? AND stage.session_id=?
        AND ${slot === undefined ? "json_extract(image.value,'$.id')=?" : 'image.key=?'}
    `).get(Number(withVariant), operationId, sessionId, slot ?? id);
    if (typeof row?.image !== 'string' || typeof row.ref !== 'string') return;
    const image = JSON.parse(row.image) as StoredImage;
    const ref = JSON.parse(row.ref) as ImageRef;
    if (image.id !== id || image.operation_id !== operationId || ref.attachmentId !== id) return;
    return { image, ref, variant: typeof row.variant === 'string' ? JSON.parse(row.variant) : {} };
  }

  private advanceStagedImageBackfill(): boolean {
    const state = this.db.prepare(`
      SELECT after_rowid,through_rowid FROM staged_image_attachment_backfill WHERE id=1 AND after_rowid < through_rowid
    `).get() as { after_rowid: number; through_rowid: number } | undefined;
    if (!state) return false;
    const batch = this.db.prepare(`
      SELECT MAX(rowid) AS last FROM (
        SELECT rowid FROM staged_images WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 8
      )
    `).get(state.after_rowid, state.through_rowid);
    const next = Number(batch?.last ?? state.through_rowid);
    this.db.prepare(`
      INSERT OR IGNORE INTO staged_image_attachments(session_id,attachment_id,operation_id,slot)
      SELECT stage.session_id,json_extract(image.value,'$.id'),stage.operation_id,image.key
      FROM staged_images AS stage CROSS JOIN json_each(stage.payload,'$.images') AS image
      WHERE stage.rowid>? AND stage.rowid<=? ORDER BY stage.rowid,image.key
    `).run(state.after_rowid, next);
    this.db.prepare('UPDATE staged_image_attachment_backfill SET after_rowid=? WHERE id=1').run(next);
    return true;
  }

  private async stagedImage(id: string, sessionId: string, withVariant: boolean, operationId?: string): Promise<StagedImageEntry | undefined> {
    for (;;) {
      const { entry, advanced } = await this.transaction(() => {
        if (operationId !== undefined) return { entry: this.readStagedImage(id, sessionId, operationId, withVariant), advanced: false };
        const location = this.db.prepare('SELECT operation_id,slot FROM staged_image_attachments WHERE session_id=? AND attachment_id=?')
          .get(sessionId, id) as { operation_id: string; slot: number } | undefined;
        if (location) return { entry: this.readStagedImage(id, sessionId, location.operation_id, withVariant, location.slot), advanced: false };
        const committed = this.db.prepare('SELECT operation_id FROM input_images WHERE id=?').get(id);
        if (typeof committed?.operation_id === 'string') {
          return { entry: this.readStagedImage(id, sessionId, committed.operation_id, withVariant), advanced: false };
        }
        // Only a staged-only reference needs the lazy upgrade. Yield between
        // transactions so arbitrary legacy staging cannot block the writer.
        const generated = this.db.prepare('SELECT 1 FROM generated_images WHERE id=? LIMIT 1').get(id);
        return { entry: undefined, advanced: !generated && this.advanceStagedImageBackfill() };
      });
      if (!advanced) return entry;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }

  async stagedImageRef(id: string, sessionId: string, operationId?: string): Promise<{ image: StoredImage; ref: ImageRef } | undefined> {
    const entry = await this.stagedImage(id, sessionId, false, operationId);
    return entry && { image: entry.image, ref: entry.ref };
  }

  async stagedMedia(id: string, sessionId: string, operationId?: string): Promise<{ image: StoredImage; ref: ImageRef; preview?: string; model?: string; stickerTags?: string[] } | undefined> {
    const entry = await this.stagedImage(id, sessionId, true, operationId);
    if (!entry) return undefined;
    const variant = entry.variant;
    if (!('previewPath' in variant)) return { image: entry.image, ref: entry.ref, ...variant };
    const readVariant = async (path: string, max: number) => {
      const file = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
      try { const stat = await file.stat(); if (!stat.isFile() || stat.size <= 0 || stat.size > max) throw new Error('Sticker variant unavailable'); const bytes = await file.readFile(); const match = /\.([a-f0-9]{64})\.(?:preview|model)\.jpg$/u.exec(path); if (bytes.length !== stat.size || !match || createHash('sha256').update(bytes).digest('hex') !== match[1]) throw new Error('Sticker variant changed'); return bytes.toString('base64'); }
      finally { await file.close(); }
    };
    const [preview, model] = await Promise.all([readVariant(variant.previewPath, 160_000), readVariant(variant.modelPath, 320_000)]);
    return { image: entry.image, ref: entry.ref, preview, model, ...(variant.stickerTags ? { stickerTags: variant.stickerTags } : {}) };
  }

  async sharedSubmission(id: string, sessionId: string): Promise<string | undefined> {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT fingerprint,session_id FROM shared_submissions WHERE operation_id=?').get(id) as { fingerprint: string; session_id: string } | undefined;
      if (row && row.session_id !== sessionId) throw identityConflict();
      return row?.fingerprint;
    });
  }
  /** Reserve identity before local preparation; no content or native dispatch. */
  async reserveNativeDelivery(input: Submission, sessionId: string, ownerId: string, authorize?: () => Promise<void>, beforeCommit?: () => void): Promise<{ created: boolean; delivery: DeliveryAttempt } | undefined> {
    return this.transaction(async () => {
      if (authorize) await authorize();
      const id = input.operationId;
      const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      const existing = this.db.prepare('SELECT s.session_id,s.fingerprint,d.attempt,d.state FROM shared_submissions s LEFT JOIN delivery_attempts d ON d.operation_id=s.operation_id WHERE s.operation_id=?').get(id) as { session_id: string; fingerprint: string; attempt: number | null; state: DeliveryAttempt['state'] | null } | undefined;
      if (existing) {
        if (existing.session_id !== sessionId || existing.fingerprint !== fingerprint) throw identityConflict();
        return existing.attempt && existing.state ? { created: false, delivery: { attempt: existing.attempt, state: existing.state } } : undefined;
      }
      this.assertNotRetired(id);
      if (this.db.prepare('SELECT 1 FROM message_meta WHERE id=? LIMIT 1').get(id)) throw identityConflict();
      const imageRow = this.db.prepare('SELECT session_id,payload FROM staged_images WHERE operation_id=?').get(id) as { session_id: string; payload: string } | undefined;
      const images = imageRow ? JSON.parse(imageRow.payload) as StagedImages : undefined;
      if (input.images?.length) {
        if (!imageRow || imageRow.session_id !== sessionId || JSON.stringify(images?.refs) !== JSON.stringify(input.images) || images?.images.length !== input.images.length) throw identityConflict();
      } else if (images?.refs.length) throw identityConflict();
      const fileRow = this.db.prepare('SELECT owner_id,session_id,payload FROM staged_files WHERE operation_id=?').get(id) as { owner_id: string; session_id: string; payload: string } | undefined;
      const files = fileRow ? JSON.parse(fileRow.payload) as StagedFiles : undefined;
      const upload = this.db.prepare('SELECT owner_id,session_id,status FROM file_upload_operations WHERE operation_id=?').get(id) as { owner_id: string; session_id: string; status: string } | undefined;
      if (input.files?.length) {
        if (!fileRow || fileRow.owner_id !== ownerId || fileRow.session_id !== sessionId || JSON.stringify(files?.refs) !== JSON.stringify(input.files) || files?.files.length !== input.files.length || (upload && (upload.owner_id !== ownerId || upload.session_id !== sessionId || upload.status !== 'complete'))) throw identityConflict();
      } else if (files?.refs.length || upload) throw identityConflict();
      this.db.prepare('INSERT INTO shared_submissions(operation_id,session_id,fingerprint) VALUES(?,?,?)').run(id, sessionId, fingerprint);
      this.db.prepare("INSERT INTO delivery_attempts(operation_id,attempt,state) VALUES(?,1,'unknown')").run(id);
      return { created: true, delivery: { attempt: 1, state: 'unknown' } };
    }, beforeCommit);
  }
  /** Durable attempt identity only; no message text or inferred native result. */
  async deliveryAttempt(id: string, sessionId: string): Promise<DeliveryAttempt | undefined> {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT s.session_id,d.attempt,d.state FROM shared_submissions s LEFT JOIN delivery_attempts d ON d.operation_id=s.operation_id WHERE s.operation_id=?').get(id) as { session_id: string; attempt: number | null; state: DeliveryAttempt['state'] | null } | undefined;
      if (row && row.session_id !== sessionId) throw identityConflict();
      return row?.attempt && row.state ? { attempt: row.attempt, state: row.state } : undefined;
    });
  }
  /** Caller must establish definitive failure or durable native acceptance first. */
  async transitionDeliveryAttempt(id: string, sessionId: string, expectedAttempt: number, transition: 'failed' | 'accepted' | 'retry', beforeCommit?: () => void): Promise<DeliveryAttempt | undefined> {
    if (!Number.isSafeInteger(expectedAttempt) || expectedAttempt < 1) throw new Error('Invalid delivery attempt');
    return this.transaction(() => {
      const row = this.db.prepare('SELECT s.session_id,d.attempt,d.state FROM shared_submissions s JOIN delivery_attempts d ON d.operation_id=s.operation_id WHERE s.operation_id=?').get(id) as { session_id: string; attempt: number; state: DeliveryAttempt['state'] } | undefined;
      if (row && row.session_id !== sessionId) throw identityConflict();
      if (!row || row.attempt !== expectedAttempt || row.state !== (transition === 'retry' ? 'failed' : 'unknown')) return undefined;
      if (transition === 'retry' && row.attempt === Number.MAX_SAFE_INTEGER) throw new Error('Delivery attempt limit reached');
      const result: DeliveryAttempt = { attempt: row.attempt + (transition === 'retry' ? 1 : 0), state: transition === 'retry' ? 'unknown' : transition };
      this.db.prepare('UPDATE delivery_attempts SET attempt=?,state=? WHERE operation_id=?').run(result.attempt, result.state, id);
      return result;
    }, beforeCommit);
  }
  async markRejected(ids: readonly string[], error: string): Promise<void> {
    await this.transaction(() => { for (const id of ids) this.db.prepare('INSERT OR REPLACE INTO rejected_inputs(message_id,error) VALUES(?,?)').run(id, error); });
  }
  async rejected(id: string): Promise<string | undefined> {
    return this.transaction(() => (this.db.prepare('SELECT error FROM rejected_inputs WHERE message_id=?').get(id) as { error: string } | undefined)?.error);
  }

  /** Record only a native rejection that proves this alarm was not accepted. */
  async recordAlarmRejection(id: string, sessionId: string, beforeCommit: () => void): Promise<boolean> {
    const rejection = alarmRejection(id, sessionId);
    return this.transaction(() => Boolean(this.db.prepare(`
      INSERT INTO rejected_inputs(message_id,error)
      SELECT ?,? WHERE EXISTS(SELECT 1 FROM pending_inputs WHERE message_id=?)
        AND NOT EXISTS(SELECT 1 FROM input_segments WHERE message_id=?)
      ON CONFLICT(message_id) DO UPDATE SET error=excluded.error WHERE rejected_inputs.error=excluded.error
    `).run(id, rejection, id, id).changes), beforeCommit);
  }

  /** Before retrying, consume the exact rejection and leave its outcome unknown again. */
  async claimRejectedAlarm(id: string, sessionId: string, beforeCommit: () => void): Promise<boolean> {
    const rejection = alarmRejection(id, sessionId);
    return this.transaction(() => Boolean(this.db.prepare(`
      DELETE FROM rejected_inputs WHERE message_id=? AND error=?
        AND EXISTS(SELECT 1 FROM pending_inputs WHERE message_id=?)
        AND NOT EXISTS(SELECT 1 FROM input_segments WHERE message_id=?)
    `).run(id, rejection, id, id).changes), beforeCommit);
  }

  /** Atomically make one gateway event durable and, when qualified, create its native input. */
  async hasKeetEvent(eventId: string): Promise<boolean> {
    return this.transaction(() => Boolean(this.db.prepare('SELECT 1 FROM keet_webhook_events WHERE event_id=?').get(eventId)));
  }

  async recordKeetEvent(event: KeetEvent): Promise<boolean> {
    return this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM keet_webhook_events WHERE event_id=?').get(event.eventId)) return false;
      this.db.prepare('INSERT INTO keet_webhook_events(event_id,sequence) VALUES(?,?)').run(event.eventId, event.sequence);
      if (event.destination.kind === 'broadcast') return true;
      if (event.destination.kind === 'group' && !event.trigger) {
        const prior = this.db.prepare('SELECT records FROM keet_group_buffers WHERE group_name=?').get(event.destination.groupName) as { records: string } | undefined;
        const records = prior ? JSON.parse(prior.records) as KeetGroupRecord[] : [];
        records.push({ senderLabel: event.senderLabel, text: event.text, ...(event.replyTo ? { replyTo: event.replyTo } : {}) });
        while (records.length > 64 || records.reduce((total, record) => total + record.senderLabel.length + record.text.length + 4, 0) > 16_000) records.shift();
        this.db.prepare('INSERT INTO keet_group_buffers(group_name,records) VALUES(?,?) ON CONFLICT(group_name) DO UPDATE SET records=excluded.records').run(event.destination.groupName, JSON.stringify(records));
        return true;
      }
      if (!event.input) throw new Error('Qualified Keet event requires an input');
      this.assertNotRetired(event.input.id);
      this.assertPathsNotRetired(event.input.images ?? []);
      const row = event.destination.kind === 'group' ? this.db.prepare('SELECT records FROM keet_group_buffers WHERE group_name=?').get(event.destination.groupName) as { records: string } | undefined : undefined;
      const freshFacts = (event.reactionContext ?? []).filter(fact => !this.db.prepare('SELECT 1 FROM keet_reaction_receipts WHERE fact_key=?').get(reactionReceiptKey(event.destination, fact)));
      const input = event.input.text;
      const reactionLines: string[] = [];
      if (freshFacts.length) {
        for (const fact of freshFacts) {
          const key = reactionReceiptKey(event.destination, fact);
          if (this.db.prepare('SELECT 1 FROM keet_reaction_receipts WHERE fact_key=?').get(key)) continue;
          const line = `${JSON.stringify(fact.targetText)}: ${JSON.stringify(fact.emoji)} × ${fact.externalCount} external; targetMessageId ${JSON.stringify(fact.targetMessageId)}`;
          if (Buffer.byteLength([...reactionLines, line].join('\n')) > CONTEXT_LIMIT) continue;
          reactionLines.push(line);
          this.db.prepare('INSERT INTO keet_reaction_receipts(fact_key) VALUES(?)').run(key);
        }
      }
      const existing = this.db.prepare('SELECT 1 FROM message_meta WHERE id=?').get(event.input.id);
      if (!existing) {
        const images = event.input.images ?? [];
        const fingerprint = createHash('sha256').update(JSON.stringify([input, images.map(image => image.id).sort()])).digest('hex');
        this.db.prepare('INSERT INTO message_meta(id,created,fingerprint) VALUES(?,?,?)').run(event.input.id, Date.now(), fingerprint);
        this.db.prepare('INSERT INTO pending_inputs(message_id,input) VALUES(?,?)').run(event.input.id, input);
        for (const image of images) this.db.prepare('INSERT INTO input_images(id,operation_id,name,media_type,path) VALUES(?,?,?,?,?)').run(image.id, event.input.id, image.name, image.media_type, image.path);
        this.addRevision(event.input.id);
      }
      const context: KeetContext = {
        provenance: { kind: event.destination.kind, destination: event.destination.groupName, senderLabel: event.senderLabel, text: event.originalText, ...(event.imageNote ? { imageNote: event.imageNote } : {}), messageId: event.messageId, timestamp: event.timestamp, localTime: event.localTime },
        ...(row ? { groupContext: groupContext(JSON.parse(row.records) as KeetGroupRecord[]) } : {}),
        ...(reactionLines.length ? { reactionContext: reactionLines.join('\n') } : {}),
      };
      this.db.prepare('INSERT INTO keet_sources(message_id,context,dispatch_state) VALUES(?,?,?)').run(event.input.id, JSON.stringify(context), existing ? null : 'queued');
      if (event.destination.kind === 'group') this.db.prepare('DELETE FROM keet_group_buffers WHERE group_name=?').run(event.destination.groupName);
      return true;
    });
  }

  /** Receipt, original provenance and pending input commit before HTTP ACK. */
  async recordPostEvent(service: string, event: EventV1, body: string, beforeCommit?: () => void): Promise<string> {
    return this.transaction(() => {
      const id = postInputId(service, event);
      this.assertNotRetired(id);
      const receipt = this.db.prepare('SELECT body FROM post_receipts_v1 WHERE service=? AND agent=? AND delivery=?').get(service,event.agent_id,event.delivery_id) as { body: string } | undefined;
      if (receipt) { if (receipt.body !== body) throw identityConflict(); return id; }
      const canonical = this.db.prepare('SELECT message_id FROM post_sources_v1 WHERE canonical_key=? OR native_key=?').all(JSON.stringify([service,event.agent_id,event.message.id]),JSON.stringify([service,event.agent_id,event.message.account_id,event.message.conversation.id,event.message.native_message_id])) as Array<{ message_id: string }>;
      if (canonical.some(row => row.message_id !== id)) throw identityConflict();
      const source = this.db.prepare('SELECT event FROM post_sources_v1 WHERE message_id=?').get(id) as { event: string } | undefined;
      if (source) {
        const original = JSON.parse(source.event) as EventV1;
        if (JSON.stringify(original.message) !== JSON.stringify(event.message) || original.wake.reason !== event.wake.reason) throw identityConflict();
      } else {
        this.db.prepare('INSERT INTO message_meta(id,created) VALUES(?,?)').run(id,event.message.timestamp);
        this.db.prepare('INSERT INTO pending_inputs(message_id,input) VALUES(?,?)').run(id,postInput(event));
        this.db.prepare('INSERT INTO post_sources_v1(message_id,service,canonical_key,native_key,event) VALUES(?,?,?,?,?)').run(id,service,JSON.stringify([service,event.agent_id,event.message.id]),JSON.stringify([service,event.agent_id,event.message.account_id,event.message.conversation.id,event.message.native_message_id]),JSON.stringify(event));
        for (const asset of event.message.assets) this.db.prepare('INSERT INTO post_media_v1(message_id,asset_id) VALUES(?,?)').run(id,asset.asset_id);
        this.addRevision(id);
      }
      this.db.prepare('INSERT INTO post_receipts_v1(service,agent,delivery,body,message_id) VALUES(?,?,?,?,?)').run(service,event.agent_id,event.delivery_id,body,id);
      return id;
    }, beforeCommit);
  }
  async postContext(id: string): Promise<{ service: string; event: EventV1; media: Record<string,string>; ready: boolean } | undefined> {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT service,event,media,ready FROM post_sources_v1 WHERE message_id=?').get(id) as { service: string; event: string; media: string; ready: number } | undefined;
      return row ? { service: row.service, event: JSON.parse(row.event), media: JSON.parse(row.media), ready: Boolean(row.ready) } : undefined;
    });
  }
  async keetDispatch(id: string): Promise<{ state: 'queued' | 'unknown' | null; sessionId: string | null } | undefined> {
    return this.transaction(() => this.db.prepare(`SELECT dispatch_state AS state,dispatch_session AS sessionId
      FROM keet_sources JOIN pending_inputs USING(message_id) WHERE message_id=?`).get(id) as
      { state: 'queued' | 'unknown' | null; sessionId: string | null } | undefined);
  }

  /** Claim a known queued input immediately before its native request. */
  async beginKeetAdmission(id: string, sessionId: string, beforeCommit?: () => void): Promise<boolean> {
    if (!sessionId) throw new Error('Keet admission requires a native session');
    return this.transaction(() => Boolean(this.db.prepare(`UPDATE keet_sources SET dispatch_state='unknown',dispatch_session=?
      WHERE message_id=? AND dispatch_state='queued' AND (dispatch_session IS NULL OR dispatch_session=?)
      AND EXISTS(SELECT 1 FROM pending_inputs WHERE message_id=?)`).run(sessionId, id, sessionId, id).changes), beforeCommit);
  }

  /** Release only a native request known to have been rejected before acceptance. */
  async releaseRejectedKeetAdmission(id: string, sessionId: string): Promise<boolean> {
    return this.transaction(() => Boolean(this.db.prepare(`UPDATE keet_sources SET dispatch_state='queued'
      WHERE message_id=? AND dispatch_session=? AND dispatch_state='unknown'
      AND EXISTS(SELECT 1 FROM pending_inputs WHERE message_id=?)`).run(id, sessionId, id).changes));
  }

  /** Mark a Post native admission before dispatch; an unknown result must not be replayed. */
  async beginPostAdmission(id: string, sessionId: string): Promise<boolean> {
    return this.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM post_sources_v1 s JOIN pending_inputs p ON p.message_id=s.message_id WHERE s.message_id=?').get(id)) return false;
      if (this.db.prepare('SELECT 1 FROM shared_submissions WHERE operation_id=?').get(id)) return false;
      this.db.prepare('INSERT INTO shared_submissions(operation_id,session_id,fingerprint) VALUES(?,?,?)').run(id, sessionId, 'post-native-admission');
      this.db.prepare("INSERT INTO delivery_attempts(operation_id,attempt,state) VALUES(?,1,'unknown')").run(id);
      return true;
    });
  }
  async postAdmissionUnknown(id: string): Promise<boolean> {
    return this.transaction(() => !!this.db.prepare("SELECT 1 FROM shared_submissions s JOIN delivery_attempts d ON d.operation_id=s.operation_id WHERE s.operation_id=? AND s.fingerprint='post-native-admission' AND d.state='unknown'").get(id));
  }
  async clearPostAdmission(id: string): Promise<void> {
    await this.transaction(() => {
      this.db.prepare("DELETE FROM delivery_attempts WHERE operation_id IN (SELECT operation_id FROM shared_submissions WHERE operation_id=? AND fingerprint='post-native-admission')").run(id);
      this.db.prepare("DELETE FROM shared_submissions WHERE operation_id=? AND fingerprint='post-native-admission'").run(id);
    });
  }
  async postSources(ids: readonly string[]) {
    return this.transaction(() => {
      const result = new Map<string, ReturnType<typeof postPresentation>>();
      const read = this.db.prepare('SELECT event,media FROM post_sources_v1 WHERE message_id=?');
      for (const id of ids) {
        const row = read.get(id) as { event: string; media: string } | undefined;
        if (row) {
          const event = JSON.parse(row.event) as EventV1;
          result.set(id, postPresentation(event, JSON.parse(row.media), event.message.conversation.name));
        }
      }
      return result;
    });
  }
  async postMediaAttempt(id: string, asset: string): Promise<{ claimed: boolean; result: string | null }> {
    return this.transaction(() => {
      const update = this.db.prepare('UPDATE post_media_v1 SET attempts=attempts+1 WHERE message_id=? AND asset_id=? AND result IS NULL AND attempts<2').run(id,asset);
      const row = this.db.prepare('SELECT result FROM post_media_v1 WHERE message_id=? AND asset_id=?').get(id,asset) as { result: string | null };
      return { claimed: update.changes === 1, result: row.result };
    });
  }
  async recordPostMedia(id: string, asset: string, result: string, image?: StoredImage): Promise<void> {
    await this.transaction(() => {
      if (image) this.assertPathsNotRetired([image]);
      this.db.prepare('UPDATE post_media_v1 SET result=? WHERE message_id=? AND asset_id=? AND result IS NULL').run(result,id,asset);
      if (image) this.db.prepare('INSERT OR IGNORE INTO input_images(id,operation_id,name,media_type,path) VALUES(?,?,?,?,?)').run(image.id,id,image.name,image.media_type,image.path);
    });
  }
  async finishPostMedia(id: string): Promise<void> {
    await this.transaction(() => {
      const row = this.db.prepare('SELECT event FROM post_sources_v1 WHERE message_id=?').get(id) as { event: string };
      const results = this.db.prepare('SELECT asset_id,result FROM post_media_v1 WHERE message_id=?').all(id) as Array<{ asset_id: string; result: string | null }>;
      if (results.some(r => r.result === null)) throw new Error('Post media pending');
      const media = Object.fromEntries(results.map(r => [r.asset_id,r.result!]));
      const input = postInput(JSON.parse(row.event),media);
      this.db.prepare('UPDATE pending_inputs SET input=? WHERE message_id=?').run(input,id);
      this.db.prepare('UPDATE post_sources_v1 SET media=?,ready=1 WHERE message_id=?').run(JSON.stringify(media),id);
      this.addRevision(id);
    });
  }

  async keetContext(id: string): Promise<KeetContext | undefined> {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT context FROM keet_sources WHERE message_id=?').get(id) as { context: string } | undefined;
      return row ? JSON.parse(row.context) as KeetContext : undefined;
    });
  }

  async keetContexts(ids: readonly string[]): Promise<Map<string, KeetContext>> {
    const result = new Map<string, KeetContext>();
    for (const id of ids) { const context = await this.keetContext(id); if (context) result.set(id, context); }
    return result;
  }

  async matrixSources(ids: readonly string[]) {
    return this.transaction(() => {
      const result = new Map<string, Pick<MatrixEvent, 'sender_id' | 'sender_display_name' | 'room_id' | 'body' | 'timestamp'>>();
      const read = this.db.prepare('SELECT context FROM matrix_sources WHERE message_id=?');
      for (const id of ids) {
        const row = read.get(id) as { context: string } | undefined;
        if (row) {
          const { sender_id, sender_display_name, room_id, body, timestamp } = (JSON.parse(row.context) as MatrixContext).provenance;
          result.set(id, { sender_id, sender_display_name, room_id, body, timestamp });
        }
      }
      return result;
    });
  }

  async ensureMessage(id: string, created: number, input?: string, images: readonly StoredImage[] = []): Promise<MessageMeta> {
    return this.transaction(() => {
      this.assertNotRetired(id);
      this.assertPathsNotRetired(images);
      const existing = this.db.prepare('SELECT sequence,id,created FROM message_meta WHERE id=?').get(id) as { sequence: number; id: string; created: number } | undefined;
      const fingerprint = input === undefined
        ? undefined
        : createHash('sha256').update(JSON.stringify([input, images.map((image) => image.id).sort()])).digest('hex');
      if (existing) {
        if (fingerprint !== undefined) {
          let changed = false;
          const stored = this.db.prepare('SELECT fingerprint FROM message_meta WHERE id=?').get(id) as { fingerprint: string | null } | undefined;
          if (stored?.fingerprint && stored.fingerprint !== fingerprint) throw identityConflict();
          if (!stored?.fingerprint) { this.db.prepare('UPDATE message_meta SET fingerprint=? WHERE id=?').run(fingerprint, id); changed = true; }
          const oldImages = this.db.prepare('SELECT id FROM input_images WHERE operation_id=? ORDER BY id').all(id).map((row) => String((row as { id: string }).id));
          const newImages = images.map((image) => image.id).sort();
          if (oldImages.length && JSON.stringify(oldImages) !== JSON.stringify(newImages)) throw identityConflict();
          for (const image of images) {
            const inserted = this.db.prepare('INSERT OR IGNORE INTO input_images(id,operation_id,name,media_type,path) VALUES(?,?,?,?,?)')
              .run(image.id, id, image.name, image.media_type, image.path);
            if (inserted.changes) changed = true;
          }
          if (changed) this.addRevision(id);
        }
        return this.meta(existing);
      }
      this.db.prepare('INSERT INTO message_meta(id,created,fingerprint) VALUES(?,?,?)').run(id, created, fingerprint ?? null);
      for (const image of images) {
        this.db.prepare('INSERT INTO input_images(id,operation_id,name,media_type,path) VALUES(?,?,?,?,?)')
          .run(image.id, id, image.name, image.media_type, image.path);
      }
      this.addRevision(id);
      return this.meta(this.db.prepare('SELECT sequence,id,created FROM message_meta WHERE id=?').get(id) as { sequence: number; id: string; created: number });
    });
  }

  private meta(row: { sequence: number; id: string; created: number }): MessageMeta {
    const revision = this.db.prepare('SELECT revision FROM message_revisions WHERE message_id=?').get(row.id) as { revision: number } | undefined;
    return { id: row.id, created: row.created, sequence: Number(row.sequence), revision: Number(revision?.revision ?? 0) };
  }

  private addRevision(id: string): void {
    this.db.prepare('INSERT OR REPLACE INTO message_revisions(message_id) VALUES(?)').run(id);
  }

  async markObserved(id: string, segment?: Omit<StoredInputSegment, 'message_id'>, sessionId?: string): Promise<void> {
    // Official history owns acknowledged conversational text. Retain only
    // the source-to-item split needed to reconstruct a merged user item;
    // Unresolved legacy and external inputs can retain their pending bodies.
    await this.transaction(() => {
      if (id.startsWith('keet:webhook:')) {
        const pending = this.db.prepare(`SELECT dispatch_session FROM keet_sources JOIN pending_inputs USING(message_id)
          WHERE message_id=?`).get(id);
        if (pending && (!segment || (pending.dispatch_session !== null && pending.dispatch_session !== sessionId))) throw identityConflict();
        if (pending) this.db.prepare('UPDATE keet_sources SET dispatch_state=NULL,dispatch_session=NULL WHERE message_id=?').run(id);
      }
      let changed = false;
      if (segment) {
        const previous = this.db.prepare('SELECT turn_id,item_id,segment_index,text_offset,text_length FROM input_segments WHERE message_id=?').get(id) as Omit<StoredInputSegment, 'message_id'> | undefined;
        if (!previous || previous.turn_id !== segment.turn_id || previous.item_id !== segment.item_id || Number(previous.segment_index) !== segment.segment_index
          || Number(previous.text_offset) !== segment.text_offset || Number(previous.text_length) !== segment.text_length) {
          this.db.prepare(`
            INSERT INTO input_segments(message_id,turn_id,item_id,segment_index,text_offset,text_length) VALUES(?,?,?,?,?,?)
            ON CONFLICT(message_id) DO UPDATE SET turn_id=excluded.turn_id,item_id=excluded.item_id,segment_index=excluded.segment_index,text_offset=excluded.text_offset,text_length=excluded.text_length
          `).run(id, segment.turn_id, segment.item_id, segment.segment_index, segment.text_offset, segment.text_length);
          changed = true;
        }
      }
      const retired = this.db.prepare('DELETE FROM pending_inputs WHERE message_id=?').run(id).changes;
      if (id.startsWith('post:v1:')) {
        this.db.prepare("DELETE FROM delivery_attempts WHERE operation_id IN (SELECT operation_id FROM shared_submissions WHERE operation_id=? AND fingerprint='post-native-admission')").run(id);
        this.db.prepare("DELETE FROM shared_submissions WHERE operation_id=? AND fingerprint='post-native-admission'").run(id);
      }
      if (retired) changed = true;
      if (changed) this.addRevision(id);
    });
  }

  /** Check that no pending, observed, or attachment-error input contradicts a definite rejection. */
  async confirmUnsubmittedInput(id: string): Promise<boolean> {
    return this.transaction(() => {
      return !!this.db.prepare(`SELECT 1 FROM message_meta WHERE id=?
        AND NOT EXISTS (SELECT 1 FROM pending_inputs WHERE message_id=?)
        AND NOT EXISTS (SELECT 1 FROM input_segments WHERE message_id=?)
        AND NOT EXISTS (SELECT 1 FROM message_outcomes WHERE message_id=?)`).get(id, id, id, id);
    });
  }

  async inputPayload(id: string): Promise<StoredInput | undefined> {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT input FROM pending_inputs WHERE message_id=?').get(id) as { input: string } | undefined;
      if (!row) return undefined;
      const images = this.db.prepare('SELECT id,operation_id,name,media_type,path FROM input_images WHERE operation_id=? ORDER BY rowid').all(id) as StoredImage[];
      return { input: row.input, images };
    });
  }

  async inputSegment(id: string): Promise<StoredInputSegment | undefined> {
    return this.transaction(() => this.db.prepare('SELECT message_id,turn_id,item_id,segment_index,text_offset,text_length FROM input_segments WHERE message_id=?').get(id) as StoredInputSegment | undefined);
  }

  async markAttachmentError(id: string, error: string | null = null): Promise<void> {
    await this.transaction(() => {
      const previous = this.db.prepare('SELECT error FROM message_outcomes WHERE message_id=?').get(id) as { error: string | null } | undefined;
      this.db.prepare(`
        INSERT INTO message_outcomes(message_id,status,error) VALUES(?,'attachment-error',?)
        ON CONFLICT(message_id) DO UPDATE SET error=excluded.error
      `).run(id, error);
      if (!previous || previous.error !== error) this.addRevision(id);
    });
  }

  async outcome(id: string): Promise<LocalOutcome | undefined> {
    return this.transaction(() => this.db.prepare('SELECT status,error FROM message_outcomes WHERE message_id=?').get(id) as LocalOutcome | undefined);
  }

  async outcomes(ids: readonly string[]): Promise<Map<string, LocalOutcome>> {
    return this.transaction(() => {
      const result = new Map<string, LocalOutcome>();
      if (!ids.length) return result;
      const rows = this.db.prepare(`SELECT message_id,status,error FROM message_outcomes WHERE message_id IN (${ids.map(() => '?').join(',')})`).all(...ids) as Array<{ message_id: string } & LocalOutcome>;
      for (const row of rows) result.set(row.message_id, { status: row.status, error: row.error });
      return result;
    });
  }

  private readMessagePosition(ids: readonly string[]): { sequence: number; revision: number } {
    if (!ids.length) return { sequence: 0, revision: 0 };
    const row = this.db.prepare(`
      SELECT COALESCE(MAX(m.sequence),0) AS sequence, COALESCE(MAX(r.revision),0) AS revision
      FROM message_meta m JOIN message_revisions r ON r.message_id=m.id
      WHERE m.id IN (${ids.map(() => '?').join(',')})
    `).get(...ids) as { sequence: number; revision: number };
    return { sequence: Number(row.sequence), revision: Number(row.revision) };
  }

  async messagePosition(ids: readonly string[]): Promise<{ sequence: number; revision: number }> {
    return this.transaction(() => this.readMessagePosition(ids));
  }

  async commitPresentationRevision(ids: readonly string[], canCommit: () => boolean, shouldTouchRevision: () => boolean): Promise<{ sequence: number; revision: number } | undefined> {
    const stale = Symbol('stale presentation');
    try {
      return await this.transaction(() => {
        if (!canCommit()) throw stale;
        if (shouldTouchRevision()) for (const id of ids) {
          if (this.db.prepare('SELECT 1 FROM message_meta WHERE id=?').get(id)) this.addRevision(id);
        }
        return this.readMessagePosition(ids);
      }, () => { if (!canCommit()) throw stale; });
    } catch (error) {
      if (error === stale) return undefined;
      throw error;
    }
  }

  async touchMessage(id: string): Promise<void> {
    await this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM message_meta WHERE id=?').get(id)) this.addRevision(id);
    });
  }

  async messagePage(options: MessagePageOptions = {}) {
    return this.transaction(() => {
      const cursor = Number((this.db.prepare('SELECT COALESCE(MAX(revision),0) AS value FROM message_revisions').get() as { value: number }).value);
      if (options.after !== undefined && options.after > cursor) throw new Error('Message cursor is ahead of this session');
      const changes = options.after !== undefined;
      const rows = this.db.prepare(`
        SELECT m.sequence,m.id,m.created,r.revision
        FROM message_meta m JOIN message_revisions r ON r.message_id=m.id
        WHERE ${changes ? 'r.revision>?' : 'm.sequence<?'}
        ORDER BY ${changes ? 'r.revision ASC' : 'm.sequence DESC'} LIMIT 31
      `).all(options.after ?? options.before ?? Number.MAX_SAFE_INTEGER) as Array<{ sequence: number; id: string; created: number; revision: number }>;
      const more = rows.length > 30;
      const page = rows.slice(0, 30).map((row) => ({ id: row.id, created: Number(row.created), sequence: Number(row.sequence), revision: Number(row.revision) }));
      const next = changes && more ? page.at(-1)!.revision : cursor;
      page.sort((a, b) => a.sequence - b.sequence);
      return {
        messages: page,
        cursor: next,
        hasChangesMore: changes && more,
        hasMore: !changes && more,
        before: page[0]?.sequence ?? null,
      };
    });
  }

  async allMessages(): Promise<MessageMeta[]> {
    return this.transaction(() => this.db.prepare(`
      SELECT m.sequence,m.id,m.created,r.revision
      FROM message_meta m JOIN message_revisions r ON r.message_id=m.id
      ORDER BY m.sequence
    `).all().map((row) => {
      const value = row as { sequence: number; id: string; created: number; revision: number };
      return { id: value.id, created: Number(value.created), sequence: Number(value.sequence), revision: Number(value.revision) };
    }));
  }

  async messageMeta(id: string): Promise<MessageMeta | undefined> {
    return this.transaction(() => {
      const row = this.db.prepare(`
        SELECT m.sequence,m.id,m.created,r.revision
        FROM message_meta m JOIN message_revisions r ON r.message_id=m.id
        WHERE m.id=?
      `).get(id) as { sequence: number; id: string; created: number; revision: number } | undefined;
      return row ? { id: row.id, created: Number(row.created), sequence: Number(row.sequence), revision: Number(row.revision) } : undefined;
    });
  }

  async pendingMessages(): Promise<PendingMessage[]> {
    return this.transaction(() => this.db.prepare(`
      SELECT m.sequence,m.id,m.created,r.revision,p.input
      FROM message_meta m JOIN message_revisions r ON r.message_id=m.id
      JOIN pending_inputs p ON p.message_id=m.id ORDER BY m.sequence
    `).all().map((row) => {
      const value = row as { sequence: number; id: string; created: number; revision: number; input: string };
      return { id: value.id, created: Number(value.created), sequence: Number(value.sequence), revision: Number(value.revision), input: value.input };
    }));
  }

  async inputImageMetadata(ids?: readonly string[]): Promise<StoredImage[]> {
    return this.transaction(() => {
      if (ids && !ids.length) return [];
      const where = ids ? ` WHERE operation_id IN (${ids.map(() => '?').join(',')})` : '';
      return this.db.prepare(`SELECT id,operation_id,name,media_type,path FROM input_images${where} ORDER BY rowid`).all(...(ids ?? [])) as StoredImage[];
    });
  }

  async image(id: string): Promise<(StoredImage & { data: Uint8Array }) | undefined> {
    const image = await this.transaction(() => this.db.prepare(`
      SELECT id,operation_id,name,media_type,path FROM input_images WHERE id=?
      UNION ALL
      SELECT id,operation_id,name,media_type,path FROM generated_images WHERE id=? LIMIT 1
    `).get(id, id) as (StoredImage | StoredGeneratedImage) | undefined);
    if (!image) return undefined;
    return { ...image, data: await readFile(image.path) };
  }

  async imageAtPath(path: string): Promise<StoredImage | undefined> {
    return this.transaction(() => this.db.prepare('SELECT id,operation_id,name,media_type,path FROM input_images WHERE path=? UNION ALL SELECT id,operation_id,name,media_type,path FROM generated_images WHERE path=? LIMIT 1').get(path, path) as StoredImage | undefined);
  }
  async inputImageById(id: string): Promise<StoredImage | undefined> {
    return this.transaction(() => this.db.prepare('SELECT id,operation_id,name,media_type,path FROM input_images WHERE id=?')
      .get(id) as StoredImage | undefined);
  }

  async imageMetadata(id: string): Promise<StoredImage | undefined> {
    return this.transaction(() => this.db.prepare(`
      SELECT id,operation_id,name,media_type,path FROM input_images WHERE id=?
      UNION ALL
      SELECT id,operation_id,name,media_type,path FROM generated_images WHERE id=? LIMIT 1
    `).get(id, id) as StoredImage | undefined);
  }

  async generatedImageForItem(operationId: string, itemId: string): Promise<StoredGeneratedImage | undefined> {
    return this.transaction(() => this.db.prepare(`
      SELECT g.id,g.operation_id,g.name,g.media_type,g.path
      FROM generated_images g
      JOIN generated_image_items i ON i.operation_id=g.operation_id AND i.image_id=g.id
      WHERE i.operation_id=? AND i.item_id=?
    `).get(operationId, itemId) as StoredGeneratedImage | undefined);
  }

  /** A row exists only after native projection established this attachment in the requested session. */
  async scopedGeneratedImage(sessionId: string, imageId: string): Promise<ScopedGeneratedImage | undefined> {
    return this.transaction(() => scopedGeneratedImage(this.db.prepare(`
      SELECT g.id,g.operation_id,g.name,g.media_type,g.path,s.sticker_id,s.sticker_version
      FROM generated_image_scopes s JOIN generated_images g ON g.operation_id=s.operation_id AND g.id=s.image_id
      WHERE s.session_id=? AND s.image_id=? ORDER BY s.rowid LIMIT 1
    `).get(sessionId, imageId) as ScopedGeneratedImageRow | undefined));
  }

  async scopedGeneratedImageForItem(sessionId: string, operationId: string, itemId: string): Promise<ScopedGeneratedImage | undefined> {
    return this.transaction(() => scopedGeneratedImage(this.db.prepare(`
      SELECT g.id,g.operation_id,g.name,g.media_type,g.path,s.sticker_id,s.sticker_version
      FROM generated_image_scopes s JOIN generated_images g ON g.operation_id=s.operation_id AND g.id=s.image_id
      WHERE s.session_id=? AND s.operation_id=? AND s.item_id=?
    `).get(sessionId, operationId, itemId) as ScopedGeneratedImageRow | undefined));
  }

  async saveGeneratedImage(image: StoredGeneratedImage, itemId: string, verified?: GeneratedImageScope, beforeCommit?: () => void): Promise<void> {
    await this.transaction(() => {
      const previous = this.db.prepare('SELECT name,media_type,path FROM generated_images WHERE operation_id=? AND id=?').get(image.operation_id, image.id) as { name: string; media_type: string; path: string } | undefined;
      this.db.prepare(`
        INSERT INTO generated_images(id,operation_id,name,media_type,path) VALUES(?,?,?,?,?)
        ON CONFLICT(operation_id,id) DO UPDATE SET name=excluded.name,media_type=excluded.media_type,path=excluded.path
      `).run(image.id, image.operation_id, image.name, image.media_type, image.path);
      if (verified) {
        const stickerId = verified.sticker?.id ?? null, version = verified.sticker?.version ?? null;
        const existing = this.db.prepare(`SELECT operation_id,sticker_id,sticker_version FROM generated_image_scopes
          WHERE session_id=? AND image_id=? LIMIT 1`).get(verified.sessionId, image.id);
        if (existing && (existing.sticker_id !== stickerId || existing.sticker_version !== version ||
          (stickerId !== null && existing.operation_id !== image.operation_id))) throw identityConflict();
        this.db.prepare(`INSERT INTO generated_image_scopes(session_id,image_id,operation_id,item_id,sticker_id,sticker_version)
          VALUES(?,?,?,?,?,?) ON CONFLICT(session_id,operation_id,item_id) DO UPDATE SET
            image_id=excluded.image_id,sticker_id=excluded.sticker_id,sticker_version=excluded.sticker_version
        `).run(verified.sessionId, image.id, image.operation_id, itemId, stickerId, version);
      }
      const association = this.db.prepare('SELECT image_id FROM generated_image_items WHERE operation_id=? AND item_id=?').get(image.operation_id, itemId) as { image_id: string } | undefined;
      this.db.prepare(`
        INSERT INTO generated_image_items(operation_id,item_id,image_id) VALUES(?,?,?)
        ON CONFLICT(operation_id,item_id) DO UPDATE SET image_id=excluded.image_id
      `).run(image.operation_id, itemId, image.id);
      if ((!previous || previous.name !== image.name || previous.media_type !== image.media_type || previous.path !== image.path || association?.image_id !== image.id)
        && this.db.prepare('SELECT 1 FROM message_meta WHERE id=?').get(image.operation_id)) this.addRevision(image.operation_id);
    }, beforeCommit);
  }

  async generatedImageMetadata(ids?: readonly string[]): Promise<StoredGeneratedImage[]> {
    return this.transaction(() => {
      if (ids && !ids.length) return [];
      const where = ids ? ` WHERE operation_id IN (${ids.map(() => '?').join(',')})` : '';
      return this.db.prepare(`SELECT id,operation_id,name,media_type,path FROM generated_images${where} ORDER BY rowid`).all(...(ids ?? [])) as StoredGeneratedImage[];
    });
  }


  async observeContext(context: ContextObservation): Promise<void> {
    await this.transaction(() => this.db.prepare(`
      INSERT INTO context_observation(id,active_tokens,window_tokens) VALUES(1,?,?)
      ON CONFLICT(id) DO UPDATE SET active_tokens=excluded.active_tokens,window_tokens=excluded.window_tokens
    `).run(context.activeTokens, context.windowTokens));
  }

  async observedContext(): Promise<ContextObservation | null> {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT active_tokens,window_tokens FROM context_observation WHERE id=1').get() as { active_tokens: number | null; window_tokens: number | null } | undefined;
      return row ? { activeTokens: row.active_tokens === null ? null : Number(row.active_tokens), windowTokens: row.window_tokens === null ? null : Number(row.window_tokens) } : null;
    });
  }

  close(): Promise<void> {
    return this.closePromise ??= this.writes.then(() => {
      try { this.db.close(); }
      finally { closeSync(this.writerLock); }
    });
  }
}

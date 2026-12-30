import type { DatabaseSync } from 'node:sqlite';

const libraryId = 0x43464c42; // CFLB

/** Private to the library. TOML grants and manuscript contents stay outside this database. */
export function initializeLibrarySchema(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
  try {
    const { user_version } = db.prepare('PRAGMA user_version').get()!;
    const { application_id } = db.prepare('PRAGMA application_id').get()!;
    if (user_version === 0) {
      if (application_id !== 0 || db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()) {
        throw new Error('Unrecognized library database');
      }
      // Delegation IDs remain unique across workspaces after withdrawal.
      // The composite key also enforces workspace ownership on grant writes.
      db.exec(`
        CREATE TABLE library_roots (
          workspace_id TEXT NOT NULL,
          root_id TEXT NOT NULL,
          policy_key TEXT NOT NULL,
          directory_key TEXT NOT NULL,
          retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0, 1)),
          PRIMARY KEY (workspace_id, root_id),
          UNIQUE (root_id)
        ) STRICT;
        CREATE TABLE library_grants (
          workspace_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          grant_id TEXT NOT NULL,
          root_id TEXT NOT NULL,
          path TEXT NOT NULL,
          directory_key TEXT NOT NULL,
          display_name TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK (revision > 0),
          PRIMARY KEY (workspace_id, actor_id, grant_id),
          FOREIGN KEY (workspace_id, root_id) REFERENCES library_roots (workspace_id, root_id),
          UNIQUE (workspace_id, actor_id, root_id, directory_key)
        ) STRICT;
        CREATE TABLE library_operations (
          workspace_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          request_hash TEXT NOT NULL,
          status INTEGER NOT NULL CHECK (status IN (200, 201)),
          result TEXT NOT NULL CHECK (json_valid(result)),
          expires_at INTEGER NOT NULL,
          PRIMARY KEY (workspace_id, actor_id, session_id, operation_id)
        ) STRICT;
        CREATE INDEX library_operations_expiry ON library_operations (expires_at);
        PRAGMA application_id = ${libraryId};
        PRAGMA user_version = 1;
      `);
    } else if (user_version !== 1) {
      throw new Error('Unsupported library schema version');
    } else if (application_id !== libraryId) {
      throw new Error('Unrecognized library database');
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

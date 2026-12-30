import { open, opendir } from 'node:fs/promises';
import { digest, directoryAccess, inspect, ManuscriptError, pin, type DirectoryAccess } from './manuscript-files.ts';

export type ManuscriptAccess = {
  workspace: string;
  state?: string;
  sources: () => Promise<{ targetUnavailable?: boolean; privatePaths?: string[]; paths: readonly string[]; current: () => boolean }>;
};
type Stamps = Map<string, { stamp: string; directory: boolean }>;
type Source = { id: string; path: string };
type Document = Source & { revision: string };
const fail = (status: number): never => { throw new ManuscriptError(status); };
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const order = new Intl.Collator('en', { numeric: true });
export const identity = (scope: string, key: string) => digest(scope, Buffer.from(key));

export function validate(path: string) {
  if (Array.from(path).length > 512) fail(413);
  if (!path.isWellFormed() || /[\p{Cc}\\:]/u.test(path) || path.split('/').some(p => !p || p.startsWith('.'))) fail(403);
}

function parseQuery(route: string, query: URLSearchParams) {
  const keys = ['sessionId', 'sourceId', 'documentId', 'revision'];
  const count = route === 'sources' ? 1 : route === 'index' ? 2 : route === 'read' ? 4 : fail(404);
  if (query.size !== count || !keys.slice(0, count).every(key => /^[\w-]{1,128}$/u.test(query.get(key) ?? ''))) fail(400);
  return Object.fromEntries(query);
}

export function staticSources(directories: DirectoryAccess, scope: string, paths: readonly string[]) {
  if (paths.length > 128) fail(413);
  const ids = new Set<string>();
  return paths.map(path => {
    validate(path);
    const id = identity(scope, directories.stat(path).key);
    if (ids.has(id)) fail(503);
    ids.add(id);
    return { id, path };
  });
}

async function content(file: ReturnType<typeof pin>, id: string) {
  if (file.size > 524288n) fail(413);
  const data = Buffer.alloc(Number(file.size) + 1);
  const reader = await open(file.proc, 'r');
  try {
    let n = 0;
    while (n < data.length) {
      const { bytesRead } = await reader.read(data, n, data.length - n);
      if (!bytesRead) break;
      n += bytesRead;
    }
    if (n !== data.length - 1) fail(503);
    const bytes = data.subarray(0, n);
    return { body: utf8.decode(bytes), revision: digest(id, bytes) };
  } finally { await reader.close(); }
}

async function scan(workspace: string, root: number, directories: DirectoryAccess, scope: string, source: Source, query: Record<string, string>,
  check: () => void, stamps: Stamps, hints: Map<string, string>) {
  const { sourceId, documentId, revision } = query;
  const documents: Document[] = [];
  const ids = new Set<string>();
  let count = 0;
  const sourceStamp = directories.stat(source.path);
  if (identity(scope, sourceStamp.key) !== sourceId) fail(403);
  stamps.set(source.path, { stamp: sourceStamp.stamp, directory: true });
  const checkSource = () => {
    check();
    if (directories.stat(source.path).stamp !== sourceStamp.stamp) fail(503);
  };
  async function document(path: string, hinted = false) {
    checkSource();
    const relative = source.path + '/' + path;
    // Only the initial lookup of a hint can miss. Once pinned, a change
    // during reading or verification must fail the entire operation.
    let file;
    try { file = pin(workspace, root, relative, false); }
    catch (error) {
      if (hinted && error instanceof ManuscriptError && error.staleLocation) return;
      throw error;
    }
    try {
      const id = identity(sourceId, file.key);
      if (documentId && documentId !== id) return;
      if (ids.has(id)) fail(503);
      ids.add(id);
      const value = await content(file, id);
      if (inspect(workspace, root, relative, false).stamp !== file.stamp) fail(503);
      stamps.set(relative, { stamp: file.stamp, directory: false });
      if (documentId && value.revision !== revision) fail(409);
      if (!value.body.trim()) {
        if (documentId) fail(404);
        return;
      }
      if (documentId) return { version: 1, sourceId, documentId, revision, body: value.body };
      if (documents.length >= 2000) fail(413);
      documents.push({ id, revision: value.revision, path });
    } finally { file.close(); }
  }

  // A hint is never authority. Reopen under the current grant and check the
  // generation. A rename or restart falls back to a metadata-only search.
  const hint = hints.get(sourceId + ':' + documentId);
  if (hint) {
    const found = await document(hint, true);
    if (found) return found;
  }
  const pending = [''];
  while (pending.length) {
    checkSource();
    const prefix = pending.pop()!;
    const relative = prefix ? source.path + '/' + prefix : source.path;
    const dir = directories.open(relative);
    try {
      stamps.set(relative, { stamp: dir.stamp, directory: true });
      // Node 24 supports raw names here, but @types/node omits this overload.
      for await (const entry of await opendir(dir.proc, { encoding: 'buffer' as BufferEncoding })) {
        check();
        const raw = entry.name as unknown as Buffer;
        if (raw[0] === 0x2e) continue;
        const name = utf8.decode(raw);
        if (!entry.isFile() && !entry.isDirectory()) fail(403);
        if (entry.isFile() && !/\.(md|txt)$/iu.test(name)) continue;
        const path = prefix ? prefix + '/' + name : name;
        validate(path);
        // Bound pending paths and verification metadata, including blank drafts.
        if (++count > 8192) fail(413);
        if (entry.isDirectory()) {
          pending.push(path);
        } else {
          const found = await document(path);
          if (found) return found;
        }
      }
      if (directories.stat(relative).stamp !== dir.stamp) fail(503);
    } finally { dir.close(); }
  }
  if (documentId) fail(404);
  documents.sort((a, b) => order.compare(a.path, b.path) || (a.path < b.path ? -1 : 1));
  if (hints.size + documents.length > 4000) hints.clear();
  for (const { id, path } of documents) hints.set(sourceId + ':' + id, path);
  return { version: 1, sourceId, documents };
}

export type Snapshot = Awaited<ReturnType<ManuscriptAccess['sources']>>;
export type SourceView = {
  disabled: (snapshot: Snapshot) => boolean;
  resolve: (snapshot: Snapshot, root: ReturnType<typeof pin>, session: string) => {
    sources: Source[]; policy: string; directories: DirectoryAccess;
  };
};

export function createManuscripts(access?: ManuscriptAccess, view?: SourceView) {
  let active = 0;
  const hints = new Map<string, string>();
  let workspaceKey: string | undefined;
  if (access) {
    try { workspaceKey = inspect(access.workspace).key; } catch { /* capability unavailable */ }
  }
  return async (route: string, query: URLSearchParams, current: () => string | undefined, send: (json: string, verify: () => void) => void) => {
    const input = parseQuery(route, query);
    const check = () => { if (current() !== input.sessionId) fail(403); };
    check();
    if (!access) return fail(404);
    if (active >= 4) fail(503);
    active++;
    try {
      const { workspace } = access;
      const snapshot = await access.sources();
      if (!snapshot.paths.length && (!view || view.disabled(snapshot))) fail(404);
      if (snapshot.targetUnavailable) fail(503);
      const root = pin(workspace);
      try {
        if (root.key !== workspaceKey) fail(503);
        const scope = identity(input.sessionId, root.key);
        const local = directoryAccess(workspace, root.fd);
        const resolve = (config: Snapshot) => {
          const result = view?.resolve(config, root, input.sessionId) ?? {
            directories: local, sources: staticSources(local, scope, config.paths), policy: undefined,
          };
          if (!result.sources.length) fail(404);
          return result;
        };
        const initial = resolve(snapshot);
        const { sources, directories } = initial;
        check();
        const stamps: Stamps = new Map();
        const source = sources.find(item => item.id === input.sourceId);
        const result = route === 'sources' ? { version: 1, sources }
          : await scan(workspace, root.fd, directories, scope, source ?? fail(404), input, check, stamps, hints);
        const json = JSON.stringify(result);
        if (Buffer.byteLength(json) > 4 * 1024 * 1024) fail(413);
        const fresh = await access.sources();
        // The HTTP layer checks login before calling this final synchronous
        // guard. No asynchronous work may separate it from response.end().
        send(json, () => {
          check();
          const checkAccess = () => {
            if (inspect(workspace).key !== root.key) fail(403);
            const current = resolve(fresh);
            if (current.policy !== initial.policy || JSON.stringify(current.sources) !== JSON.stringify(sources)) fail(403);
          };
          checkAccess();
          for (const [path, { stamp, directory }] of stamps) {
            const now = directory ? directories.stat(path) : inspect(workspace, root.fd, path, false);
            if (now.stamp !== stamp) fail(503);
          }
          if (source && directories.stat(source.path).stamp !== stamps.get(source.path)?.stamp) fail(503);
          if (view && stamps.size) checkAccess();
          if (!fresh.current()) fail(403);
          check();
        });
      } finally { root.close(); }
    } finally { active--; }
  };
}

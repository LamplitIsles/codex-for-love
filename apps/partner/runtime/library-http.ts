import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { AuthStore } from './auth.ts';
import type { ManuscriptAccess } from './manuscripts.ts';
import { ManuscriptError, pin } from './manuscript-files.ts';
import { createManagement, type Input } from './library-management.ts';
import { createLibraryStore, fail, identifier, parseLibraryJson } from './library-store.ts';

const session = { sessionId: identifier };
const page = { ...session, limit: z.string().regex(/^(?:[1-9]\d?|100)$/u).optional(), cursor: identifier.optional() };
const displayName = z.string().refine(s => s.isWellFormed() && s.trim() === s && !!s && Array.from(s).length <= 128 &&
  !/[\p{Cc}\p{Cf}\u2028\u2029/\\]/u.test(s) && s !== '.' && s !== '..');
const selection = { selectionId: identifier, confirmOffline: z.literal(true) };
const patch = z.union([z.strictObject({ ...session, displayName }), z.strictObject({ ...session, selectionId: identifier })]);
const check = z.union([z.strictObject({ ...session, path: z.string().min(1) }),
  z.strictObject({ ...session, rootId: identifier, folderId: identifier })]);

function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) fail(400);
  return result.data;
}

async function json(request: IncomingMessage) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(request.headers['content-type'] ?? '')) fail(400);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if ((size += chunk.length) > 16384) { request.resume(); fail(413); }
    chunks.push(chunk);
  }
  try { return parseLibraryJson(Buffer.concat(chunks)); }
  catch { fail(400); }
}

async function parameters(request: IncomingMessage, route: string): Promise<Input> {
  if (request.url!.length > 4096) fail(413);
  const params = new URL(request.url!, 'http://localhost').searchParams;
  const query = Object.fromEntries(params);
  if (params.size !== Object.keys(query).length) fail(400);
  if (request.method === 'GET') {
    if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0)) fail(400);
    if (route === 'capabilities') {
      if (params.size) fail(400);
      return { route, sessionId: '' };
    }
    if (route === 'management/directories') return { route: 'directories',
      ...parse(z.strictObject({ ...page, rootId: identifier, folderId: identifier.optional() }), query) };
    if (route === 'sources' || route === 'management/roots' || route === 'management/grants') {
      return { route: route.split('/').pop()!, ...parse(z.strictObject(page), query) };
    }
    const operationId = /^operations\/([\w-]{1,128})$/u.exec(route)?.[1];
    if (operationId) return { route: 'operation', operationId, ...parse(z.strictObject(session), query) };
    fail(404);
  }
  if (params.size) fail(400);
  const post = request.method === 'POST';
  if (post && route === 'management/check') return { route: 'check', ...parse(check, await json(request)) };
  const target = /^management\/grants\/([\w-]{1,128})(?:\/(replace|revoke))?$/u.exec(route);
  const create = post && route === 'management/grants';
  if (!create && (!target || (target[2] ? !post : request.method !== 'PATCH'))) fail(404);
  const operationId = parse(identifier, request.headers['idempotency-key'] ?? fail(428));
  const data = await json(request);
  if (create) return { route: 'create', operationId, ...parse(z.strictObject({ ...session, ...selection, displayName }), data) };
  const match = parse(z.string().regex(/^"[\w-]{1,128}"$/u), request.headers['if-match'] ?? fail(428));
  const common = { operationId, match, grantId: target![1] };
  if (target![2] === 'replace') return { ...common, route: 'replace',
    ...parse(z.strictObject({ ...session, ...selection, displayName: displayName.optional() }), data) };
  if (target![2] === 'revoke') return { ...common, route: 'revoke', ...parse(z.strictObject(session), data) };
  return { ...common, route: 'patch', ...parse(patch, data) };
}

const errors: Record<number, string> = {
  400: 'invalid_request', 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 409: 'conflict',
  412: 'precondition_failed', 413: 'limit_exceeded', 428: 'precondition_required', 503: 'unavailable',
};

export function createLibrary(auth: AuthStore, access?: ManuscriptAccess) {
  const store = access?.state && createLibraryStore(access.workspace, access.state, auth.libraryIdentity());
  const manage = createManagement();
  async function handle(request: IncomingMessage, response: ServerResponse, route: string, current: () => string | undefined) {
    const send = (status: number, body: Record<string, unknown>) => {
      if (typeof body.etag === 'string') response.setHeader('etag', body.etag);
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ version: 1, ...body }));
    };
    try {
      function authorize() {
        const login = auth.permissions(request) ?? fail(401);
        if (!login.read && !login.manage) fail(403);
        if (route !== 'capabilities' && !(route === 'sources' ? login.read : login.manage)) fail(403);
        return login;
      }
      const login = authorize();
      if ((request.method !== 'GET' || request.headers.origin !== undefined || request.headers['sec-fetch-site'] === 'cross-site')
        && !auth.sameOrigin(request)) fail(403);
      if (!store || !access) fail(404);
      const input = await parameters(request, route);
      const verify = () => {
        if (response.destroyed || (input.sessionId && input.sessionId !== current())) fail(403);
        const fresh = authorize();
        if (fresh.read !== login.read || fresh.manage !== login.manage) fail(403);
      };
      verify();
      const snapshot = await access.sources();
      const root = pin(access.workspace);
      try {
        const result = store.run(snapshot, root, input.sessionId, view => {
          if (route !== 'capabilities') return manage(view, input, login.read);
          const { actorId, issuerId, workspaceId, roots } = view;
          const allowed = login.read ? ['library.read'] : [];
          if (login.manage && roots.length) allowed.push('source.manage');
          return { status: 200, body: { issuerId, actorId, workspaceId, enabled: ['sources'], allowed,
            requestable: roots.length && !login.manage ? ['source.manage'] : [] } };
        }, verify);
        send(result.status, result.body);
      } finally { root.close(); }
    } catch (error) {
      const status = error instanceof ManuscriptError ? error.status : 503;
      send(status, { error: { code: errors[status], retryable: status === 503 } });
    }
  }
  return { handle, view: store ? store.view : undefined, close: () => { if (store) store.close(); } };
}

import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ApiSchema } from '@livestore/sync-s2';
import { buildPullRequest, type S2Config } from '@livestore/sync-s2/s2-proxy-helpers';
import { Schema } from 'effect';
import type { ChatSyncRecent } from './chat-sync-recent.ts';

/** The owner supplies the one store ID belonging to the current native session. */
export type ChatSyncProxy = { config: S2Config; storeId(): string | undefined; confirm?(): Promise<boolean>; recent?(): Promise<ChatSyncRecent | undefined>; close?(): Promise<void> };

export async function pullChatSync(request: IncomingMessage, response: ServerResponse, proxy: ChatSyncProxy,
  authorized: () => boolean, track: (valid: () => boolean) => void) {
  const storeId = proxy.storeId();
  // The helper normalizes and truncates names. Require a pre-mapped ID so two
  // different native sessions can never silently address the same S2 stream.
  if (!storeId || !/^[a-zA-Z0-9_-]{1,100}$/u.test(storeId)) { response.writeHead(503).end(); return; }
  const confirmed = async () => { try { return !proxy.confirm || await proxy.confirm(); } catch { return false; } };
  const current = await confirmed();
  if (response.destroyed) return;
  if (!authorized()) { response.writeHead(401).end(); return; }
  if (!current || proxy.storeId() !== storeId) { response.writeHead(503).end(); return; }
  if (request.method === 'HEAD') { response.writeHead(200, { 'cache-control': 'no-store' }).end(); return; }
  if (request.method !== 'GET') { response.writeHead(405, { allow: 'GET, HEAD' }).end(); return; }
  const params = new URL(request.url ?? '/', 'http://localhost').searchParams;
  if (params.size !== 1 || params.getAll('args').length !== 1) { response.writeHead(400).end(); return; }
  let args: ApiSchema.PullArgs;
  // The helper's error path logs the complete request; decode the same public
  // schema directly to avoid logging arbitrary client-supplied payloads.
  try { args = Schema.decodeUnknownSync(ApiSchema.ArgsSchema)(params.get('args')); }
  catch { response.writeHead(400).end(); return; }
  if (args.storeId !== storeId || (args.s2SeqNum !== 'from-start' && !Number.isSafeInteger(args.s2SeqNum + 1))) {
    response.writeHead(403).end(); return;
  }
  const valid = () => authorized() && proxy.storeId() === storeId;
  const abort = new AbortController();
  response.once('close', () => abort.abort());
  track(valid);
  try {
    const pull = buildPullRequest({ config: proxy.config, args });
    const upstream = await fetch(pull.url, { headers: pull.headers, signal: abort.signal });
    if (response.destroyed || response.writableEnded) { await upstream.body?.cancel(); return; }
    if (!valid()) { await upstream.body?.cancel(); response.writeHead(401).end(); return; }
    const scopeCurrent = await confirmed();
    if (response.destroyed || response.writableEnded) { await upstream.body?.cancel(); return; }
    if (!scopeCurrent || !valid()) { await upstream.body?.cancel(); response.writeHead(503).end(); return; }
    if (!upstream.ok || !upstream.body || !upstream.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) {
      await upstream.body?.cancel(); response.writeHead(502).end(); return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream).on('error', () => response.destroy()).pipe(response);
  } catch {
    if (!response.destroyed) { if (!response.headersSent) response.writeHead(502); response.end(); }
  }
}

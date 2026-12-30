import { TtsSettingsError } from './tts-settings.ts';
import { elevenLabsVoices } from './elevenlabs-voice.ts';
import { BackgroundSettingsError, MAX_BACKGROUND_BYTES, backgroundMediaType } from './background-settings.ts';
import { BarkSettingsError } from './bark.ts';
import { ModelPreferenceError } from './model-preference.ts';
import { APPEARANCE_PATH, WORKSPACE_IMAGE_PATH } from '@lamplit/contracts';
import { imageHttp, stickerHttp } from '@lamplit/contracts/server';
import { createLibrary } from './library-http.ts';
import { createManuscripts, type ManuscriptAccess } from './manuscripts.ts';
import { ManuscriptError } from './manuscript-files.ts';
import { createChatSocket } from './chat.ts';
import { rangeOf, sendWorkspaceMedia } from './workspace-media-http.ts';
import { InvalidImageInput } from './images.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname } from 'node:path';
import { processLog } from './logging.ts';
import { keetEvent } from './keet.ts';
import sirv from 'sirv';
import { z } from 'zod';
import type { Partner } from './partner.ts';
import { PET_ACTIVITIES } from './pet.ts';
import type { ConversationSearch } from './conversation-search.ts';
import { AuthFailure, ownerId, type AuthStore } from './auth.ts';
import { receiverAuthorized } from './post.ts';
import { FileOperationNotFound, FileOperationRetired } from './store.ts';
import { validateManifest } from './file-operations.ts';
import { createImageThumbnails, readThumbnailSource, thumbnailIdentity } from './image-thumbnails.ts';
import { pullChatSync, type ChatSyncProxy } from './chat-sync-proxy.ts';

const keetEventBodyLimit = 128 * 1024;

async function body(request: IncomingMessage, limit = 65536): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) { request.resume(); throw new Error('Request is too large'); }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}
/** Cancellation drains the HTTP body rather than destroying the response socket. */
function requestBody(request: IncomingMessage): ReadableStream<Uint8Array> {
  let cancelled = false;
  return new ReadableStream({
    start(controller) {
      request.on('data', chunk => { if (!cancelled) controller.enqueue(chunk); });
      request.once('end', () => { if (!cancelled) controller.close(); });
      request.once('error', error => { if (!cancelled) controller.error(error); });
    },
    cancel() { cancelled = true; request.resume(); },
  });
}
function json(response: ServerResponse, value: unknown, status = 200, cacheControl = 'no-store') {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': cacheControl });
  response.end(JSON.stringify(value));
}
export function createWebServer(partner: Partner, assets: string, options: { auth: AuthStore; manuscripts?: ManuscriptAccess; keetReceiver?: string; conversationSearch?: ConversationSearch; chatSync?: ChatSyncProxy }) {
  const library = createLibrary(options.auth, options.manuscripts);
  const manuscripts = createManuscripts(options.manuscripts, library.view);
  const serve = sirv(assets, {
    single: false,
    setHeaders(response, pathname) {
      if (/\/assets\/[^/]+-[\w-]{8,}\.[\w.]+$/u.test(pathname))
        response.setHeader('cache-control', 'public, max-age=31536000, immutable');
      else if (pathname === '/' || pathname.endsWith('.html') || extname(pathname) === '')
        response.setHeader('cache-control', 'no-cache');
    },
  });
  const authorize = async (request: IncomingMessage) => {
    try { return await options.auth.authorize(request); } catch { return false; }
  };
  const streams = new Map<ServerResponse, IncomingMessage>();
  const streamScopes = new Map<ServerResponse, () => boolean>();
  const activeSockets = new Map<import('ws').WebSocket, IncomingMessage>();
  let activeFileDownloads = 0;
  let activeWorkspaceMedia = 0;
  const thumbnails = createImageThumbnails();
  function holdFileDownload(response: ServerResponse): () => void {
    activeFileDownloads++;
    let handlerDone = false, responseDone = response.writableFinished || response.destroyed, released = false;
    const release = () => {
      if (released || !handlerDone || !responseDone) return;
      released = true;
      response.off('finish', terminal); response.off('close', terminal); response.off('error', terminal);
      activeFileDownloads--;
    };
    const terminal = () => { responseDone = true; release(); };
    response.once('finish', terminal); response.once('close', terminal); response.once('error', terminal);
    return () => {
      handlerDone = true;
      release();
    };
  }
  const stillAuthorized = (request: IncomingMessage) => {
    try { return options.auth.authorize(request); } catch { return false; }
  };
  const revokeConnections = () => {
    for (const [socket, request] of activeSockets) if (!stillAuthorized(request)) socket.terminate();
    for (const [response, request] of streams) if (!stillAuthorized(request)) response.end();
    for (const [response, valid] of streamScopes) if (!valid()) response.end();
  };
  const revocationTimer = setInterval(revokeConnections, 1000);
  revocationTimer.unref();
  const server = createServer(async (request, response) => {
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('referrer-policy', 'no-referrer');
    response.setHeader('x-frame-options', 'DENY');
    let human = false;
    const unauthorized = () => json(response, { error: { code: 'unauthorized', message: 'Sign in to continue.' } }, 401);
    const humanJson = (value: unknown, status = 200, cacheControl = 'no-store') => stillAuthorized(request) ? json(response, value, status, cacheControl) : unauthorized();
    try {
      const path = new URL(request.url ?? '/', 'http://localhost').pathname;
      if (path === '/api/post/events' && request.method === 'POST') response.once('close', () => processLog('post.receiver', { status: response.writableFinished ? response.statusCode : 0 }));
      if (path === '/.well-known/oauth-authorization-server/api/auth') {
        if (request.method !== 'GET') return json(response, { error: 'Method not allowed' }, 405);
        await options.auth.handle(request, response, revokeConnections); return;
      }
      if (!path.startsWith('/api/')) {
        if (path === '/chat' || path === '/consent') request.url = '/';
        return serve(request, response, () => json(response, { error: 'Not found' }, 404));
      }
      const serviceRoute = request.method === 'POST' && (path === '/api/post/events' || path === '/api/keet/events');
      if (path.startsWith('/api/auth/')) {
        const fail = (code: string, message: string, status: number) => json(response, { error: { code, message } }, status);
        if (path === '/api/auth/status') {
          if (request.method !== 'GET') return fail('method_not_allowed', 'Method not allowed', 405);
          return json(response, { mode: 'passkey', state: options.auth.status(request) });
        }
        if (path === '/api/auth/pairing' || path === '/api/auth/consent-details') {
          if (request.method !== 'POST') return fail('method_not_allowed', 'Method not allowed', 405);
          if (!options.auth.sameOrigin(request)) return fail('forbidden_origin', 'Open the configured site origin and try again.', 403);
          if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return fail('invalid_request', 'Expected a JSON request.', 400);
          if (path === '/api/auth/consent-details' && !options.auth.authorizeSession(request)) return fail('unauthorized', 'Sign in to continue.', 401);
          let input: unknown;
          try { input = await body(request); } catch { return fail('invalid_request', 'Invalid JSON request.', 400); }
          if (path === '/api/auth/pairing') {
            const parsed = z.object({ code: z.string().min(1).max(256) }).strict().safeParse(input);
            if (!parsed.success) return fail('invalid_request', 'Enter a pairing code.', 400);
            try { response.setHeader('set-cookie', options.auth.pairingCookie(parsed.data.code)); return json(response, { ok: true }); }
            catch (error) { if (error instanceof AuthFailure) return fail(error.code, 'Pairing code is invalid or expired; generate a new code on the host.', 401); throw error; }
          }
          const parsed = z.object({ oauth_query: z.string().min(1).max(16384) }).strict().safeParse(input);
          if (!parsed.success) return fail('invalid_oauth_request', 'Authorization request is invalid or expired.', 400);
          try { return json(response, await options.auth.consentDetails(parsed.data.oauth_query)); }
          catch { return fail('invalid_oauth_request', 'Authorization request is invalid or expired.', 400); }
        }
        const allowed = new Set([
          '/api/auth/passkey/generate-register-options', '/api/auth/passkey/verify-registration',
          '/api/auth/passkey/generate-authenticate-options', '/api/auth/passkey/verify-authentication',
          '/api/auth/get-session', '/api/auth/sign-out', '/api/auth/oauth2/authorize',
          '/api/auth/oauth2/consent', '/api/auth/oauth2/continue', '/api/auth/oauth2/token',
          '/api/auth/oauth2/revoke', '/api/auth/oauth2/introspect',
        ]);
        if (!allowed.has(path)) return fail('invalid_request', 'Not found.', 404);
        const authorizationNavigation = path === '/api/auth/oauth2/authorize' && request.method === 'GET';
        const nativeEndpoint = ['/api/auth/oauth2/token', '/api/auth/oauth2/revoke', '/api/auth/oauth2/introspect'].includes(path);
        if (request.method !== 'GET' && !nativeEndpoint && !options.auth.sameOrigin(request)) return fail('forbidden_origin', 'Open the configured site origin and try again.', 403);
        if (!authorizationNavigation && request.headers['sec-fetch-site'] === 'cross-site') return fail('forbidden_origin', 'Open the configured site origin and try again.', 403);
        if (!authorizationNavigation && request.headers.origin && !options.auth.sameOrigin(request)) return fail('forbidden_origin', 'Open the configured site origin and try again.', 403);
        response.setHeader('cache-control', 'no-store');
        await options.auth.handle(request, response, revokeConnections);
        return;
      }
      if (path.startsWith('/api/library/v1/')) {
        const signal = partner.historySignal();
        await library.handle(request, response, path.slice('/api/library/v1/'.length),
          () => signal.aborted ? undefined : partner.historySession());
        return;
      }
      if (!serviceRoute) {
        human = true;
        if (!await authorize(request)) return unauthorized();
        if ((request.method !== 'GET' && request.method !== 'HEAD') || request.headers.origin || request.headers['sec-fetch-site'] === 'cross-site') {
          if (!options.auth.sameOrigin(request)) return json(response, { error: { code: 'forbidden_origin', message: 'Open the configured site origin and try again.' } }, 403);
        }
      }
      if (path.startsWith('/api/manuscripts/')) {
        if (request.method !== 'GET') return humanJson({ error: 'Method not allowed' }, 405);
        try {
          const signal = partner.historySignal();
          const current = () => signal.aborted || response.destroyed ? undefined : partner.historySession();
          await manuscripts(path.slice('/api/manuscripts/'.length), new URL(request.url!, 'http://localhost').searchParams, current, (data, verify) => {
            if (!stillAuthorized(request)) return unauthorized();
            verify();
            if (!stillAuthorized(request)) return unauthorized();
            response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            response.end(data);
          });
        } catch (error) {
          humanJson({ error: 'Manuscripts unavailable' }, error instanceof ManuscriptError ? error.status : 503);
        }
        return;
      }
      if (path === '/api/chat/sync' && options.chatSync) {
        await pullChatSync(request, response, options.chatSync, () => stillAuthorized(request), valid => {
          streams.set(response, request); streamScopes.set(response, valid);
          response.once('close', () => { streams.delete(response); streamScopes.delete(response); });
        });
        return;
      }
      if (path === '/api/chat/sync/recent' && options.chatSync) {
        if (request.method !== 'GET') return json(response, { error: 'Method not allowed' }, 405);
        if (new URL(request.url ?? '/', 'http://localhost').search) return json(response, { error: 'Invalid query' }, 400);
        try {
          const recent = await options.chatSync.recent?.();
          if (!stillAuthorized(request)) return unauthorized();
          return recent ? humanJson(recent) : json(response, { error: 'Chat sync unavailable' }, 503);
        } catch { return stillAuthorized(request) ? json(response, { error: 'Chat sync unavailable' }, 503) : unauthorized(); }
      }
      if (path === '/api/background-settings' || path.startsWith('/api/background-settings/')) {
        const fail = (code: string, status: number) => json(response,{error:{code,message:'Background could not be confirmed. Refresh settings before trying again.'}},status);
        if (path === '/api/background-settings') {
          if (request.method !== 'GET') return fail('method_not_allowed',405);
          return humanJson(partner.backgroundSettings());
        }
        const kind = path.slice('/api/background-settings/'.length);
        if (kind !== 'landscape' && kind !== 'portrait') return fail('invalid_background',400);
        if (request.method !== 'POST') return fail('method_not_allowed',405);
        const mediaType = backgroundMediaType(request.headers['content-type']);
        if (!mediaType) { request.resume(); return fail('invalid_background_type',415); }
        if (Number(request.headers['content-length']) > MAX_BACKGROUND_BYTES) { request.resume(); return fail('background_too_large',413); }
        try {
          let size = 0; const chunks: Buffer[] = [];
          for await (const chunk of request.iterator({destroyOnReturn:false})) {
            size += chunk.length;
            if (size > MAX_BACKGROUND_BYTES) { request.resume(); return fail('background_too_large',413); }
            chunks.push(chunk);
          }
          if (!stillAuthorized(request)) return unauthorized();
          return humanJson(await partner.saveBackground(kind,Buffer.concat(chunks),mediaType,() => stillAuthorized(request)));
        } catch (error) {
          return fail(error instanceof BackgroundSettingsError ? error.code : 'background_settings_unavailable',error instanceof BackgroundSettingsError ? error.status : 503);
        }
      }
      if (path === '/api/tts/settings' || path === '/api/tts/settings/key' || path === '/api/tts/elevenlabs/voices') {
        const fail = (code: string, status: number) => json(response, { error: { code, message: 'Voice output settings could not be confirmed. Refresh before trying again.' } }, status);
        const isSettings = path === '/api/tts/settings';
        const isKey = path === '/api/tts/settings/key';
        if (isSettings ? request.method !== 'GET' && request.method !== 'POST' : isKey ? request.method !== 'POST' : request.method !== 'GET') return fail('method_not_allowed', 405);
        try {
          if (!isSettings && !isKey) {
            const params = new URL(request.url!, 'http://localhost').searchParams;
            const cursors = params.getAll('cursor');
            if ([...params.keys()].some(key => key !== 'cursor') || cursors.length > 1 || (cursors.length && (!cursors[0] || cursors[0].length > 2048 || /[\x00-\x1f\x7f]/u.test(cursors[0])))) return fail('invalid_cursor', 400);
            const { keys } = await partner.ttsSettings.selection();
            if (!keys.elevenlabs) return fail('tts_key_required', 400);
            return humanJson(await elevenLabsVoices(keys.elevenlabs, cursors[0]));
          }
          if (request.method === 'GET') return humanJson(await partner.ttsSettings.snapshot());
          if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return fail('invalid_tts_settings', 400);
          let input: unknown;
          try { input = await body(request, 4096); } catch { return fail('invalid_tts_settings', 400); }
          return humanJson(isKey ? await partner.ttsSettings.saveKey(input, () => stillAuthorized(request)) : await partner.ttsSettings.save(input, () => stillAuthorized(request)));
        } catch (error) {
          return fail(error instanceof TtsSettingsError ? error.code : 'tts_settings_unavailable', error instanceof TtsSettingsError ? error.status : 503);
        }
      }
      if (path === '/api/bark/settings') {
        const fail = (code: string, status: number) => json(response, { error: { code, message: 'Notification settings could not be confirmed. Refresh settings before trying again.' } }, status);
        if (request.method !== 'GET' && request.method !== 'POST') return fail('method_not_allowed', 405);
        try {
          if (request.method === 'GET') return humanJson(await partner.bark.snapshot());
          if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return fail('invalid_bark_settings', 400);
          let input: unknown;
          try { input = await body(request, 4096); } catch { return fail('invalid_bark_settings', 400); }
          return humanJson(await partner.bark.save(input, () => stillAuthorized(request)));
        } catch (error) {
          return fail(error instanceof BarkSettingsError ? error.code : 'bark_settings_unavailable', error instanceof BarkSettingsError ? error.status : 503);
        }
      }
      if (path === '/api/bark/test') {
        const fail = (code: string, status: number) => json(response, { error: { code, message: 'Test notification could not be confirmed.' } }, status);
        if (request.method !== 'POST') return fail('method_not_allowed', 405);
        if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return fail('invalid_request', 400);
        let input: unknown;
        try { input = await body(request, 4096); } catch { return fail('invalid_request', 400); }
        if (!z.object({}).strict().safeParse(input).success) return fail('invalid_request', 400);
        try { return humanJson(await partner.bark.test(() => stillAuthorized(request))); }
        catch (error) {
          if (!stillAuthorized(request)) return unauthorized();
          return fail(error instanceof BarkSettingsError ? error.code : 'bark_settings_unavailable', error instanceof BarkSettingsError ? error.status : 503);
        }
      }
      if (path === '/api/chat/models') {
        const fail = (code: string, message: string, status: number) => json(response, { error: { code, message } }, status);
        if (request.method !== 'GET' && request.method !== 'POST') return fail('method_not_allowed', 'Method not allowed.', 405);
        try {
          if (request.method === 'GET') return humanJson(await partner.models());
          if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return fail('invalid_request', 'Expected a JSON request.', 400);
          let input: unknown;
          try { input = await body(request, 4096); } catch { return fail('invalid_request', 'Invalid JSON request.', 400); }
          return humanJson(await partner.selectModel(input, () => authorize(request), () => stillAuthorized(request)));
        } catch (error) {
          if (error instanceof ModelPreferenceError) return fail(error.code, error.message, error.status);
          return fail('model_unavailable', 'Model preference is unavailable.', 503);
        }
      }
      if (path === APPEARANCE_PATH) {
        if (request.method !== 'GET') return json(response, { error: 'Method not allowed' }, 405);
        return json(response, partner.appearance());
      }
      if (path === WORKSPACE_IMAGE_PATH) {
        if (request.method !== 'GET') return json(response, { error: 'Method not allowed' }, 405);
        // searchParams has already decoded the query; preserve literal % paths.
        const image = await partner.workspaceImage(new URL(request.url!, 'http://localhost').searchParams.get('path'));
        if (!stillAuthorized(request)) return unauthorized();
        if (!image) return json(response, { error: 'Workspace image unavailable' }, 404);
        response.writeHead(200, { 'content-type': image.mediaType, 'cache-control': 'no-store' });
        response.end(image.bytes); return;
      }
      if (path === '/api/chat/workspace-media') {
        if (request.method !== 'GET') return json(response, { error: 'Method not allowed' }, 405);
        const query = new URL(request.url!, 'http://localhost').searchParams;
        const kind = query.get('kind');
        if ([...query.keys()].length !== 2 || query.getAll('kind').length !== 1 || query.getAll('path').length !== 1 || (kind !== 'audio' && kind !== 'video'))
          return json(response, { error: 'Workspace media unavailable' }, 404);
        if (activeWorkspaceMedia >= 4) return json(response, { error: 'Workspace media busy' }, 503);
        activeWorkspaceMedia++;
        try {
          // URLSearchParams performs the only query decoding; '%' remains literal.
          const file = await partner.workspaceMedia(query.get('path'), kind);
          if (!file) { if (!await authorize(request)) return unauthorized(); return json(response, { error: 'Workspace media unavailable' }, 404); }
          try {
            if (!await authorize(request)) return unauthorized();
            await sendWorkspaceMedia(request, response, file, () => authorize(request));
          } finally { await file.close(); }
          return;
        } finally { activeWorkspaceMedia--; }
      }
      if (path === '/api/chat/file-operations' || path.startsWith('/api/chat/file-operations/')) {
        response.setHeader('cache-control', 'private, no-store');
        response.setHeader('content-security-policy', "sandbox; default-src 'none'");
        const owner = { ownerId, sessionId: partner.currentSessionId() };
        const check = () => authorize(request), commit = () => stillAuthorized(request);
        const scopeError = async () => {
          if (!stillAuthorized(request) || partner.currentSessionId() !== owner.sessionId) return 403;
          return partner.fileReadAllowed(owner.sessionId, () => stillAuthorized(request)) ? undefined : 403;
        };
        const intakeAllowed = async (manifest: ReturnType<typeof validateManifest>) => {
          const limits = await partner.sharedFileLimits();
          if (!limits) return false;
          return manifest.files.length <= limits.maxFilesPerMessage && manifest.files.every(file => file.size <= limits.maxFileBytes) && manifest.files.reduce((sum, file) => sum + file.size, 0) <= limits.maxMessageFileBytes;
        };
        try {
          if (request.method !== 'GET' && !await partner.sharedFileLimits()) { request.resume(); return json(response, { error: 'File intake unavailable' }, 503); }
          if (path === '/api/chat/file-operations') {
            if (request.method !== 'POST') return json(response, { error: 'Method not allowed' }, 405);
            if (request.headers['content-type'] !== 'application/json') return json(response, { error: 'Invalid content type' }, 415);
            if (Number(request.headers['content-length']) > 32_768) { request.resume(); return json(response, { error: 'Manifest too large' }, 413); }
            const manifest = validateManifest(await body(request, 32_768));
            if (!await intakeAllowed(manifest)) return json(response, { error: 'File intake unavailable' }, 503);
            return humanJson(await partner.fileOperationReserve(manifest, owner, check, commit));
          }
          const parts = path.slice('/api/chat/file-operations/'.length).split('/');
          const operationId = parts[0]!;
          if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u.test(operationId)) throw new Error('Invalid operation');
          const current = await partner.fileOperationStatus(operationId, owner, check);
          if (!current) {
            const scope = await scopeError(); if (scope) { response.writeHead(scope); response.end(); return; }
            response.writeHead(404); response.end(); return;
          }
          if (parts.length === 1 && request.method === 'GET') {
            const scope = await scopeError(); if (scope) { response.writeHead(scope); response.end(); return; }
            return humanJson(current);
          }
          if (!await intakeAllowed(current.manifest)) { request.resume(); return json(response, { error: 'File intake unavailable' }, 503); }
          if (parts.length === 2 && parts[1] === 'complete' && request.method === 'POST') return humanJson(await partner.fileOperationComplete(operationId, owner, check, commit));
          if (parts.length === 3 && parts[1] === 'files' && request.method === 'PUT') {
            if (request.headers['content-type'] !== 'application/octet-stream') return json(response, { error: 'Invalid content type' }, 415);
            const file = current.manifest.files.find(item => item.id === parts[2]);
            if (!file) throw new Error('Unknown file');
            const length = request.headers['content-length'];
            if (length !== undefined && (!/^\d+$/u.test(length) || Number(length) !== file.size)) throw new Error('File size mismatch');
            await partner.fileOperationReceive(operationId, file.id, request.iterator({ destroyOnReturn: false }), owner, check, commit);
            if (!stillAuthorized(request)) return unauthorized();
            response.writeHead(204); response.end(); return;
          }
          return json(response, { error: 'Method not allowed' }, 405);
        } catch (error) {
          request.resume();
          if (error instanceof FileOperationRetired || error instanceof FileOperationNotFound) {
            const scope = await scopeError(); if (scope) { response.writeHead(scope); response.end(); return; }
            if (error instanceof FileOperationNotFound) { response.writeHead(404); response.end(); return; }
            return json(response, { error: { code: 'file_operation_retired', message: error.message } }, 410);
          }
          if (!stillAuthorized(request)) return unauthorized();
          return json(response, { error: 'File operation failed' }, 400);
        }
      }
      if (path.startsWith('/api/chat/files/')) {
        if (request.method === 'GET') {
          response.setHeader('cache-control', 'private, no-store');
          const id = path.slice('/api/chat/files/'.length);
          if (!/^[A-Za-z0-9_-]{1,100}$/u.test(id)) return json(response, { error: 'Invalid file' }, 400);
          if (activeFileDownloads >= 4) return json(response, { error: 'File downloads busy' }, 503);
          const finishDownload = holdFileDownload(response);
          try {
            const owner = { ownerId, sessionId: partner.currentSessionId() };
            const file = await partner.openSharedFile(id, owner);
            if (!file) return json(response, { error: 'Missing file' }, 404);
            try {
              if (!partner.fileReadAllowed(owner.sessionId, () => stillAuthorized(request))) return unauthorized();
              response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment', 'content-length': file.size, 'cache-control': 'private, no-store', 'content-security-policy': "sandbox; default-src 'none'", 'x-content-type-options': 'nosniff' });
              if (file.size === 0) { response.end(); return; }
              const stream = file.handle.createReadStream({ start: 0, end: file.size - 1, autoClose: false, highWaterMark: 64 * 1024 });
              try {
                let sent = 0;
                for await (const chunk of stream) {
                  if (!partner.fileReadAllowed(owner.sessionId, () => stillAuthorized(request)) || response.destroyed) { response.destroy(); break; }
                  sent += chunk.length;
                  if (sent > file.size) { response.destroy(); break; }
                  if (!response.write(chunk)) await new Promise<void>((resolve, reject) => {
                    const done = () => { response.off('close', closed); response.off('error', failed); resolve(); };
                    const closed = () => { response.off('drain', done); response.off('error', failed); reject(new Error('Download closed')); };
                    const failed = (error: Error) => { response.off('drain', done); response.off('close', closed); reject(error); };
                    response.once('drain', done); response.once('close', closed); response.once('error', failed);
                  });
                }
                if (!response.destroyed) { if (sent === file.size) response.end(); else response.destroy(); }
              } finally { stream.destroy(); }
            } finally { await file.handle.close(); }
            return;
          } finally { finishDownload(); }
        }
        return json(response, { error: 'Method not allowed' }, 405);
      }
      if (path === '/api/chat/images' || path.startsWith('/api/chat/media/')) {
        // The same-host Origin above is validated before reconstructing the external POST URL.
        const origin = options.auth.origin;
        const webRequest = new Request(`${origin}${request.url}`, {
          method: request.method,
          headers: new Headers(Object.entries(request.headers).flatMap(([key, value]) => value === undefined ? [] : [[key, Array.isArray(value) ? value.join(',') : value] as [string,string]])),
          ...(request.method === 'POST' ? { body: requestBody(request), duplex: 'half' } : {}),
        } as RequestInit);
        const result = await imageHttp(webRequest, { upload: value => partner.uploadImages(value, () => authorize(request), () => stillAuthorized(request)), media: (id, variant) => partner.sharedMedia(id, variant) }, async () => {
          if (!await authorize(request)) return null;
          return { sessionId: partner.currentSessionId(), limits: await partner.sharedImageLimits() };
        });
        const bytes = Buffer.from(await result!.arrayBuffer());
        if (!stillAuthorized(request)) return unauthorized();
        response.writeHead(result!.status, Object.fromEntries(result!.headers));
        response.end(bytes); return;
      }
      if (path.startsWith('/api/image-thumbnails/')) {
        if (request.method !== 'GET') return json(response, { error: 'Method not allowed' }, 405);
        const parts = path.slice('/api/image-thumbnails/'.length).split('/');
        const [kind, id] = parts;
        if (parts.length !== 2 || (kind !== 'chat' && kind !== 'album') || !id || !(kind === 'chat' ? /^[A-Za-z0-9_-]{1,100}$/u : /^[a-f0-9]{64}$/u).test(id)) return json(response, { error: 'Image not found' }, 404);
        const sessionId = partner.currentSessionId();
        const abort = new AbortController();
        const closed = () => abort.abort();
        response.once('close', closed);
        const admitted = await thumbnails.acquire(abort.signal);
        response.off('close', closed);
        if (!admitted) { if (!response.destroyed) return json(response, { error: 'Image processing busy' }, 503); return; }
        try {
          if (response.destroyed) return;
          if (!stillAuthorized(request)) return unauthorized();
          if (!partner.fileReadAllowed(sessionId, () => stillAuthorized(request))) return json(response, { error: 'Session unavailable' }, 403);
          const source = await partner.thumbnailSource(kind, id);
          if (!stillAuthorized(request)) return unauthorized();
          if (!partner.fileReadAllowed(sessionId, () => stillAuthorized(request))) return json(response, { error: 'Session unavailable' }, 403);
          const fingerprint = source ? await thumbnailIdentity(source) : undefined;
          const image = source && fingerprint ? await thumbnails.render(kind, fingerprint, () => readThumbnailSource(source, fingerprint)) : undefined;
          // Resolve the original again and check its identity even on cache hits.
          const current = image ? await partner.thumbnailSource(kind, id) : undefined;
          const currentFingerprint = current ? await thumbnailIdentity(current) : undefined;
          if (!stillAuthorized(request)) return unauthorized();
          if (!partner.fileReadAllowed(sessionId, () => stillAuthorized(request))) return json(response, { error: 'Session unavailable' }, 403);
          if (!image || !fingerprint || currentFingerprint !== fingerprint) return json(response, { error: 'Image not found' }, 404);
          response.writeHead(200, { 'content-type': 'image/webp', 'content-length': image.length, 'cache-control': 'private, no-store' });
          response.end(image); return;
        } finally { thumbnails.release(); }
      }
      if (path === '/api/stickers' || path.startsWith('/api/stickers/')) {
        const origin = options.auth.origin;
        const webRequest = new Request(`${origin}${request.url}`, {
          method: request.method,
          headers: new Headers(Object.entries(request.headers).flatMap(([key, value]) => value === undefined ? [] : [[key, Array.isArray(value) ? value.join(',') : value] as [string,string]])),
          ...(request.method === 'POST' ? { body: requestBody(request), duplex: 'half' } : {}),
        } as RequestInit);
        const backend = partner.stickerBackend(() => authorize(request), () => stillAuthorized(request));
        const importZip = backend.importZip;
        let importError: unknown;
        backend.importZip = async (...args) => { try { return await importZip(...args); } catch (error) { importError = error; throw error; } };
        const result = await stickerHttp(webRequest, backend, async () => {
          if (!await authorize(request)) return null;
          return { sessionId: partner.currentSessionId() };
        });
        const bytes = Buffer.from(await result!.arrayBuffer());
        if (!stillAuthorized(request)) return unauthorized();
        if (result!.status === 400 && importError) {
          const message = importError instanceof Error ? importError.message : '';
          const failure = /timed out/iu.test(message) ? { code: 'import_timeout', message: 'Sticker import exceeded its processing time limit.' }
            : /too large|exceeds|size limit|excessive/iu.test(message) ? { code: 'import_limit', message: 'Sticker archive or image exceeds its size or animation limits.' }
            : /invalid|duplicate|manifest|zip|unsupported|conflict/iu.test(message) || (importError as { name?: string }).name === 'ZodError' ? { code: 'invalid_import', message: 'Sticker archive, manifest or image is invalid.' }
            : { code: 'import_failed', message: 'Sticker import failed; check storage and try again.' };
          return json(response, { error: failure }, 400);
        }
        response.writeHead(result!.status, Object.fromEntries(result!.headers));
        response.end(bytes); return;
      }
      if (path === '/api/post/events' && request.method === 'POST') {
        if (!partner.postEnabled) return json(response, { error: 'Post ingress unavailable' }, 404);
        if (!partner.authorizePost(request.headers.authorization)) return json(response, { error: 'Unauthorized' }, 401);
        let raw: string;
        const timer = setTimeout(() => request.destroy(), 10_000);
        try {
          if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') return json(response, { error: 'Invalid Post content type' }, 415);
          let size = 0; const chunks: Buffer[] = [];
          for await (const chunk of request) {
            size += chunk.length;
            if (size > 2 * 1024 * 1024) return json(response, { error: 'Post event too large' }, 413);
            chunks.push(chunk);
          }
          let value: unknown;
          try { raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)); value = JSON.parse(raw); } catch { return json(response, { error: 'Invalid Post event' }, 400); }
          try { await partner.ingestPost(value,raw); }
          catch (error) {
            const code = (error as { code?: string }).code;
            return json(response, { error: code === 'INVALID_POST_EVENT' ? 'Invalid Post event' : code === 'MESSAGE_IDENTITY_CONFLICT' ? 'Post identity conflict' : 'Post receipt unavailable' }, code === 'INVALID_POST_EVENT' ? 422 : code === 'MESSAGE_IDENTITY_CONFLICT' ? 409 : 503);
          }
        } finally { clearTimeout(timer); }
        return json(response, { accepted: true }, 202);
      }
      if (path === '/api/keet/events' && request.method === 'POST') {
        if (!partner.keetEnabled) return json(response, { error: 'Keet ingress unavailable' }, 404);
        if (!options.keetReceiver || !receiverAuthorized(request.headers.authorization, options.keetReceiver)) return json(response, { error: 'Unauthorized' }, 401);
        let raw: unknown;
        try { raw = await body(request, keetEventBodyLimit); }
        catch { return json(response, { error: 'Invalid Keet event' }, 400); }
        const parsed = keetEvent.safeParse(raw);
        if (!parsed.success) return json(response, { error: 'Invalid Keet event' }, 422);
        try { await partner.ingestKeet(parsed.data); }
        catch { return json(response, { error: 'Keet admission unavailable' }, 503); }
        return json(response, { accepted: true }, 202);
      }
      if (path === '/api/conversation-search' && request.method === 'GET') {
        const params = Object.fromEntries(new URL(request.url!, 'http://localhost').searchParams);
        const parsed = z.object({ q: z.string().trim().min(1).max(500) }).strict().safeParse(params);
        if (!parsed.success) return json(response, { error: 'Invalid search query' }, 400);
        try {
          if (!options.conversationSearch) throw new Error('Search unavailable');
          return humanJson(await options.conversationSearch.search(parsed.data.q));
        } catch { return humanJson({ error: 'Search unavailable' }, 503); }
      }
      if (path.startsWith('/api/conversation-search/') && request.method === 'GET') {
        const id = path.slice('/api/conversation-search/'.length);
        if (!z.uuid().safeParse(id).success) return json(response, { error: 'Invalid record id' }, 400);
        try {
          if (!options.conversationSearch) throw new Error('Search unavailable');
          return humanJson(await options.conversationSearch.read(id));
        } catch { return humanJson({ error: 'Record unavailable' }, 404); }
      }
      if (path === '/api/diary' && request.method === 'GET') {
        try { return humanJson({ entries: await partner.diary() }); }
        catch { return humanJson({ error: 'Diary unavailable' }, 500); }
      }
      if (path === '/api/alarms' && request.method === 'GET') return json(response, { alarms: partner.alarms() });
      if (path.startsWith('/api/diary/') && request.method === 'GET') {
        const name = path.slice('/api/diary/'.length);
        try {
          const text = await partner.diaryEntry(name);
          if (!stillAuthorized(request)) return unauthorized();
          return text === 'too-large' ? json(response, { error: 'Diary entry too large' }, 413) : text === undefined ? json(response, { error: 'Diary entry not found' }, 404) : json(response, { name, text });
        } catch { return humanJson({ error: 'Diary unavailable' }, 500); }
      }
      if (path.startsWith('/api/images/') && request.method === 'GET') {
        const id = z.string().regex(/^[a-f0-9]{64}$/u).parse(path.slice('/api/images/'.length));
        const image = await partner.image(id);
        if (!stillAuthorized(request)) return unauthorized();
        if (!image) return json(response, { error: 'Image not found' }, 404);
        response.writeHead(200, { 'content-type': image.media_type, 'cache-control': 'no-store' });
        response.end(image.data); return;
      }
      if (path === '/api/conversation-images' && request.method === 'GET') {
        const params = Object.fromEntries(new URL(request.url!, 'http://localhost').searchParams);
        const options = z.object({ limit: z.coerce.number().int().min(1).max(50).optional(), cursor: z.string().min(1).max(500).optional() }).strict().parse(params);
        return humanJson(await partner.conversationImages(options));
      }
      if (path === '/api/conversation-media' && request.method === 'GET') {
        const query = new URL(request.url!, 'http://localhost').searchParams;
        if ([...query.keys()].some(key => query.getAll(key).length !== 1)) throw new Error('Duplicate parameter');
        const input = z.object({ sessionId: z.string().min(1).max(512), kind: z.enum(['voice', 'file']), cursor: z.string().min(1).max(4096).optional() }).strict().parse(Object.fromEntries(query));
        const titles = input.kind === 'voice' && request.headers['x-etos-voice-title'] === '1';
        response.appendHeader('Vary', 'X-ETOS-Voice-Title');
        return humanJson(await partner.conversationMedia(input.sessionId, input.kind, input.cursor, titles), 200, 'private, no-store');
      }
      if (path.startsWith('/api/conversation-images/') && request.method === 'GET') {
        const id = z.string().regex(/^[a-f0-9]{64}$/u).parse(path.slice('/api/conversation-images/'.length));
        const image = await partner.conversationImage(id);
        if (!stillAuthorized(request)) return unauthorized();
        if (!image) return json(response, { error: 'Image not found' }, 404);
        response.writeHead(200, { 'content-type': image.media_type, 'cache-control': 'no-store' }); response.end(image.data); return;
      }
      if (path.startsWith('/api/audio/') && request.method === 'GET') {
        const id = z.string().regex(/^[a-f0-9]{64}\.mp3$/u).parse(path.slice('/api/audio/'.length));
        const audio = await partner.audio(id.slice(0, -4));
        if (!stillAuthorized(request)) return unauthorized();
        if (!audio) return json(response, { error: 'Audio not found' }, 404);
        const headers = { 'content-type': 'audio/mpeg', 'cache-control': 'no-store', 'accept-ranges': 'bytes' };
        const requested = request.headers.range;
        const range = requested === undefined ? undefined : rangeOf(requested, audio.length);
        if (requested !== undefined && !range) {
          response.writeHead(416, { ...headers, 'content-range': `bytes */${audio.length}` }); response.end(); return;
        }
        const data = range ? audio.subarray(range.start, range.end + 1) : audio;
        response.writeHead(range ? 206 : 200, { ...headers, 'content-length': data.length,
          ...(range ? { 'content-range': `bytes ${range.start}-${range.end}/${audio.length}` } : {}) });
        response.end(data); return;
      }
      if (path.startsWith('/api/avatars/') && request.method === 'GET') {
        const kind = z.enum(['companion', 'user']).parse(path.slice('/api/avatars/'.length));
        const avatar = partner.avatar(kind);
        if (!avatar) return json(response, { error: 'Avatar not found' }, 404);
        response.writeHead(200, { 'content-type': avatar.mediaType, 'cache-control': 'no-store' });
        response.end(avatar.data); return;
      }
      if (path.startsWith('/api/backgrounds/') && request.method === 'GET') {
        const kind = z.enum(['landscape', 'portrait']).parse(path.slice('/api/backgrounds/'.length));
        const background = partner.background(kind);
        if (!background) return json(response, { error: 'Background not found' }, 404);
        response.writeHead(200, { 'content-type': background.mediaType, 'cache-control': 'no-store' });
        response.end(background.data); return;
      }
      if (path.startsWith('/api/pet-assets/') && request.method === 'GET') {
        const activity = path.slice('/api/pet-assets/'.length);
        if (!PET_ACTIVITIES.includes(activity as typeof PET_ACTIVITIES[number])) return json(response, { error: 'Pet asset not found' }, 404);
        const asset = await partner.petAsset(activity as typeof PET_ACTIVITIES[number]);
        if (!stillAuthorized(request)) return unauthorized();
        if (!asset) return json(response, { error: 'Pet asset not found' }, 404);
        const metadata = asset.manifest.clips[activity as typeof PET_ACTIVITIES[number]];
        response.writeHead(200, { 'content-type': 'image/webp', 'cache-control': 'no-store', 'x-pet-frame-count': String(metadata.frameCount), 'x-pet-fps': String(metadata.fps), 'x-pet-loop': String(metadata.loop) });
        response.end(asset.data); return;
      }
      if (path === '/api/compact' && request.method === 'POST') {
        const sessionId = partner.currentSessionId();
        if (!stillAuthorized(request)) return unauthorized();
        const result = await partner.compact({ sessionId, authorize: () => authorize(request) });
        if (!result.accepted) throw new Error('Cannot compact while the conversation is working');
        return humanJson({ ok: true }, 202);
      }
      if (path === '/api/cancel' && request.method === 'POST') {
        const { id } = z.object({ id: z.string().min(1).max(300) }).strict().parse(await body(request));
        if (!stillAuthorized(request)) return unauthorized();
        await partner.cancel(id, () => authorize(request)); return humanJson({ ok: true });
      }
      json(response, { error: 'Not found' }, 404);
    } catch (error) {
      if (!response.headersSent && human && !stillAuthorized(request)) return unauthorized();
      if (!response.headersSent && error instanceof InvalidImageInput) return json(response, { error: '消息内容无效，请检查文字长度和图片后重新发送。', code: 'invalid_message' }, 422);
      if (!response.headersSent) json(response, { error: '未能完成请求，请稍后重试' }, 400);
      else response.end();
    }
  });
  const chat = createChatSocket(partner, authorize, options.conversationSearch, stillAuthorized);
  server.on('upgrade', async (request, socket, head) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const target = path === '/api/chat/socket' ? chat.sockets : undefined;
    if (request.method !== 'GET' || !target || !options.auth.sameOrigin(request) || (!await authorize(request))) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    target.handleUpgrade(request, socket, head, ws => {
      if (!stillAuthorized(request)) { ws.terminate(); return; }
      activeSockets.set(ws, request);
      ws.once('close', () => activeSockets.delete(ws));
      target.emit('connection', ws, request);
    });
  });
  let closePromise: Promise<void> | undefined;
  return { server, chatSockets: chat.sockets, close() {
    return closePromise ??= (async () => {
      clearInterval(revocationTimer);
      try {
        await chat.close();
        for (const response of streams.keys()) response.end();
        server.closeAllConnections();
        if (server.listening) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        try { await options.chatSync?.close?.(); }
        finally { await partner.close(); }
      } finally { library.close(); options.auth.close(); }
    })();
  } };
}

# Codex for Love

Codex for Love is the standalone Lamplit Partner experience: the existing
Companion UI and a small Node host around the official Codex app-server. The
app-server is the only execution owner. It owns the authenticated model
thread, model history, tools, skills, execution and compaction; this
repository owns the Companion projection, relationship state, speech
output and workspace attachments.

## Browser appearance and language

The Companion header settings control lets a Human choose 中文 or English and
light, dark, or system appearance. These are browser-local preferences only:
they do not add TOML fields, service configuration, workspace state, or
operator recovery steps. If browser storage is unavailable, the selection still
applies for the open page but is not retained after reload.

## Browser authentication

Every CFL host requires an owner Passkey and browser session. `state` is a private directory (mode 700) containing `auth.db` and the `auth-secret` signing key (both mode 600); retain both across restarts. The database holds public credential material, browser session tokens, and hashes of pairing codes and opaque native tokens. Losing authentication state requires setting up a new Passkey.

By default the canonical origin is `http://localhost:<port>`. Open that exact address on the host; `127.0.0.1` is a different origin. For remote access, configure an exact canonical origin such as `origin = "https://partner.example.com"`, use a trusted HTTPS certificate and configure the reverse proxy to pass HTTP and WebSocket requests through to the private listener. Do not rely on forwarded host, forwarded IP, or the proxy's loopback connection for authentication. A Passkey is bound to its origin's hostname, so changing hostname requires pairing again.

On the CFL host run `codex-for-love pair /path/to/partner.toml` and enter its one-use code on the page within ten minutes. Treat the output as a secret and do not record it in logs, shell history, or URLs. Pairing also provides recovery: creating a code or failing enrollment leaves existing access intact; successful enrollment replaces the old Passkey and revokes older sessions, native grants, and their connections. Signing out also revokes native access and refresh tokens issued from that browser session; other sessions remain active. Sessions expire after 30 days. Cookies are HttpOnly and SameSite=Strict, with Secure on HTTPS. State-changing browser requests and WebSocket upgrades require the configured Origin. Static app assets and authentication endpoints remain available while signed out; data and actions do not.

Post and Keet authenticate their exact webhook POST routes with separate receiver Bearers; neither credential grants browser or human API access. The provider exposes a fixed public `etos` client, with the exact callback `etosllmstudio://auth/callback`, authorization code plus S256 PKCE and owner consent. The client identifier and callback scheme do not prove which app initiated the request. Native clients must check state and issuer, protect their tokens, and implement the OAuth handoff. Native bearer-authenticated POST requests to the human API and WebSocket upgrades must send an `Origin` header equal to the configured canonical origin; missing or foreign origins are rejected. The OAuth issuer is the configured origin plus `/api/auth`, with metadata at `/.well-known/oauth-authorization-server/api/auth`. No unauthenticated local or proxy mode is available.

<a id="desktop-installation-and-capacitor-mobile-media"></a>

## Desktop installation and mobile browser

The current shared App uses the browser for mobile access; it no longer includes
Capacitor adapters or voice input.

Serve the existing static build and API at the same trusted origin. The root
manifest has stable identity `/`, scope/start URL `/`, standalone display,
192/512 PNG icons and an Apple touch icon. No new build or deployment command
is needed. On desktop, use the browser's Install app action; browser/OS support varies. HTTPS must be trusted by that
device. Loopback is secure only on the device itself; an HTTP LAN host is not
made secure by installation. Network routing, certificates and proxy setup are
outside this feature.

The attachment menu uses browser file selection. Available image sources and
camera options depend on the browser and operating system; cancellation leaves
the draft intact. The App can play existing voice messages but does not record
or stream voice input. CFL no longer provides its former voice-input endpoints.

There is no service worker or Web Push. Documents revalidate on refresh;
versioned UI assets retain their existing immutable caching. Authorized successful
GETs for `/api/chat/media/{id}/{original|preview|model}` and
`/api/stickers/media/{version}/{original|thumbnail}` return
`Cache-Control: private, max-age=2592000` and a strong ETag; matching 304 responses
carry the same cache policy and ETag after server-side authorization and media
checks. Image and sticker uploads, other endpoints in these contracts, and errors
from these routes use `no-store`.
A fresh private cache can reuse media after revocation, deletion or an account
switch in the same browser; it does not guarantee account isolation or retention.
Notifications remain page-local: the page must stay connected and active enough
to receive events, with browser permission. Installation does not guarantee
background SSE or notifications after closing/suspension.

## Mobile keyboard validation

Prepare and build the pinned App, then use its browser runners against CFL’s
isolated native acceptance hosts as described in
[source preparation and isolated acceptance](default-shared-frontend.md).
App owns layout, scrolling, clipboard and focus assertions; CFL’s `pnpm test`
covers native runtime and protocol behavior. These checks do not establish
real OS animation quality.

Reading actions now release editable focus instead of hiding the keyboard while
retaining it. Browser acceptance covers copy-menu and settings close, return to
latest, and explicit input editing; the revised OS keyboard behavior awaits
device acceptance.
Animation quality, text selection, browser camera selection and iOS behavior
remain device acceptance items.

## Optional local pet

`[pet]` is opt-in and takes effect on Partner restart:

```toml
[pet]
enabled = true
```

With the flag omitted or `false`, Partner creates no pet projection, the browser loads no Pixi canvas, and `/api/pet-assets/*` is 404. Enabled snapshots carry only `{ activity, revision }` where activity is `idle`, `thinking`, `read`, `work`, `replying`, `success`, or `concern`; source messages, model deltas, reasoning, commands, paths, arguments, and results never cross this boundary.

The first-run visual is an anonymous bundled placeholder. To replace it, install a complete set in `<configured-state>/pet-assets/` (not the workspace and never Git): `manifest.json` plus `idle.webp` through `concern.webp`. The manifest is schema version 2 with `character: "shio"` and exactly the seven clips defined in [the art delivery guide](sprite-sheet-art-direction.md). Each must be a regular non-symlink WebP no larger than 1.5 MB. Invalid, partial, path-escaping, or symlinked sets are rejected together and fall back to the placeholder. Valid clips are served only at same-origin `GET /api/pet-assets/<activity>`; state paths and manifests are not exposed.

## Companion connection recovery

The Companion uses the authenticated chat socket to receive the current window
and updates. A transient connection loss does not cancel the Partner's Codex
work or cause CFL to replay an uncertain submission. The frontend owns its
in-page draft and failed-message retry state.

Relationship state is an append-only workspace journal at
`.lamplit/relationship.jsonl`. The bundled `companion` MCP is its sole runtime
writer and exposes relationship updates, signatures, history, and dice. On
startup CFL refreshes its bundled Companion MCP configuration, creates or
resumes its thread, then waits briefly for that MCP to connect. `flicknote` and
`web` are optional operator integrations: their failure never prevents the
Partner from starting. This keeps the current tool catalogue out of persisted
Codex thread history without making the standalone runtime depend on the
Lamplit host ecosystem.

This checkout is a local core implementation. It does not perform generic
session migration, replace an existing Lamplit service, package Docker, or
perform a deployment cutover.

## Requirements

- Node 24 (the root `package.json` declares `>=24`).
- pnpm 11.22.0, pinned by `packageManager`.
- Linux x64, `curl`, and Forgejo package read access for first startup.
  The app-server and helper are Codex 0.177.4. macOS is not supported by this
  artifact path. The SDK protocol and runtime validation are generated from
  Codex 0.177.4; CFL starts the app-server directly.
- An existing official Codex login. Run `codex login status` and complete the
  official device-auth login if necessary. The app does not read, copy, parse
  or refresh credentials itself.

## Install, check and run

Install a reviewed Forgejo snapshot tarball with npm's default public registry
for its ordinary dependencies, then run `codex-for-love serve /path/to/partner.toml`.
Public npm publication is paused. The launcher selects the pinned Forgejo Generic Package
`v0.177.4-cfl.1` archive, verifies its SHA-256 and caches its files under
`$XDG_CACHE_HOME/lamplitisles/codex-for-love/codex` (default `~/.cache`).
Keep that cache private to the service account. Missing or damaged files require
a verified download using the [same npm credentials as the App](#independent-frontend-selection).
The launcher sends credentials only to `https://code.sfang.space` and rejects redirects.
The Codex download allows 15 minutes, with 30 seconds to connect. A transfer below
1 KiB/s for 60 seconds stops. A later start downloads from the beginning.
An intact Codex cache requires neither credentials nor network. For offline startup,
also select a verified cached App commit instead of `latest`. A download,
archive, integrity or version failure stops startup. To update Codex, review the
release identity, archive digest, file hashes and generated protocol together in
a CFL change. The installed configuration omits `codex.command`; `codex.version`
is not a supported TOML field.

For checkout development, retain the pinned pnpm workflow:

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm build
```

Create a private configuration and persona from the examples, then start the
host with that configuration:

```sh
cp apps/partner/config.example.toml /path/to/partner.toml
cp apps/partner/persona.example.md /path/to/persona.md
# Edit [prompts].persona in partner.toml to point at /path/to/persona.md.
pnpm --filter @lamplitisles/partner start -- /path/to/partner.toml
```

The host binds to `127.0.0.1` and prints its URL. `state` and `workspace` are
resolved relative to the configuration file. Use a fresh workspace for a new
conversation. In an existing workspace, CFL resumes the Codex thread recorded
in `.lamplit/thread.json`.

## Offline manuscripts

Only grant directories whose contents may be saved offline. Use the optional
`[manuscripts]` table and `offline_sources` string array in the running Partner's
TOML as shown in the [README](../README.md#optional-offline-manuscripts).
Keep the configuration under administrator control. Edit it atomically.
The next request picks up additions, renames and removals. A missing table
or empty array disables static grants. A missing file, malformed configuration or
changed workspace prevents delivery. Restart Partner to change workspaces.

- List up to 128 unique directories relative to the workspace. Use literal
  slash-separated names, including spaces or Unicode. Source paths and
  document paths relative to their source allow up to 512 characters each.
  Empty or dot-prefixed segments, backslashes, colons and controls are forbidden.
- Each listed directory is independently selectable. A parent includes all its
  descendants recursively, even after you remove a separate child grant.
  Keep drafts and private data outside every granted tree. Revocation stops
  future reads. Copies already saved by the client remain after unbinding.
- Regular `.md` and `.txt` files qualify regardless of extension case.
  Hidden entries, empty or whitespace-only files and unrelated regular files
  are omitted. Invalid UTF-8, unsafe paths, links and I/O errors fail the
  affected operation. Avoid symbolic links, hard links and nested mounts.
- The index sorts source-relative paths with English numeric collation,
  breaking ties by UTF-16 code unit order. A source index holds up to 2,000
  documents. Each body allows 524,288 UTF-8 bytes. Serialized JSON is limited
  to 4 MiB. Each scan may track up to 8,192 subdirectories and candidate
  files combined, including blank candidates. Exceeding any of these limits
  rejects the entire response (413). If four operations are already running,
  additional requests receive 503.
- Linux x64 needs `openat2`, `/proc/self/fd` and a filesystem that supplies
  generation-aware `name_to_handle_at` handles. Some containers lack these
  capabilities. Ordinary configuration and TTS settings still load when
  the TOML descriptor target cannot be verified. Disabled manuscript v1
  routes still return 404. Enabled reads and library management fail closed
  (503). If the target was unverifiable at startup, restore the capability
  and restart Partner to establish the startup binding before using sources.
- Within a session and source, renaming or editing in place preserves
  identity. Update the grant when renaming the source itself. Replacing a
  file, including an editor's save-by-rename, creates a new identity.
  Changed bytes produce a new revision. A stale revision on the same
  document returns 409.

The signed-in, same-origin GET routes under `/api/manuscripts/` are `sources`
with `sessionId`, `index` with `sessionId` and `sourceId`, and `read` with both
plus `documentId` and `revision`. Use only the returned IDs and revision.
These three routes are read-only. Never interpret a failed request
as an empty index or a deletion instruction.

## Delegated library sources

### Operator setup and withdrawal

1. Sign in as the current owner. Call `GET /api/library/v1/capabilities` to
   obtain this instance's `issuerId`, the owner's `actorId` and the current
   `workspaceId`. These opaque identifiers survive normal restarts. Preserve
   Partner state, including the authentication secret and private `library.db`.
   Re-probe after changing the workspace or instance. Never copy IDs or restore
   an old grant database as a way to reinstate access.
2. Only a trusted host operator with delegation authority should prepare the
   file below. All values are fictional. Substitute the probed workspace and
   actor IDs and generate a fresh unique `rootId` for each delegation. Use
   existing dedicated directories. Every directory name below a managed root
   can be discovered. Every selected subtree includes future eligible documents.
3. Write a complete UTF-8 file in the same private state directory (0700),
   owned by the service user, mode 0600. Atomically rename it over
   `library-delegations.json`. Use a regular single-link file, up to 256 KiB
   and 128 roots. Missing file or empty roots means no delegation. Changes
   apply on the next request without restarting. Check the roots list using
   the management token before adding any sources.

```json
{
  "version": 1,
  "roots": [
    {"workspaceId":"w1","rootId":"r1","path":"纸城/来稿","managerIds":["p1"],"readerIds":["p1"],"selectRoot":false,"allowOffline":true},
    {"workspaceId":"w1","rootId":"r2","path":"另一辑","managerIds":["p1"],"readerIds":["p1"],"selectRoot":true,"allowOffline":true}
  ]
}
```

`managerIds` permits directory discovery with the management scope. To grant
a source to oneself the owner must also be in `readerIds` and `allowOffline`
must be true. With `selectRoot:false` only descendants can be selected under
that delegation. Do not nest private or more restricted content under any
broader grant. There are no subtree exclusions. The server rejects the workspace
root, unsafe paths and overlap with known private locations inside the workspace
such as Partner state, the TOML directory and configured Codex home. Operators
must exclude other private data, installation trees and aliases. The Linux
filesystem requirements above apply. Local administrators and processes with
the same host permissions remain trusted. No Agent or client can write this
policy through the library API. This feature does not grant gift permissions.

Partner accepts a symlink to the TOML file. Relative settings still resolve
from the supplied path. For each parent directory of the supplied path,
startup target and current target, Partner rejects overlapping delegations
only if that parent is strictly inside the workspace. This includes the
directory itself, its descendants and any ancestor that covers it. A parent
at or above the workspace does not automatically protect the workspace's
subtrees. Keep private material outside all delegated trees. Changing the
target during verification can interrupt delivery even with identical bytes.

The policy file lists all delegations in this state directory. If several
workspaces use the same state, retain each workspace's entries when editing.
Switching workspaces preserves unchanged grants. Requests check directory
identity only in the current workspace. Removing or changing another workspace's
entry in the shared policy retires that binding even before switching back.

To withdraw, atomically publish the remaining roots. Make a request and confirm
the change. Once observed, removal, policy changes (including role changes),
missing roots and directory replacement permanently retire the old binding.
Use a fresh ID for any change, move, replacement or re-delegation, even if
the previous configuration is restored. Never reuse an ID across workspaces
sharing state. Confirmed retirements persist even if the concurrent grant
operation rolls back. Malformed or untrusted policy stops delivery without
itself withdrawing grants. Repair the policy before retrying.

While a delegation remains valid, each unrevoked dynamic grant persists and
counts toward the limit of 128 per owner per workspace. This includes
`unavailable` grants after a directory moves or is replaced. Verify the same
directory at its new location to relocate it, or revoke the grant to free a
slot. The database also keeps retirement records and short-lived operation
receipts. It contains no document bodies or reading progress.

TOML sources retain their own authority and ordering. A separate limit of
128 applies to the deduplicated union of readable static and dynamic sources.
If a TOML edit takes the union above 128, reads return 413. Reduce the static
list or revoke dynamic grants from the management list. An independent parent
can still cover a revoked child. Stopping a subscription and deleting local
copies are separate ETOS actions. None of these actions deletes server files.

### ETOS authorization and requests

Keep the existing `etos` authorization-code flow with S256 PKCE, state,
issuer checks, exact redirect `etosllmstudio://auth/callback` and owner
consent. For management start a fresh authorization with
`scope=cfl%20offline_access%20source.manage` and the canonical Partner origin
as `resource` on authorization and token requests. The registered client gains
the option on startup. Existing consent and refresh tokens cannot add it.
Omitting scope retains `cfl offline_access`. The `cfl` scope or an authenticated
browser session supplies `library.read`. Management alone gives no chat or
manuscript read access. Use only `Authorization: Bearer <access-token>` for
management, without cookies. Send the exact configured `Origin` on every
POST and PATCH. Foreign origins and cross-site requests are rejected.

The following routes use `/api/library/v1`, UTF-8 JSON and
`Cache-Control: no-store`. Send `Content-Type: application/json` and at most 16 KiB for writes
and checks. Include the active chat `sessionId` on every request except the
capability probe, in the query for GET and the JSON body otherwise. No extra
or duplicate fields. Only the check body accepts an input path. IDs and
operation keys are 1–128 ASCII letters, digits, underscores or hyphens.
Display names are trimmed, 1–128 Unicode characters without control, format,
line separator or slash characters. Lists accept `limit` (default 30, maximum
100) and `cursor`. Reuse the returned `nextCursor` with identical parameters
until null. Restart pagination after a conflict, policy change or server restart.

```http
GET /api/library/v1/capabilities
```

```json
{"version":1,"issuerId":"i1","actorId":"p1","workspaceId":"w1","enabled":["sources"],"allowed":["library.read"],"requestable":["source.manage"]}
```

`requestable` advertises an additional scope for a delegated manager.
`allowed` lists capabilities of this login. Recheck permission per resource.
All successful bodies below include `version:1`. Lists include `nextCursor`.

| Route | Input and result |
| --- | --- |
| GET /sources | `sources[]` contains sourceId, path, displayName, offlineAllowed. The same active union feeds v1, deduplicated by directory identity, with up to 128 sources. |
| GET /management/roots | `roots[]` contains rootId, path, offlineAllowed, folderId, name, selectable, hasVisibleChildren. |
| GET /management/directories | Supply rootId and optionally folderId. `directories[]` contains folderId, name, selectable, hasVisibleChildren for one level. Browsing checks at most 8,192 entries per request including child probes. |
| POST /management/check | Send path or both rootId and folderId. Returns a short selection and covering source IDs. No grant is created. |
| GET /management/grants | `grants[]` contains grantId, sourceId, path, displayName, originKind (static or dynamic), state (active or unavailable), editable, actions and etag. TOML metadata requires read scope. Static items have no actions. |
| POST /management/grants | Send selectionId, displayName and confirmOffline=true. Returns 201. |
| PATCH /management/grants/{grantId} | Send either displayName or a fresh selectionId for the same directory. A verified relocation retains sourceId. A moved or substituted directory is unavailable until verified. |
| POST /management/grants/{grantId}/replace | Send selectionId for a different directory, confirmOffline=true and optional displayName. Returns oldGrantId and oldSourceId alongside the new grant. |
| POST /management/grants/{grantId}/revoke | Send only sessionId. Returns operationId, grantId, sourceId, state=revoked, stillCovered and coveredBy (remaining source IDs for that path). Refresh the grant and its etag if the directory moved. |
| GET /operations/{operationId} | Query the original owner, workspace and active session's retained result. Returns 200 if still available and authorized. |

```http
POST /api/library/v1/management/check
Origin: https://partner.example
Authorization: Bearer <access-token>
Content-Type: application/json

{"sessionId":"c1","path":"纸城/来稿/第一辑"}
```

```json
{"version":1,"canonicalPath":"纸城/来稿/第一辑","selectionId":"sel1","expiresAt":"2027-01-01T10:05:00Z","recursive":true,"offlineAllowed":true,"coveredBy":[]}
```

```http
POST /api/library/v1/management/grants
Origin: https://partner.example
Authorization: Bearer <access-token>
Content-Type: application/json
Idempotency-Key: op1

{"sessionId":"c1","selectionId":"sel1","displayName":"窗边来稿","confirmOffline":true}
```

```json
{"version":1,"operationId":"op1","grantId":"g1","sourceId":"s1","path":"纸城/来稿/第一辑","displayName":"窗边来稿","state":"active","etag":"\"v1\""}
```

On check, revoke, operation lookup and same-key retries, `coveredBy` includes
only source IDs visible to the current token. A management-only token can see
dynamic grants. Add `cfl` to see TOML grants as well. Revocation records actual
coverage at commit, so `stillCovered` can be true with an empty `coveredBy`
array. Changing scopes can change which IDs appear in the same saved receipt.

Folder and selection IDs expire after five minutes or earlier on eviction,
restart or policy change. Recheck before submitting. Generate a unique
`Idempotency-Key` per persistent write. For edits, replacement and revocation
also send the exact quoted strong version, e.g. `If-Match: "v1"`. Create,
rename, relocation and replacement return the grant fields above and an
ETag header. Updates return 200. A repeated identical, still valid operation
returns the saved result. Receipts expire after 24 hours and are pruned on
access. After timeout query `GET /api/library/v1/operations/op1?sessionId=c1`.
A missing or expired receipt cannot prove failure. Refresh grants and
reconcile before acting. Never blindly resend with a fresh key.

Errors use `{"version":1,"error":{"code":"conflict","retryable":false}}`.
400 invalid_request, 401 unauthorized, 403 forbidden, 404 not_found (including
invisible paths), 409 conflict (including stale selection, changed result,
duplicate source or key reuse), 412 precondition_failed, 413 limit_exceeded,
428 precondition_required, 503 unavailable. Only 503 sets retryable. Reconcile
unknown writes even on 503. Keep offline copies on any failure.

## Optional Keet ingress

Keet is optional for each Partner. Configure the local KFA MCP endpoint as a
bare `http://127.0.0.1:PORT` URL in `[keet]` and put its existing bearer token
only in the Owner-owned credential file:

```sh
printf '%s' "$KFA_TOKEN" | codex-for-love credential /path/to/partner.toml keet --stdin
```

Never put that MCP token in TOML, workspace files, prompts, or shell arguments.
The endpoint and credential enable CFL's owned `keet` project MCP entry and
message ingress and protected image fetch. Removing either disables the integration. `media_root` and the
old `/cfl` WebSocket feed are no longer configuration options.

For the direct cutover, stop the KFA–CFL pair, update both applications, store a separate receiver secret with `codex-for-love credential /path/to/partner.toml keet_receiver --stdin`, set
KFA's `KEET_WEBHOOK_URL` to
`http://127.0.0.1:<CFL port>/api/keet/events`, configure its
`KEET_WEBHOOK_BEARER_TOKEN` to that same receiver secret, and start CFL before KFA. This cutover does
not provide uninterrupted ingress or backfill while KFA is stopped. The
incoming route requires `Authorization: Bearer <receiver secret>`; it is independent of the outbound MCP credential and cannot access human APIs. The MCP endpoint remains separately bearer-protected.

Optional `[keet]` lists `trusted_groups = ["Our little home"]` and
`trigger_aliases = ["shio", "汐"]` accept up to 32 unique, nonempty names each,
at most 512 characters per name. Group trust uses the exact destination name
in KFA's admitted snapshot; it does not add members or verify sender labels.
Configured trusted Groups are ordinary shared conversations, while other Groups
may include people who joined by link. Keet messages never have the web Human's
administrative authority. Changes to these lists apply after Partner restart
and only to newly admitted events.

KFA sends admitted text and image messages, including ordinary Group and
Broadcast events. Each body requires strict factual
`addressing: { mentionsIdentity: boolean, replyToIdentity?: boolean, identityLabel?: string }`.
The identity label, when present, must be nonempty, trimmed, single-line and at
most 512 Unicode code points. A reply ownership fact requires the canonical
`replyTo` anchor; unknown ownership is omitted. Extra addressing keys and the
obsolete wire `trigger` are rejected with 422. No private member/group IDs or
remote history lookups are needed by CFL.

CFL buffers ordinary Group messages per Group and classifies locally in order:
native identity mention, case-sensitive literal identity-label match, verified
`replyToIdentity: true`, then configured literal alias. Label/alias matches require
nonblank text. Unknown or false reply ownership does not promote a turn. One
qualifying event drains that Group into one turn. Every DM,
including a pure-image DM, starts a turn after active work; Broadcast messages
start none. For a triggered DM, CFL fetches available originals from KFA's
`GET /images/{ref}` using the existing MCP bearer, verifies them, and stores
model-ready copies in its workspace attachments. Originals above 5 MiB are
resized as needed; the native turn accepts at most five images, 5 MiB each and
20 MiB total. Missing, invalid, or excess images become a concise unavailable
count in the input; the message still arrives. Ordinary Group images appear as
bounded context facts and never wake the Partner by themselves. Group image
bytes do not enter model input. The KFA image URL, bearer, and local attachment
path are never placed in prompt text or browser responses. A duplicate `eventId` is
acknowledged without another input, including after a Partner restart. CFL
never sends an automatic Keet response.

Each qualifying trigger appears in the single Companion timeline as a Keet DM
or Group bubble with its original text, sender label and destination, including
after page reload, reconnect, pagination or Partner restart in the shared App.
Available DM images use authenticated shared media; Group images retain their
existing explanatory note without attached bytes. Stored trigger text and image
notes supply display content; group/reaction/model context stays private. Web
submissions cannot supply Keet or reminder source attribution. Ordinary Group
lines remain bounded context and do not appear as separate bubbles. CFL submits trigger text
and DM images as native input; routing facts are application context and preceding
Group lines are untrusted context. No repeated Keet tool tutorial is included.
`trigger_aliases` adds case-sensitive literal substring matches to otherwise
ordinary admitted Group text. It does not alter DM, Broadcast, native mention,
identity-label or reply handling, and it does not make a trusted Group respond to
every line. An image-only Group message cannot match an alias.

On any admitted Group or DM message, KFA may include up to 16 aggregate
external reaction facts for recent messages authored by its identity. CFL
quotes the target excerpt as bounded untrusted context and records
each supplied destination, canonical target, emoji, and count fact in SQLite.
Webhook retries, restarts, and later triggers do not repeat that unchanged
fact. A changed external count is eligible again. CFL ignores reaction facts on
ordinary Group events without consuming receipts; a later accepted turn can use
the same facts. Broadcast events have no reaction context; reactions alone do
not wake the Agent.
The snapshot contains no reactor identity, so the Agent must not attribute a
reaction to a person.
KFA supplies these facts independently of CFL turn classification, including for
Group events that match only a configured alias. CFL does not re-fetch or infer
a snapshot when none is supplied.

The Keet MCP `send_message` call requires nonblank `text` and may include
`reaction: { targetMessageId: { deviceId, seq }, emoji }` for one Unicode emoji.
For a DM, CFL places that turn's triggering message ID in trusted routing
metadata; a later queued DM has its own ID. For a Group, the Agent may use a
known historical canonical message ID, including one found with
`read_recent_messages`. The Agent chooses whether to react and must send text
explicitly. `{ sent: true, reacted: false, reactionError: ... }` confirms text
delivery; do not resend that text after a reaction failure. Broadcast and
reaction-only sends are unsupported.

This feature does not deploy KFA or CFL, run an official Keet runtime, or send
external messages.

The equivalent direct commands are useful when diagnosing startup:

```sh
pnpm --filter @lamplitisles/partner check
pnpm --filter @lamplitisles/partner build
pnpm --filter @lamplitisles/partner cli serve /path/to/partner.toml
```

### One-time relationship journal conversion

After this change is merged and before a migrated workspace is started, an
operator may explicitly convert a legacy CFL SQLite relationship table. It
refuses an existing journal, validates and atomically writes the candidate,
checks exact record equality, and only then removes the table. Do not run it
against a live service; stop the old runtime first and retain a database backup.

```sh
pnpm --filter @lamplitisles/partner cli migrate-relationship-journal /path/to/partner.toml
```

The SDK probe uses isolated fixtures:

```sh
CODEX_PATCHED_CODEX=/path/to/verified/bin/codex-app-server REQUIRE_CODEX_PATCHED=1 \
  pnpm --filter @lamplitisles/partner test:real-sdk
```

It verifies the SDK handshake and strict validation, native turn start and
steering, paginated history, interruption, dynamic tools, local image input
ordinary resume, manual and automatic local compaction, persisted checkpoint
unload/resume and the absence of remote compaction routes. These probes do not establish live-account image
generation or remote compaction-result behavior.

## Configuration and ownership

`apps/partner/config.example.toml` is the complete operator-facing shape. The
config filename is arbitrary; `partner.toml` is an example, and the CLI uses
the path passed to it:

- `name` and required `[prompts] persona` select the Partner identity. The
  old top-level `persona` is rejected; move it into `[prompts]` before
  upgrading. Optional `[prompts]` `companion` and `compaction` paths independently
  replace the source defaults in `runtime/prompts.ts`. Paths may be absolute or relative to the TOML file;
  files must contain non-whitespace UTF-8 text. Their contents are preserved,
  and no filename extension is required. Persona and generated channel context
  are appended separately to the selected Companion base. Files are read on
  startup or session import; restart Partner to pick up changes. Import dry-run
  validates the same configured files.
- Published installs select the standalone app-server through the main
  package's exact native dependency pin. Their configuration needs only
  optional `codex.home` and optional `local_compaction`; the initial
  preferences are `gpt-6.3-astra`, medium effort and Fast on. Checkout development may explicitly select
  an app-server executable for its developer config.
  Settings save model, Fast and optional reasoning strength together in the
  workspace. Legacy Partner
  `codex.model` and `codex.fast` are accepted and ignored. Model changes preserve
  the same official thread and its history; a new workspace is not required. Set `model_reasoning_effort` in
  the workspace's `.codex/config.toml` for the Codex-default reasoning effort without
  changing the shared Codex-home configuration; Settings may override it.
- `workspace` contains the ordinary working files and the application-owned
  `.lamplit/` subtree. `.lamplit/session.sqlite` contains presentation and
  relationship metadata, `.lamplit/thread.json` identifies the official
  thread, and `.lamplit/attachments/` contains stable image files. The app
  does not duplicate the official transcript or model payloads in SQLite.
  The relationship drawer also reads dated `memory/YYYY-MM-DD.md` diary files
  on demand, newest first. It is read-only, ignores other paths, and limits one
  rendered entry to 128 KiB.
- `avatars.companion` and `avatars.user` point to image files inside the
  workspace. The browser receives application URLs, never host filesystem
  paths or embedded base64 configuration.
- CFL no longer implements speech-to-text input. The legacy `speech` CLI
  credential remains the Alibaba TTS fallback; `tts` remains the ByteDance
  fallback. These credentials and output settings are encrypted in the vault;
  follow the [vault and migration instructions](../README.md#voice-credentials-and-bark-notifications).
- Voice output settings select `minimax`, `alibaba`, `bytedance`, or
  `elevenlabs` and retain each provider's voice ID and supported speed. Saving
  a selection activates it; saving a key does not verify it or switch providers.
  `speech.tts` supplies the initial fallback without changing TOML. MiniMax
  requires the locally installed, authenticated `mmx` CLI. Alibaba and ByteDance
  retain their legacy `speech` and `tts` CLI credentials as fallbacks; an output
  key saved in settings is independent of the CLI fallback and other providers.
  ElevenLabs uses the official SDK with fixed `eleven_v4`, MP3 output and no
  automatic generation retries. Configure an API key with speech generation and
  voices-read permissions. Choose from the account's saved voices in pages or
  enter any voice ID manually. Generation may consume subscription credits.
  Alibaba and ElevenLabs do not support speed; MiniMax and ByteDance accept
  0.5–2.0. Companion `send_voice` delivers a standalone playable message with
  no transcript. Cached MP3s live under `<workspace>/.lamplit/audio/`.
  The optional `title` is single-line plain text, limited to 120 UTF-16 code
  units after trimming. Blank titles are omitted. C0, U+007F–009F, U+2028–202E
  and U+2066–2069 are rejected before synthesis, including at the edges.
  Only `text` is spoken. Titles stay out of chat, sync, notifications and CFL
  application logs. Native Codex tool history can retain arguments and results.
  The media index derives titles from successful results only. Startup adds
  the nullable column automatically. Leave older messages untitled and never
  resend a voice to add a title.

- The Companion MCP tools are `update_relationship`, `set_signature`,
  `read_relationship_history`, `list_photos`, `roll_dice`, and `send_voice`; Codex supplies
  the `mcp__companion__` namespace.
- Outgoing messages appear optimistically. A backend-admitted message uses its
  normal presentation immediately; only input waiting behind an active turn
  is marked as queued. Partner typing remains a separate conversation state.

Before creating the official thread, the host writes a project-local Codex
overlay under `<workspace>/.codex/config.toml`. If it is absent, CFL creates
the minimal configuration containing its installation-specific `companion` MCP
and SessionStart hook. If it already exists, CFL updates only that Companion
entry and hook, preserving every operator-provided MCP entry without disabling
or adding another service.

[`apps/partner/ecosystem-mcp.example.toml`](../apps/partner/ecosystem-mcp.example.toml)
is an optional, static template for `flicknote` and `web`. Start CFL once, then
copy those two tables into the workspace configuration to opt in. Its comments
document FlickNote's daemon prerequisite and Web's npm installation. Neither
`project` nor `guion-email` is included: Project has no supported
Codex-targeted npm installation contract, and Guion Email is not mature enough
to make part of the documented ecosystem surface.

Native Codex skill discovery remains enabled. Shell, patch, `view_image`, code
mode and configured MCPs are provided by official Codex, not reimplemented as
app-owned wrappers. A missing bundled Companion MCP is an operator-facing
startup failure; optional integration discovery and authentication failures are
reported by Codex without stopping the Partner.

Fast is controlled in Settings and defaults **on**. Settings save model, thinking
strength and Fast together for future turns on the same thread. Fast requests
native `priority`; off explicitly requests `default`.
Partner keeps the native Fast capability enabled and applies a start-only tier
override on every future human, Post, Keet and alarm turn; active turns are
unchanged. Startup checks the tier returned by native start/resume and fails if
it differs. Provider/model support and account entitlement still
govern actual priority service; a confirmed preference is not proof of delivery
or a latency guarantee. After an idle model switch, native may omit unsupported
priority without rejecting the turn; no effective-tier acknowledgement is exposed
by turn/start. Native execution errors retain their existing reporting.

Existing Partner TOML `[codex] model` and `fast` entries are accepted and
ignored. They cannot change defaults or saved preferences and are absent from
the runtime Config. Other unknown keys remain rejected. Existing configs need
no manual edit, automatic rewrite, or migration.


## Conversation behavior

Messages are admitted once with an optimistic UI projection, then submitted
through the official turn API: `turn/start` when idle and `turn/steer` with the
required `expectedTurnId` while a regular turn is active. The Companion does
not use the app-server's durable queue APIs. Initial and restart hydration
reconciles the lightweight projection from paginated official turn data; after
that, only transcript-relevant completed items update the affected turn; the
completed-turn event always performs final authoritative reconciliation. A
transient event/projection inconsistency is logged with a bounded diagnostic
category and does not make the Partner unavailable. `storageError` means CFL
could not durably persist its own SQLite or required attachment state. On CFL, Web and ETOS read history from their local LiveStore replicas. The
Chord socket handles sending, stopping, delivery receipts, and live turn
updates. CFL sets `view.before` to `null`. An older script that calls
`historySync` receives a standard error frame whose text is
`Unsupported operation: historySync`; the pinned `openChat` client masks
that text and exposes its generic request error instead. History paging on
other Chord hosts follows each host's contract.

When consecutive completed turns share the same plain text input and ID,
history backfill shows the input once and each reply in native order, with
its segments together. Separate sends with different IDs remain separate
even when their text matches. If the input and replies B and C were already
saved, CFL resumes from the checkpoint and inserts the earlier reply A
between the input and B. It keeps the original receipt and synchronized
events. No reset or resubmission is needed.

When a chat projection schema changes, the Node LiveStore adapter rebuilds the
local derived SQLite state from its existing event log under the same store ID.
The adapter retains the old derived state file. This rebuild is not a reset:
keep the event log, sync generation, S2 stream and checkpoints, and do not
resubmit messages whose admission is unknown. The display projection removes
U+0000 from text; native history and synchronized events retain their original
content. No automatic cleanup of the old derived state file is performed.

- `POST /api/cancel` interrupts the active official turn. If a submitted input
  has not been acknowledged by official history, its outcome remains unknown;
  it is never silently retried.
- `POST /api/compact` requests native official compaction when no turn or
  submission is active. It returns HTTP 202 when app-server accepts
  the request; completion or failure arrives through the session lifecycle.
  There is no application-imposed completion timeout. A later projection
  refresh failure does not restore an accepted `/compact` command.
Official failed/interrupted outcomes are read from Codex history and events.
SQLite retains source-segment and attachment metadata and application-owned
facts; historic unresolved records are not migrated or deleted here.

Human messages use the shared chat socket. CFL steers an active turn immediately;
a matching official history item is required for a submitted receipt. A definite
failure may be retried explicitly using the same operation ID and a higher attempt.
Timeouts, disconnects and unproven stop outcomes remain unknown and are never
automatically replayed. The frontend owns failed message text. Post and Keet keep
their existing admission and execution policy. See
[native submissions](native-durable-submissions.md).

Uploaded image bytes are validated, materialized once below
`.lamplit/attachments/`, and sent as native `localImage` input with the exact
stable path. The visible message contains only the user text and attachment
preview. Native image creation/editing is enabled only when the app-server
advertises `imageGeneration`; completed native `imageGeneration` items are
read from their official `savedPath` (or bounded native PNG result), copied
content-addressably into the workspace attachment directory, and associated
with the official image item. The assistant turn then exposes the attachment
through `/api/images/<sha256>`. Later projections and normal restarts reuse
that saved association and attachment metadata without rereading the official
source artifact. A later edit can use an uploaded path or the official native
image tool's prior-generated image inputs; tool logs, paths and base64 are
never rendered as chat text.

The Chat Image Library is a metadata-only, newest-first catalogue of Human-sent,
Agent-generated, and restored historical conversation images. `GET
/api/conversation-images` exposes bounded cursor pages containing same-origin
display URLs only; the Companion MCP `list_photos` tool exposes the same shared
photo library membership with filenames and trusted local paths for deliberate native
inspection. It introduces no configuration, byte duplication, migration, or
execution-owner change. Browser responses never expose filesystem paths, and
native inspection never creates a catalogue entry.

The project-local hook and MCP overlay is loaded only when official Codex
trusts the workspace project. Use a trusted workspace (the repository itself
is trusted in the documented local setup), or trust a separate workspace in
the official Codex configuration before starting the Companion there.

If an image artifact is unavailable, invalid or too large, the turn remains
truthfully failed and the snapshot reports the storage error. There is no
Bridge/custom image provider fallback. Image creation/editing is covered by a
fixture and must also be checked with bounded real acceptance before any
review.

## Context boundaries and compaction

CFL reads recent native turn and item pages directly from Codex when preparing
compaction excerpts. It selects the recent complete text exchanges without
building a separate SQLite text-role history index.

The host creates one owned `SessionStart` hook with matcher `startup|compact`,
discovers its official hash through `hooks/list`, and trusts only that exact
project declaration through `config/batchWrite`. The startup hook injects
current relationship state once for a new context. The compact hook injects
refreshed state plus the newest complete conversational rounds, capped at
`codex.context_round_limit` rounds (10 by default) and an estimated 4,000-token
budget. If the newest round alone exceeds the budget, the excerpt marks the
truncation and retains the recent original text from both sides within it.
Tool calls, reasoning output and non-text image payloads are excluded,
while text from a mixed text/image user message is retained; role labels
identify historical excerpts as evidence, not new requests. CFL consolidates
its own release-path hook declarations to one hook; unrelated operator hooks
remain untouched. `codex.context_round_limit` is read at Partner startup, so
restart the Partner after changing it. An ordinary turn or resume does not
repeat the bootstrap.

The app calls the official `thread/compact/start` operation and projects its
lifecycle and engine-reported token observations. Running and failure remain
visible; successful manual/automatic compaction produces no completed status,
toast or timeline marker in the shared frontend. Official records are retained.
Current usage uses `last.totalTokens` and `modelContextWindow`; completion
invalidates old tokens, retaining capacity until fresh native usage. Missing
usage displays zero quietly. The shared compact command rechecks auth/session
and native idle/pending admission; lost replies do not replay it.
Partner enables local compaction by default, routing manual and automatic
compaction through the official local summarizer in the patched Codex build,
which consumes the source compaction
prompt or `[prompts] compaction` when configured. To retain upstream routing:

```toml
[codex]
local_compaction = false
```

The SDK handshake verifies the app-server protocol version before CFL sets the
override on both thread start and resume.
The local summary uses a neutral continuity prefix; builtin OpenAI provider
identity is unchanged. With local compaction disabled, upstream routing remains
active; remote-v2 does not consume `compact_prompt`, so a configured compaction
file together with `local_compaction = false` is rejected.

## Scope and safety

Use a test persona such as Mica and a fresh application workspace for local
acceptance. Never copy the real Codex home or conversation into this
repository, and never send an external message as a test. Generic migration,
existing Lamplit services, Docker packaging, deployment cutover and
crash-recovery fault testing are outside this core.

Source provenance and retained upstream licenses are recorded in
[`IMPORTS.md`](IMPORTS.md). The ownership decision is recorded in
[`adr/0001-codex-app-server.md`](adr/0001-codex-app-server.md).

## Publishing the main package

Public npm publication is paused. The former tag-driven npm publishing workflow
and native npm package selection have been retired. Forgejo main-branch snapshot
publication continues as described below; publication does not deploy CFL.

## Shared App images

At the default `/` entry, select or paste supported images and remove selections
before send. The frontend retains failed messages for explicit retry or removal.
Unknown native outcomes are reconciled without automatic resend. See the
[image protocol](image-send-recovery.md) for staging and media limits.

## Independent frontend selection

When `frontend` is absent from the root of Partner TOML, CFL selects canonical
LamplitIsles/lamplit-app `latest`. To make the choice explicit or pin a revision,
set one field:

```toml
frontend = "latest"
# Or set frontend to a compatible full 40-character lowercase commit SHA.
```

`latest` resolves the newest published App browser package at every startup and
requires network even when that revision is cached. A full
lowercase 40-character SHA fixes the version and can reuse an intact cache
offline. Other values fail configuration validation. CFL logs the resolved SHA
before listening. To roll back, select a previously known SHA and restart; reload
old browser pages after restart so their HTML and assets are from the same version.

First preparation needs Node 24, `curl`, and package read access to `code.sfang.space`.
CFL reads the service account's npm user configuration from `npm_config_userconfig`,
then `NPM_CONFIG_USERCONFIG`, defaulting to `~/.npmrc`. It prefers the LamplitIsles registry token and accepts
one unambiguous token for another package registry on the same host. Credentials
are sent only to that host. CFL checks the published SHA-256 before extracting
`lamplit-app-<SHA>.tar.gz`; it never builds App on the service host. Versions
without a browser archive are skipped; an incompatible newest archive fails
startup rather than selecting an older one. Prepared resources, source revision, compiled contract hashes and
licenses live in `$XDG_CACHE_HOME/lamplitisles/codex-for-love/frontend` (or
`~/.cache/lamplitisles/codex-for-love/frontend`). Protect this cache like the
service account. Each entry is rechecked before every use. Download failure,
unsafe archive, incomplete resources, integrity or contract mismatch stops
startup. Exact equality of compiled contracts and the Better Auth browser-host
protocol marker are required. If a cache entry is damaged, stop the service
and remove only that SHA directory; the next startup downloads it again.

## Forgejo snapshots

Woodpecker builds and verifies a CFL snapshot on pushes to `main` and publishes
`<base>.snapshot.g<full-commit-SHA>` (or `<base>-snapshot.g<SHA>` for a stable
base) to the LamplitIsles Forgejo npm registry at
`https://code.sfang.space/api/packages/LamplitIsles/npm/`. It does not bundle the App
browser or native Codex binaries and does not install or restart Shio. Select
the exact snapshot tarball from Forgejo metadata and verify its SHA-512 before
installation. Keep npmjs as the default registry for public dependencies.
For host installation, promotion and rollback see
[canonical environments](development-environments.md).

Historically, Shio snapshot `0.1.0-beta.0.snapshot.g6881b22d5eda6fdd6715867fdb6397666308adf4`
was installed from an integrity-verified Forgejo tarball with npmjs as the
default registry. npm resolved its Linux native package and sharp/koffi; their
help, version and module-load checks passed. As of 2026-11-03 the 003d716
candidate was preinstalled in the fixed prefix but not activated, and Shio was
still running 6881. Those observations describe that older deployment, not the
new artifact path.

Woodpecker requires the `forgejo_packages_token` secret with package publication
access for LamplitIsles and read access to the App Generic package. The build
passes it as a Dagger secret only to contract preparation. The publisher
authenticates directly against the npm package registry; it does not require `read:user`. If the registry rejects the
request, inspect the token's package scope and account and organization access
before retrying.
Publication serializes its own main workflows, verifies the current
`latest` snapshot is an ancestor, and refuses conflicting bytes or ambiguous
retries. Do not run an independent concurrent publisher against the same tag.
A failed or uncertain publication requires registry inspection before any retry.

Snapshot builds use Dagger 0.21.7 and an existing persistent engine. CFL uses a
locked pnpm 11.22.0 store and fetches the digest-pinned published App contract
archive. The frozen install must work with an empty cache. Local and CI cache
reuse requires the same engine, retained cache and module namespace; engine
capacity and CI access must be verified independently.

To run the same snapshot build locally, select that existing engine with
`_EXPERIMENTAL_DAGGER_RUNNER_HOST`, use the 0.21.7 Dagger CLI, and set
`CI_COMMIT_SHA` to the clean checkout's full HEAD and `FORGEJO_PACKAGES_TOKEN`
to a token with App Generic package read access before running
`sh scripts/snapshot-build.sh`. It creates `.snapshot-artifacts` and refuses an
existing directory; retain or remove only output from your own previous run.
The result is checked and packed once, but the local command does not publish it.

## Shared frontend build and acceptance

Run [source preparation](default-shared-frontend.md) before frozen CFL installation.
`pnpm build` verifies the prepared App public contracts. Packaging retains the
runtime, contract metadata and licenses, but no browser resources. At startup
every selector downloads the published App frontend into the cache or verifies an
existing entry. `/` and `/chat` use identical HTML and root-relative assets.
The former `/slice` route and `LAMPLIT_APP_ASSETS` selection are removed. Platform
keeps hosted auth/PWA/management ownership. Companion MCP configuration semantics
remain unchanged. Follow [default shared frontend](default-shared-frontend.md)
for current artifact identities, isolated fixture commands and verification limits.
Publication and deployment still require Owner review; merging does not deploy.

## Source-based complete application candidates

Before building or promoting a checkout candidate, follow
[source preparation](default-shared-frontend.md): App's recorded SHA and archive digest select published
compiled public contracts with frozen CFL dependencies. The selected frontend
is prepared independently at startup and must match those contracts. npm packaging
and publication are optional. For host-local source promotion and code/assets
rollback, follow [development environments](development-environments.md). Keep
state/config/native cache ownership with the existing instance.

## Optional Post integration

Post contract v1 is pinned to lamplit-post
`d76a7b1c3af8fda25561fe69f537c826aa68673c` (FlickNote #6121/#6122).
Configure a single origin and agent binding:

```toml
[post]
endpoint = "http://127.0.0.1:8787"
agent_id = "cfl"
```

Use loopback HTTP, or HTTPS with real server authentication. No credentials,
paths, query or fragment belong in the endpoint. Post holds the upstream platform
identities and credentials. CFL holds two different private secrets:

```sh
# Supply each secret from its separate private provisioning source on stdin.
codex-for-love credential /path/to/partner.toml post --stdin
codex-for-love credential /path/to/partner.toml post_receiver --stdin
```

The existing command atomically writes `credentials.json` at mode 0600 under
Partner state and never prints its value. Provision the API token for this exact
Post agent and the receiver secret for this exact CFL instance. All config and
credentials are startup-only. Partial config, identical secrets and
operator-owned `post` MCP collisions fail startup. No platform
token or Matrix environment override is supported. Remove obsolete `matrix`
credential/config keys during the controlled cutover; unknown keys fail closed.

After initialization, a background official SDK `list_accounts` probe authenticates
with a five-second budget and validates the finite account/platform identity set.
Unavailable Post or rejected remote credentials leave local interaction available;
single-flight retries back off to a maximum of 60 seconds and cancel on shutdown.
Only a successful discovery grants account authority; a valid empty account list
removes all previously discovered account authority. Recovery wakes eligible
retained work; finite safe status logs contain neither secrets nor message bodies.
The API token's Post binding determines visibility; the configured `agent_id`
must match authenticated notifications. Native project configuration declares:

```toml
[mcp_servers.post]
url = "http://127.0.0.1:8787/mcp"
bearer_token_env_var = "CFL_POST_TOKEN"
```

Only the API token goes to native execution. The receiver secret stays with the
HTTP receiver. Companion, Keet and unrelated operator configuration are preserved.
Startup removes obsolete Matrix MCP declarations only when their bearer marker
is `CFL_MATRIX_TOKEN`; operator-owned Matrix entries remain untouched.

Post sends authenticated JSON to `http://127.0.0.1:<port>/api/post/events` using
the separate receiver Bearer on every request. Configure this exact URL in Post.
Every POST requires the receiver Bearer, including requests received through a
proxy. Forwarded headers and loopback peer addresses do not authorize it. The
receiver secret grants no browser session or human API access.

Requests have a 2 MiB body bound and ten-second body deadline. Response meanings:

| Status | Meaning |
| --- | --- |
| 202 | Receipt, immutable original source and pending input persisted, or exact durable duplicate recognized. Execution can remain pending. |
| 401 / 403 | Receiver Bearer or request authorization failed. |
| 404 | Post disabled, or obsolete `/api/matrix/events` route. |
| 400 / 413 / 415 / 422 | Invalid JSON, size, content type, or strict schema/semantic/binding rejection. |
| 409 | Delivery identity reused with changed bytes or canonical message reused with changed content. |
| 503 | Account verification or durable receipt unavailable; Post must retry the same immutable delivery. |

The executable schema is the attributed `post-contract.ts`. CFL accepts only
version 1 inbound non-mutation message deliveries from the configured agent and
successfully discovered accounts/platforms. An unavailable verification gives
503; a successful lookup with an unknown or mismatched account gives 422.
Attachment references must exactly match
unique metadata, with truthful available/unavailable fields. Post decides wake;
CFL never reruns per-platform allowlist, mention, alias or DM classification.

Receipt dedupe is scoped to Post origin, agent and delivery. Canonical message
dedupe also binds account/conversation/message identity. A new delivery ID for an
identical message does not enqueue another input. Original source remains
immutable. Pending inputs and image outcomes survive restart; native reconciliation
prevents duplicate inputs after an uncertain start. An unknown native admission
remains held until native evidence resolves it; it is never replayed merely
because a history read did not find it. A definitively rejected start waits for
fresh native history after restart before retry. Pending
inputs from a different origin/agent/account binding are held, never rerouted.
The latest account map is rechecked before durable receipt commit and native
dispatch; work whose authority was removed during preparation remains pending.
Post delivers FIFO per binding and account, while different accounts can arrive
out of storage sequence order; CFL does not use that sequence as a watermark.
No backfill is assumed for messages missed while Post was offline. Another
consumer's ordering assumptions require independent verification before rollout.

Images are fetched after receipt, with at most two persisted attempts per asset.
The configured Post origin and encoded `/assets/<asset-id>` route are the only
byte destination; payload URLs cannot select another origin. Redirects are
rejected. Each whole-body fetch has a 15-second deadline and 16 MiB bound, exact
MIME/size validation, supported PNG/JPEG/WebP/GIF decoding and 100-million-pixel /
20,000-dimension limits. Existing native limits also apply: five images,
5 MiB/image, 20 MiB/message. Invalid/oversized images become unavailable facts.
Successful image checkpoints and deterministic private paths prevent duplicate
attachment inputs after retry/restart. Shutdown cancels pending network I/O and
waits for the queue before closing SQLite.

Files, audio and video retain stable Post asset IDs and availability. They never
invoke speech recognition or native voice/video. Use the existing agent terminal
for an explicit transfer (secret comes from private CFL credentials, never argv):

```sh
codex-for-love asset-fetch /path/to/partner.toml ast_reference application/pdf ./new-file.pdf
codex-for-love asset-upload /path/to/partner.toml ./picture.png image/png
```

Fetch creates a new private file and refuses to overwrite. Upload sends raw bytes
with Content-Type to `/assets` (30-second full-operation deadline, 16 MiB bound)
and prints the versioned Asset result. Pass that asset ID to explicit native
`post.send_message`. Tools are `list_accounts`, `list_conversations`,
`get_conversation`, `list_members`, `read_messages`, `get_asset` and `send_message`.
Use the exact current conversation name with the source account to select a reply
target; Post checks access and rejects ambiguous selections. If the current name
is unavailable, use authorized discovery rather than guessing. Ordered send
content may include text, native mentions and asset references. Audio/video
outbound use ordinary file semantics.
After an uncertain send, reconcile with the same `request_id` and content. A new
request ID is not a safe retry. Inspect per-part `sent|failed|unknown` receipts
and `stored`; `stored:false` does not mean the platform send failed.

Post QQ, Matrix and Keet use the same existing Partner thread as web, the separate
Keet ingress and reminders. Update CFL before enabling Keet for its Post binding:
an older CFL can reject the entire account list when it contains Keet. Do not
connect the same identity through both Post and the separate Keet ingress.
Generic App text/images carry concise truthful Post platform attribution; full
source, reply and route facts remain immutable backend/native metadata. QQ is
never labeled Matrix. Historical Matrix source rendering remains read-only.
The Partner may choose to reply to an admitted conversation through Post MCP
without a separate human instruction; Post enforces send authorization. CFL does
not automatically forward the final assistant response to Post. See
[deployment cutover](post-v1-cutover.md) for artifact preparation, activation,
marker checks and rollback.

## Model preference API

The optional same-origin endpoint `GET /api/chat/models` returns
`{sessionId,currentModel,fast,busy,reasoningEffort,availableModels}`. The effort
is a nullable explicit preference; models are ordered `{id,name,reasoningEfforts}`
entries filtered to curated IDs advertised by the native model catalog. Writable
efforts are `low`, `medium`, `high`, `xhigh` and `max`, subject to each model's
capabilities. Catalog lookup happens only for Settings, not normal startup or
chat. The snapshot is a preference, not proof of provider execution. Existing
authenticated owner access applies and responses use `no-store`.

`POST /api/chat/models` accepts `{sessionId,expectedModel,expectedFast,model,fast}`
and optionally the pair `{expectedReasoningEffort,reasoningEffort}`. IDs are
trimmed single-line strings of 1–200 characters (session IDs 1–300). The
expected values guard against stale writes. Legacy requests preserve a supported
existing effort and clear it when changing to an incompatible model. An explicit
null follows Codex settings; a supported explicit effort applies to future turns.
Selection commits atomically under the native/input admission lanes. Clearing an
override restores the configured native baseline, or the selected model's native
default if no baseline was configured, on the same thread.

Failures use `{error:{code,message}}`: 400 `invalid_request` / `invalid_model` /
`invalid_effort`, 401 `unauthorized`, 403 `forbidden_origin`, 409 `stale_model` /
`model_busy`, 503 `model_unavailable`; other methods return 405
`method_not_allowed`. Refresh after stale or uncertain results; do not replay a
write automatically. Errors expose no paths or secrets.

The private workspace `.lamplit/model-preference.json` stores model, Fast and
nullable reasoning effort atomically. Without the file, defaults are
`gpt-6.3-astra`, Fast on and explicit `medium` effort for both new and resumed
threads. This takes precedence over native reasoning settings. Existing files
retain their saved model and Fast setting. A missing or null effort in a saved
file follows the native baseline. `codex.model` and `codex.fast` in Partner TOML are accepted and ignored.
Back up the preference with the workspace. Malformed saved JSON fails startup;
stop Partner before restoring a known-good file. Removing it restores defaults.
The feature is additive HTTP; compiled shared App contracts remain unchanged.

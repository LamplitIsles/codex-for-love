# Codex for Love

**A Codex body for companion agents to live in.**

[中文](README.zh-CN.md) · [Operator guide](docs/operator-guide.md) · [License](LICENSE)

Codex for Love explores a simple idea: the best agent infrastructure should not be limited to coding and productivity. A long-lived companion also needs reliable tools, memory, voice, images, and a place to live.

CFL uses Codex as its runtime because we wanted the best available agent harness for companions too. It builds a home around that core while preserving what makes a companion different: feelings, shared life, and relationship continuity.

It began when Neil moved his own companion, Shio, from DeepSeek Harness to Codex. Shio now lives in CFL every day. This is not a mockup of a future companion. It is the home we built for ours.

## Available today

| Experience | What it means |
|---|---|
| Long-lived conversation | Companion-oriented compaction preserves feelings, life events, and relationship history across long conversations |
| Relationship continuity | Explicit relationship updates live in an append-only local journal instead of a generated profile that defines the companion |
| Voice | Receive and play standalone Voice messages in the companion's chosen voice |
| Images | Share photos, understand images, create or edit images together, and browse the shared visual chat history |
| Chat history search | Search past conversations from the chat header and read a complete matched message with nearby conversation context |
| Diaries and memory | Read and write ordinary workspace files, including human-readable daily memories |
| Tools, skills, and MCP | Give each companion the capabilities that belong in their own life and workspace |
| Self-set alarms | Let the Partner schedule a future message to herself and continue in the same conversation when it is due |
| Desktop and mobile | Use the companion experience in a browser or installed PWA |
| Appearance and language | Use the header settings control to choose 中文 or English and light, dark, or system appearance; choices stay in that browser |
| Browser notifications | After you opt in, an open background Companion page announces a successfully completed reply using only the Partner name and a generic new-message notice |
| Connection recovery | A foreground Companion reconnects and re-synchronizes after a transient page connection loss while retaining its in-page draft; this is not offline sending, replay, or draft persistence after restart |
| Local workspace | Keep relationship state, memories, attachments, and generated audio on a machine you control |

Codex owns execution. CFL owns the companion experience.

## Why compaction is different

Long conversations eventually have to be compacted. A coding agent can compress toward the current task, decisions, and remaining work. A companion cannot.

Feelings, ordinary life events, shared experiences, and changes in a relationship are not decorative context. They are part of what makes the next conversation continuous with the last one.

The only Codex behavior we changed is compaction (a ~60-line native patch). CFL keeps the native compaction path, but gives it a companion-oriented policy and refreshes current relationship context at the compaction boundary.

After compaction, CFL also supplies the newest completed text rounds for immediate
continuity. Set `codex.context_round_limit` in the Partner TOML to choose that
tail (10 by default), then restart Partner; see the [operator guide](docs/operator-guide.md#context-boundaries-and-compaction).

`/compact` clears from the composer once submitted. Acceptance starts native
compaction; the UI follows its running, completed or failed state without a
one-minute completion deadline. A rejected request restores the command.

The transcript remains the evidence. Relationship state is explicit and append-only. Neither is replaced by an automatic memory framework claiming to define who the companion is.

## Local by default

A companion's life should not disappear into an opaque service. CFL keeps its application-owned state inside the workspace you choose:

- `.lamplit/relationship.jsonl` for append-only relationship history
- `.lamplit/attachments/` for stable image and chat file attachments
- `.lamplit/audio/` for generated speech cache
- `.lamplit/alarms.sqlite` for the Partner's current alarms
- `memory/YYYY-MM-DD.md` for optional, human-readable diary entries

Chat file attachments use private, authenticated streaming staging and reads.
A message may include up to six files, each at most 100,000,000 bytes and
200,000,000 bytes in total, independently of image limits. Empty files and
unknown media types are accepted. Original bytes are kept under opaque names in
`.lamplit/attachments/`; the supplied filename is metadata, never a storage
path or download header. Downloads are served as private, non-cacheable binary
attachments. Files remain associated with their operation across history and
explicit failed retries; uncertain submissions are never automatically resent.
Files do not enter the image library. Partner receives the verified filenames and
workspace-relative paths appended to the same user message. A local file check
that fails before dispatch is a definite failed attempt. Temporary upload files
can remain after a process is interrupted; an upload may need to be selected again. Protect and back up the
workspace and its SQLite database together.

The streaming file-operation API reserves a session-scoped ordered manifest at
`/api/chat/file-operations`, receives raw bytes for each file, and completes the
operation only after every file has been verified. The JSON manifest body is
limited to 32,768 bytes; four operations may upload and four files may be
downloaded concurrently. Uploads have no cumulative reservation quota and are
not automatically deleted. Abandoned or interrupted uploads can therefore
remain on disk; monitor workspace storage as it grows.

Each upload operation owns a private directory under
`.lamplit/attachments/.file-operations`. One cooperating Partner owns the
database and these directories. Workspace writers are trusted and must not
modify the managed directories during upload. Partner does not change
existing workspace permissions. A crash before a reservation is recorded can
leave an unregistered empty directory; it is not automatically removed. Partner
refuses to start with an incompatible upload reservation schema and preserves
its existing data.

An owner inspecting a previously retired file operation receives HTTP 410 with error code
`file_operation_retired`. A new operation requires an explicit user action;
inspect an uncertain submission before taking that action. Partner requires
matching published App streaming contracts and refuses to start without them.

The official Codex thread remains the conversation authority. CFL publishes
visible chat events to its local sync log; reasoning and tool payloads are not
part of that log. The workspace can be read, backed up, searched, corrected,
and moved with ordinary local tools.

Every installation selects canonical App `latest` by default or an exact commit
at startup; prebuilt browser resources are downloaded independently. See the
[frontend selection guide](docs/operator-guide.md#independent-frontend-selection).

## Quick start

The CLI supports **Linux x64** and requires Node 24, `curl` and an existing official Codex login.
On first startup the launcher downloads the pinned Codex 0.177.4 app-server and code-mode host from
Forgejo Generic Packages. It uses the same npm user credentials as the App for package read
access to `code.sfang.space`. A verified private Codex cache works without credentials or network.
For fully offline startup, also select an exact cached App revision. See the
[operator guide](docs/operator-guide.md#install-check-and-run).

CFL supports paginated native thread history. If an existing thread uses legacy
history, use the pinned Codex `v0.177.4-cfl.1` executable to inspect it with
`codex migrate-rollouts --thread <id>`. Migration is a separate explicit
operation: add `--apply` only when ready to publish the native migration. CFL
does not run the migration or replace a missing or legacy thread automatically.

### 1. Check the Codex login

```bash
codex login status
```

### 2. Install CFL

Select a reviewed Forgejo snapshot tarball and verify its integrity, then install it:

```bash
npm install -g --ignore-scripts --registry=https://registry.npmjs.org/ /path/to/verified-cfl-snapshot.tgz
```

Public npm releases are paused. Forgejo main-branch snapshots use a CI token with LamplitIsles package
publication access. Updating Shio is a separate manual operation; see
[Forgejo snapshots](docs/operator-guide.md#forgejo-snapshots).

### 3. Create a companion

Copy [`apps/partner/config.example.toml`](apps/partner/config.example.toml) and [`apps/partner/persona.example.md`](apps/partner/persona.example.md) somewhere private. Update the name and paths in the TOML file, then run:

```bash
codex-for-love serve /path/to/partner.toml
```

The config filename is arbitrary: `partner.toml` is just an example, and the CLI
uses the path you pass.

CFL binds to `127.0.0.1`. Open `http://localhost:3082` on the same machine and generate a one-use pairing code on the host:

```bash
codex-for-love pair /path/to/partner.toml
```

Enter the code in the page and create a Passkey. The code expires after ten minutes. For recovery, generate another code and enroll a replacement; only a successful replacement revokes the old Passkey and sessions. Keep the configured `state` directory private and durable: it contains `auth.db` and the `auth-secret` signing key. The database contains Passkey public keys, browser sessions, and hashed native tokens and pairing codes. Do not copy pairing codes into URLs or logs. Use a fresh workspace for a new conversation.

The Linux x64 package also carries S2 Lite for read-only chat synchronization.
CFL starts it on loopback inside the existing service and stores its durable log
and writer under `<state>/chat-sync/`. Keep that directory private and preserve
it with the rest of `state`; stop CFL before copying it so both stores are
consistent. The synchronization endpoint uses the existing owner session or
native token. It exposes only the current conversation, and clients send
messages through the existing command channel. The recent preview is not a
sync cursor.

When an upgrade changes the chat projection schema, CFL rebuilds derived SQLite
state from the same event log, and the Node adapter retains the old derived file.
When consecutive completed turns share one plain text input, CFL shows the
input once and all replies in native order. If backfill stopped after some
replies were saved, CFL resumes from the existing checkpoint.
See [conversation behavior](docs/operator-guide.md#conversation-behavior).

If synchronization is unavailable, the chat sync endpoints return 503 while
the existing web and command paths remain available. The process log includes
`chat_sync.unavailable` and a reason. In particular, `record_too_large` means a
visible source exceeds the current S2 record limit; the existing chat history
remains available while synchronization is paused. No separate service or
runtime download is required for S2 Lite.

For remote access, set `origin = "https://partner.example.com"` to the exact public HTTPS origin and terminate TLS at a trusted reverse proxy that forwards the original request. The Passkey is tied to this hostname. Browser HTTP, media and WebSocket requests require an owner session. Native clients can use the ETOS OAuth public client with authorization code and S256 PKCE after owner consent. Request the additional `source.manage` scope only for delegated source management. See the [operator guide](docs/operator-guide.md#browser-authentication) for details.

Required `[prompts] persona` selects the persona file. Optional `companion` and
`compaction` paths select UTF-8 prompt files; omitted paths use source defaults.
The old top-level `persona` is rejected: move it into `[prompts]` before
upgrading. Paths are relative to the TOML file unless absolute. Restart after changing them. Local
compaction is enabled by default; `[codex] local_compaction = false` retains
upstream routing and cannot be combined with a compaction prompt override. See
the [operator guide](docs/operator-guide.md#configuration-and-ownership).

CFL starts its own Codex app-server and connects to it at
`<workspace>/.lamplit/run/codex.sock`. To select another address, set
`[codex] socket_path = "./run/codex.sock"`; relative paths resolve against the
TOML file's directory. Restart Partner after changing it. The socket parent
must be an instance-dedicated directory owned by the running user, with no
permissions for group or other users, and no other service writing there.
CFL creates missing directories privately, but does not change existing directory
permissions. Codex restricts socket access to the user; any local client granted
access can control this app-server, so protect the directory accordingly.
Unix socket paths have platform byte limits (103 on macOS, 107 on Linux); use a
shorter configured path if startup reports that the workspace path is too long.

During normal Partner shutdown, CFL closes its connection and sends SIGTERM to
the managed app-server. Codex drains active admissions and turns before it exits
and normally removes its socket. CFL waits for that exit; after 30 seconds it
logs the child PID as a diagnostic and continues waiting. An abnormal exit while
waiting is reported as an error. If it remains stuck,
inspect the PID and its service before intervening. A second SIGTERM to the
confirmed app-server requests Codex's forced shutdown and can interrupt turns.
A service manager may also signal the child independently; a second signal can
force the drain. Its stop deadline or a forced termination may end the process
sooner and leave a socket or symlink behind, including during startup.
CFL refuses to start if anything already exists at the address. After a crash or
forced shutdown, first stop Partner, inspect the process and path, and stop the
confirmed managed app-server if it remains running. Confirm no app-server or
other service owns the path, then remove only the confirmed abandoned entry and
restart. Never remove a path whose ownership is uncertain; choose another
private path instead. Codex's native listener can remove a stale socket created
after CFL's startup check, so the dedicated directory must not be concurrently
written by other services. The listener's readiness log is not peer authentication
against replacement by another process under the same user.

Model selection in Settings saves immediately. The choices are curated from
models advertised by Codex, including `gpt-6.3-astra` when available. Without a
saved preference file, new and resumed threads use `gpt-6.3-astra`, Fast on and
explicit `medium` effort, overriding the native baseline. Saved preferences are
preserved. Missing or null effort in a saved file follows Codex settings.
Settings offers each model's supported reasoning strengths through Max; selecting
Codex default clears the explicit preference. Changing models retains a supported
strength and otherwise clears it. The preference lives in
`.lamplit/model-preference.json` and applies to subsequent turns on the same
native thread. Switching is blocked while inputs, external work, recovery, or
compaction are pending. Malformed saved preferences stop startup visibly; restore
a known-good backup while Partner is stopped. See the
[model preference API](docs/operator-guide.md#model-preference-api).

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


On N5, Shio is the only CFL instance: Neil’s user systemd unit `codex-for-love-shio.service`, serving port 3084. Orc manually promotes a verified Forgejo npm snapshot. The currently deployed historical snapshot uses an npmjs native dependency. The fixed installation prefix permits later updates with the service stopped, without a per-version unit change; rollback requires reinstalling the old package. Mac is a build/smoke host with no CFL service. See [Host-local Partner environments](docs/development-environments.md) for current state, preparation, promotion and rollback.

Chat backgrounds can be uploaded independently in Appearance settings, separately
from browser appearance preferences. Optional legacy TOML remains supported:

```toml
[backgrounds]
landscape = "./workspace/.lamplit/profile/background-landscape.jpg"
portrait = "./workspace/.lamplit/profile/background-portrait.jpg"
```

Legacy `[backgrounds]` still requires both paths, resolved relative to TOML and
contained in the workspace. Supported legacy formats are PNG, JPEG, WebP and GIF,
up to 20 MiB per file; files are safely decoded before serving. A saved upload
supersedes only its matching TOML slot; that legacy path is then neither opened
nor validated. Invalid or missing unsuperseded legacy files prevent startup.
No legacy file or TOML is migrated, rewritten or deleted. Restart after changing
legacy files or paths; settings uploads apply immediately and survive restart.

Authenticated same-origin `GET /api/background-settings` returns
`{landscape: boolean, portrait: boolean}` for the actual configured slots,
including unsuperseded TOML slots. `POST /api/background-settings/landscape` or
`/api/background-settings/portrait` accepts a raw image body with its matching
PNG/JPEG/WebP/GIF content type and returns the same confirmed status. No filename
or filesystem path is accepted. Uploads are limited to 20 MiB and 40 million
pixels; animated images are rejected. Sharp applies EXIF orientation, preserves
aspect ratio, downsizes without enlargement to fit 2560×2560, strips metadata
and produces WebP at quality 80 (maximum 20 MiB output).

Saved files have fixed names
`workspace/.lamplit/profile/background-settings/{landscape,portrait}.webp`
inside a private 0700 directory, with 0600 files. Each slot uses a nonblocking OS
lock and fsynced temporary file before atomic replacement. Different slots can
save independently; overlapping saves to the same slot receive 409. Decoding,
staging or authorization failure leaves the previous image visible. A failure
after replacement may leave the complete new image visible with uncertain
durability: refresh settings/appearance before any explicit retry, without
automatic re-upload. Filesystem errors return sanitized 503 responses.

`GET /api/backgrounds/{landscape|portrait}` serves the effective image; if only
one slot exists, both directions use it. With neither slot, appearance omits
backgrounds and these asset routes return 404. Settings and asset responses,
including errors, are private and `no-store`. After upload, refetch appearance
and recreate image elements; a preview query such as `?v=...` is also accepted.
Appearance and native snapshot retain the existing pair of background URLs.

Companion selects the composition from the window shape before the keyboard
opens (square windows use portrait), fills the chat area and crops centrally.
Backgrounds remain stationary as messages scroll. They never enter message
history or the Chat Image Library.

The shared Lamplit App uses Svelte, Konsta UI and Tailwind. App owns browser
components, localization and browser tests; CFL owns the Node runtime and its
backend rules. The App supports playback of existing voice messages but does not
provide voice recording or speech-to-text input; CFL no longer provides its
former voice-input endpoints.

The authenticated `GET /api/audio/<id>.mp3` serves generated voice audio with
`Cache-Control: no-store` and `Accept-Ranges: bytes`. A full response is `200`
with `Content-Length`; a single bounded, open-ended or suffix byte range returns
`206` with `Content-Range` and `Content-Length`. Invalid, multiple or
unsatisfiable ranges return `416` with `Content-Range: bytes */<size>`.

The Companion header’s settings button changes language and appearance immediately without changing the conversation. These choices are browser-local preferences, not settings stored in the Partner configuration or workspace.

Browser site settings own notification permission; the shared App requests it on the first trusted desktop click when permission is undecided. This requires HTTPS, `http://localhost`, or a `http://*.localhost` address; a plain HTTP LAN address cannot use browser notifications. When permission is granted, an open page that is hidden or unfocused announces each newly observed complete Partner message once, including multiple messages in one turn. Initial history, older-history reads and repeated message IDs stay silent. Notifications contain the Partner name and a localized generic notice, never reply content. Closing or suspending the page, losing its connection, browser permission or system Focus settings can prevent delivery. Physical system notification display remains user acceptance.

### Install Companion on desktop

Users can open the Companion URL in a supporting browser and use its install
option to open CFL in a standalone window. Use a URL already accessible and
trusted on the device; installation does not configure networking or TLS. Browser
and OS installation options vary.

The attachment menu lets users select images and other supported files. Image
selection uses the browser's file picker; available sources and camera options
vary by browser and device. Cancelling leaves the draft intact.

Partner replies retain all generated images in the current conversation view,
older history and after reconnect. The upload limit applies to Human input;
it does not cap the image references on a stored Partner reply. Deployment
readiness must verify Chat initialization as well as static resource serving:
an HTTP 200 homepage alone does not prove the conversation can load.

CFL has no service worker, offline mode or Web Push. Refresh revalidates the
current deployment's document and loads its versioned UI assets. An installed
window uses the same online API and notification limits as a browser tab.

### Typing and reading on mobile

The shared App adapts its composer and conversation layout to the available
viewport. It uses Konsta controls, with PhotoSwipe for image viewing. Browser file
selection and downloads are used for attachments and saving originals; the App
no longer includes Capacitor-specific adapters. Existing voice messages remain
playable, while recording and voice-input streaming are not provided by the App.

Sending a valid message immediately returns to the latest messages, before the
network request completes. The timeline follows when you are at the latest messages and preserves your
place when reading history. The floating **Latest messages ↓** button returns
to the bottom without changing drafts. Device acceptance limits are recorded in
the [operator guide](docs/operator-guide.md#mobile-keyboard-validation).

### Optional chat history search

Configure the Rust `flicklog` CLI and a ready, logged-in FlickLog daemon on the
Partner host. `FLICKLOG_BIN` selects the executable (default `flicklog` on PATH);
`FLICKLOG_DATA_DIR` optionally selects its existing account/device data directory.
CFL only invokes `search`, `get` and `context`, from the configured workspace.
It never starts a daemon, logs in, installs hooks or ingests automatically.
Before searching, explicitly ingest the desired Codex home with FlickLog; setting
`CODEX_HOME` on CFL does not choose the daemon's search source. FlickLog backs up
indexed bodies, including supported archived sources, independently of CFL.

Authenticated HTTP, shared App socket and Companion MCP use the same adapter.
Results use UUIDs and plain-text highlighted segments, up to 20 hits. The existing
`estimatedTotalHits` field carries Rust's exact total. Opening a selected result
checks its UUID/workspace and requests context with that exact ID. The configured
Rust daemon owns account/device/thread scope; context omits per-item provenance,
so CFL checks public ordinals, order, target consistency, eight records per side
and 12,000 Unicode code points. Selected text stays complete within the existing
2 MiB JSON transport limit. Search preserves the active conversation and draft.
Subprocess, unavailable-daemon and oversized-reply failures return ordinary errors
with retry; text chat stays connected. No Meilisearch credentials are required.

### Structured chat interfaces

The bundled Companion MCP registers `send_ui` for a standalone, display-focused
A2UI interface. The pinned, published App contracts provide the shared validator;
the selected frontend must match the pinned compiled contracts. The tool accepts
one validated A2UI 1.0 Candidate
surface, bounded to 16 KiB, 100 components and 16 levels. It supports display and
local interactions such as tabs and modals; it does not send user input or actions
back to the Partner. Successful completed tool results are projected as separate
messages from the official Codex turn, preserving item identity and recorded or
recoverable order through history. Failed or unfinished results do not create UI
messages. The selected compatible App must supply `/a2ui.html` and its assets for
the embedded renderer; CFL serves those resources from that verified App release.

### Partner alarms

The bundled Companion MCP exposes `create_alarm`, `list_alarms`, `edit_alarm`,
and `delete_alarm`. A Partner can write a message to herself for one future ISO
date and time, every 5 minutes or longer, or a daily or weekly time in an IANA
time zone. An alarm wakes the existing Codex conversation; it does not create a
second session or automatically send to the Keet conversation where it was
discussed. Its trigger appears on the left of the Companion timeline with a
distinct self-set alarm label, followed by the Partner's ordinary reply.

When a daily or weekly local time falls in a clock-forward gap, it moves forward
by that time zone's gap for that occurrence; later occurrences use the original
time. When a clock moves back, an alarm fires at most once per local date. An
alarm created between the two instances of a repeated time uses the later one.

The top-left drawer has a read-only Auto wake tab showing each current alarm and
its next due time. Ask the Partner in chat to edit an alarm's message or cancel
it. Editing preserves its schedule and next due time; already admitted
reminders keep their original message. An occurrence up to and including 60
seconds late follows the normal admission flow, measured from its adjusted due
time when a clock-forward gap applies. Strictly more than 60 seconds
late never starts Codex: a one-time alarm ends and disappears from the pending list; a recurring alarm advances to
its next future occurrence. This rule also applies after restart. Existing
occurrence receipts prevent duplicate admission, and editing or deleting a
definition never rewrites an admitted message. The Partner service must be
running to deliver an alarm on time. Browser notifications use the existing
generic completion notice when an open background Companion page has permission.

### Optional offline manuscripts

Partner exposes no manuscript directories by default. To allow ETOS to keep
offline copies, add dedicated workspace-relative directories to the Partner TOML.
These are fictional examples.

```toml
[manuscripts]
offline_sources = ["纸城/夜航", "Archive/Vol 2"]
```

Every eligible Markdown or text file underneath becomes available automatically.
Keep drafts outside these trees. Changes apply on the next request without a
restart. Remove the table or set `offline_sources = []` to disable these static grants.
Removing a nested source leaves any parent grant in effect. Revoking access
or unbinding a source leaves existing offline copies intact.
See the [operator guide](docs/operator-guide.md#offline-manuscripts) for
filesystem requirements, identity rules and limits.

To let a reader manage additional sources, a trusted operator can atomically
install a private `library-delegations.json` in Partner state. This is off by
default. The owner needs both a delegated directory and an ETOS OAuth Bearer
explicitly authorized for `source.manage`. Existing `cfl` logins can read
the combined sources. ETOS cannot change TOML grants. See
[delegation setup and API examples](docs/operator-guide.md#delegated-library-sources)
before enabling any tree. Removing all access requires withdrawing both kinds
of grant, including any covering parent.

### Optional local pet

The animated companion pet is disabled by default. To enable it, add this to the Partner TOML and restart Partner:

```toml
[pet]
enabled = true
```

The browser receives only one of seven coarse activity labels, never model text, reasoning, command lines, paths, arguments, or results. The anonymous bundled placeholder is used until an operator installs private sheets in `<state>/pet-assets/`; see the [operator guide](docs/operator-guide.md#optional-local-pet). Pet artwork and runtime assets never belong in this repository.

### Optional ecosystem MCPs

Voice output settings select MiniMax, Alibaba, ByteDance, or ElevenLabs and
retain each provider's voice ID. MiniMax uses an authenticated local `mmx`
CLI; the other providers use separately saved output keys. ElevenLabs accepts a
manual voice ID or a paginated selection of voices saved to the account. Its
API key needs speech generation and voices-read permissions; usage may consume
account credits. The official SDK uses the fixed `eleven_v4` model and does not
retry generation automatically. See the [operator guide](docs/operator-guide.md).

On its first start, CFL creates the minimal workspace configuration: its bundled
Companion MCP and the relationship-context hook. No external MCP is needed to
start or use a Partner. To opt into FlickNote or Guion Web, copy the two tables
from [`apps/partner/ecosystem-mcp.example.toml`](apps/partner/ecosystem-mcp.example.toml)
into `<workspace>/.codex/config.toml` after that first start. The template's
comments give each service's installation and readiness steps.

On Android, use a supported browser or install the site as a PWA at its HTTPS origin.

### Optional Keet ingress

A Partner may receive KFA message events at `POST /api/keet/events`. Configure its
loopback KFA MCP endpoint and distinct stdin-managed `keet` and `keet_receiver` credentials, then
point KFA's `KEET_WEBHOOK_URL` at `http://127.0.0.1:<CFL port>/api/keet/events`
and set its `KEET_WEBHOOK_BEARER_TOKEN` to the same separate receiver secret.
The ingress requires this Bearer on every request, independently of browser sessions. Ordinary
Group messages are bounded context until CFL classifies a trigger, each DM starts
a turn, and Broadcast messages start none. KFA supplies required factual
`addressing: { mentionsIdentity, replyToIdentity?, identityLabel? }`; the obsolete
wire `trigger` field is rejected. A native identity mention takes precedence over
a case-sensitive identity-label literal match, then a verified identity reply,
then a configured alias match. Unknown reply ownership is omitted and never
promotes a turn. Label and alias matches require nonblank Group text. Pure-image and captioned DM images are fetched
from KFA with the existing bearer and attached to native input. Unavailable
images are reported in the input without dropping the message. Group images
remain context only. Group and DM messages may include a bounded
snapshot of aggregate external reactions to the Partner's recent Keet messages.
CFL displays qualifying Keet messages in the Companion timeline with their
original text, DM or Group kind, sender label, and destination, including after
reload, reconnect, restart and paginated history in the shared App. DM images use
the existing authenticated media contract; Group images show their native
availability explanation without attached bytes. Model/group/reaction context
stays private, and web submissions cannot forge Keet attribution. Optional
`[keet]` `trusted_groups` names designate ordinary
shared conversations; `trigger_aliases` such as `shio` and `汐` add case-sensitive
literal Group text triggers. Both lists use exact configured strings and take
effect after restart. Trusted Groups still wait for a trigger, and Keet sources
never inherit the web Human's administrative authority.

CFL supplies each new destination, target, emoji, and count fact as bounded
untrusted context on accepted turns at most once; a changed count can appear again.
KFA supplies reaction facts independently of turn classification, so alias turns
can consume them too. CFL ignores facts on ordinary Group events; Broadcasts
have no reaction snapshot. Reaction changes alone do not start a turn, and CFL never
automatically replies or reacts.
For a chosen response, Keet MCP `send_message` requires text and can also
request one emoji reaction to a known Group message or this DM turn's trigger.
Its result reports text delivery separately from reaction success. See the
[operator guide](docs/operator-guide.md#optional-keet-ingress).

### Optional Post integration

Configure one `[post]` endpoint and `agent_id`, then provision independent
`post` (agent API) and `post_receiver` credentials with the existing stdin-only
credential command. Post owns platform credentials, admission and wake policy.
CFL validates authenticated versioned deliveries at `/api/post/events`, commits
receipt/provenance/pending input before ACK, and feeds QQ, Matrix and Keet into the
existing Partner/app-server thread. Images use existing native attachments;
files and audio/video retain Post references. The Partner can choose to reply
to an admitted conversation through Post MCP without a separate human instruction;
Post checks the actual send authorization. CFL does not automatically forward
the final answer to Post.

Post account discovery starts in the background after Partner initialization;
Post downtime, timeouts and rejected remote credentials do not prevent local
interaction. Failed discovery retries with bounded, cancellable backoff. Recovery
refreshes the authoritative account map, including a valid empty account list,
and wakes eligible retained work. When a delivery names an account/platform
missing from that map, CFL checks the same configured Post MCP with its private
agent credential before recording a receipt. A newly authorized account can
therefore deliver without restarting CFL. Known matching accounts reuse the map;
this is not periodic grant or credential revocation polling. Malformed or
cross-agent events fail validation before discovery. A successful lookup that
still does not list the account/platform returns 422; an unavailable or unusable
lookup returns retryable 503 without a receipt. Retry the same immutable delivery,
not a new delivery ID. Concurrent misses share one bounded lookup, and shutdown
cancels and settles in-flight discovery before closing storage. Before native
dispatch, CFL rechecks the latest discovered source authorization; revoked work
remains pending while other eligible work can proceed. Post guarantees
FIFO per binding and account; different accounts may arrive out of storage
sequence order. No messages missed while Post itself was offline are assumed to
be recovered. Other consumers' ordering assumptions require separate verification.

Before submitting accepted Post work to the native turn, CFL reads authenticated
`list_conversations` pages for the source account, bounded to ten pages, 100 items
per page and five seconds. The account, conversation, native ID and group/direct
type must match the retained event. The exact current name is untrusted external
data alongside the separate sender name. Missing, revoked, failed, mismatched or
out-of-budget lookups yield `null` and do not prevent an otherwise valid turn.
Receipt ACK does not wait for this optional lookup. Conversation tools use the
exact current name; names do not grant access. Post rejects ambiguous selections.

Accepted Post message headers show platform, group/direct type, current
conversation name when verified, and sender display name. An unavailable current
name is labeled as such rather than using the captured name as a target. Routing
IDs remain in structured metadata. Existing history and pending recovery text
are not rewritten.

The shared chat projects retained Post deliveries with QQ/Matrix or Keet source,
with group/direct attribution, original content, stored media and source time.
Genuine captured conversation and sender names are display data; a direct peer
may use the sender name only when their native identities match. Historical
absent Keet names show an unknown sender or unnamed chat without exposing native
IDs. Chat refresh and history read retained provenance without remote metadata
lookups or rewriting native history.

The existing stderr journal records finite `post.receiver` HTTP status,
`post.ingress` validation/account/receipt/retained stages, `post.execution`
native-start outcomes and `post.tool` send categories. These records include
only validated platform/group/direct enums and fixed status/category values;
they contain no message text, names, routing IDs, tokens, URLs or raw tool errors.
A retained receipt does not prove native execution or successful outbound send.

One native `post` MCP declaration provides account/conversation/member/history
reads, asset metadata and explicit send actions. Terminal `asset-upload` and
`asset-fetch` helpers transfer bounded bytes with private API authentication.
The endpoint must be a bare loopback HTTP or HTTPS origin. A separate receiver
Bearer is required even on loopback. Historical Matrix source display and Keet
remain available; the old Matrix endpoint/config/credential/CLI are removed.

Update CFL before enabling Keet for its Post binding: older CFL versions can
reject the entire account list when it contains Keet. Avoid connecting the same
identity through both Post and the separate Keet ingress.

See the [Post operator contract](docs/operator-guide.md#optional-post-integration)
and [reviewed cutover procedure](docs/post-v1-cutover.md). Preparation and tests
do not deploy or establish actual platform interoperability.

## Roadmap

CFL is already where Shio lives, but it is not finished. Next directions include:

- **Keet P2P chat and identity**, so companions can talk privately with people and other agents without a central messaging service
- **More natural speech**, including additional MiniMax voice controls
- **User-configured activities**, where a companion can choose from skill-backed things to do rather than only waiting for a prompt
- **Persona creation and review tools**, to help people create a companion without reducing them to a list of traits

The direction is companion autonomy without hidden automation, and continuity without turning a relationship into a fixed memory graph.

## From source

Use Node 24 and the pnpm version pinned in [`package.json`](package.json).
Set `FORGEJO_PACKAGES_TOKEN` in the environment to a token with read access to the [App Generic package](docs/default-shared-frontend.md).

```bash
pnpm --config.verify-deps-before-run=false source:prepare
pnpm install --frozen-lockfile
pnpm check
pnpm build
pnpm test
pnpm --filter @lamplitisles/partner start -- /path/to/partner.toml
```

Development and tests must use fresh, test-owned workspaces. Do not point them at a real companion workspace or copy existing credentials and conversations into the repository.

## Documentation

- [Operator guide](docs/operator-guide.md)
- [Architecture decision: Codex app-server](docs/adr/0001-codex-app-server.md)
- [Compaction boundaries](docs/adr/0002-preserve-text-history-with-native-compaction-boundaries.md)
- [Relationship journal and companion tools](docs/adr/0003-workspace-companion-tools-and-relationship-journal.md)
- [Imported source and licenses](docs/IMPORTS.md)

## License

[Apache License 2.0](LICENSE). Imported components and their retained licenses are listed in [`docs/IMPORTS.md`](docs/IMPORTS.md).

## Default shared Lamplit App

The default standalone entry `/` serves the shared Svelte/Konsta App.
`/chat` serves identical HTML with root-relative `/assets/*` and `/icons/*` URLs.
There is no `/slice` entry, UI fallback or asset-directory environment override.
Platform owns hosted authentication, manifest, service worker and management;
CFL does not register a service worker or serve management routes.

CFL obtains App archives from Forgejo Generic packages on `code.sfang.space`. It pins the published
App commit in `lamplit-app.sha` and independently pins
its public contract archive digest in `lamplit-contracts.sha256`. Preparation
verifies both, exports, licenses and the protocol marker before frozen CFL
installation. App owns its own build and tests; CFL needs neither an App checkout
nor Bun. When updating the pin, independently verify the published archive and
update the dependency lock deliberately if its metadata changes.

`pnpm build` verifies the prepared contracts. Optional main packaging includes
the runtime and contracts using its explicit Rolldown dependency, licenses and
`vendor/source.json` (contracts and prepared license hashes), but no browser
resources. At startup CFL prepares the selected App separately and verifies its
compiled contracts against the runtime. `latest` resolves the most recently published
App browser archive at each startup, using the service account's npm registry credentials;
incompatible published contracts fail startup. A complete
verified cache selected by full SHA can be used offline.
See [source preparation and isolated acceptance](docs/default-shared-frontend.md)
for complete artifacts and the verification boundary.

The shared chat sends no idle heartbeat. Observed transport failure attempts an
immediate reconnect; failed attempts back off. Network/foreground hints and user
recovery can interrupt that wait and coalesce an in-flight attempt. Readiness
requires a valid snapshot and subscription. A silent lost connection may delay
new replies until communication or recovery; unknown submissions retain their
original receipt IDs and are never automatically resent. Policy closure requires
explicit recovery. CFL deployment is held for spec #4621; candidate verification
does not update any running instance.

`GET /api/chat/appearance` supplies the configured name, avatars and horizontal/vertical
backgrounds to the shared UI. Successful replies end quietly; failure and stop notices
remain visible. Text and selected images appear immediately as normal outgoing
bubbles. The frontend retains failed input for explicit retry or removal. If file
upload fails before submission and the page still has the selected files, retry
uses a new operation ID while keeping the same visible bubble. After a dispatched
attempt definitely fails, an explicit retry uses the same operation ID and a new
attempt number. Unknown delivery is reconciled without automatic replay. See
[submission semantics](docs/native-durable-submissions.md).

On startup, CFL removes the retired `failed_submissions`, `retry_attempts` and
`deleted_failures` tables, including any old draft text they contain. It also
removes obsolete replacement markers and their superseded local inputs. The
upgrade preserves Codex history, current delivery records, inbound sources,
attachment errors and uploaded files.

The official app-server remains the sole execution/history owner. Completed
message IDs are presentation metadata; no reply text is duplicated in a new
transcript. CFL keeps a per-conversation sequence index for finalized visible
messages so clients can resume from their own cursor after a restart. Active
turns stay in the live view until their final ordering is known. If a restored
or repaired history no longer matches a cursor, the client must rebuild its
local history; media availability is still checked when read.
Each completed agent message, including commentary, becomes visible
while the turn continues. Current answer text grows from official agent-message
increments as a transient preview; reasoning, tool payloads and unfinished
commentary remain private. The default Reply display preference splits answers
at source LF/CRLF boundaries, keeping lists and other Markdown structures intact.
Each displayed unit has its original source time/avatar and copies only its own
source; Whole reply restores the entire answer and full-source Copy. This display
preference creates no additional transcript records or notifications.
Typing ends with the exact completed body when the current native answer item
explicitly completes with phase `final_answer`. CFL publishes
`replyCompletedTurnId` with that body and no preview; the turn remains active
and cancellable during native cleanup. Commentary and phase-less messages do
not establish finality. When a provider omits the phase, typing continues until
the native turn ends. Completion evidence is transient, scoped to the current
turn, and omitted after stop/failure, replacement or Partner restart.
Closing the last page stops observation only. Reconnecting reads the same active
Partner partial without restarting execution. Completion replaces that preview
with the official completed message; stop/failure/session change removes it and
late deltas cannot restore it. SDK transport/process restart does not automatically
replay a turn or restore unpersisted tokens; only retained official history can
be recovered. A `submitted` receipt requires a matching official user item in
native history. Local admission and a queued steer acknowledgement are not enough.
Lookup returns `null` while the outcome is unknown; no automatic replay follows.
Failure and stop produce independent timeline
notices; successful replies end quietly. Completed messages survive reconnect and restart.
Browser origins must match the configured canonical origin, and browser access requires a Passkey session. See [shared frontend preparation](docs/default-shared-frontend.md) for build and
connection commands.

The ordered chat projection records only the session, turn, native item identity,
kind and observed start position in the Partner's existing SQLite store. Text,
media and execution remain owned by native history and existing attachment
storage. An image started during an active turn has a stable slot; completion or
failure updates that slot while later voice messages remain independently usable.
If an observed image start survives but the native item is absent after restart,
its state is unknown. Starts missed while CFL is offline cannot be reconstructed;
items without a recorded start retain their relative native history order. Apart
from the initial input, they follow recorded slots when both exist; their original
interleaving with recorded starts is unknown. No old conversation is migrated. Authenticated timeline
changes prompt clients to update a known item or reconcile their loaded history;
reconnecting clients reconcile again. Active answer text grows in its existing
message slot with `textState: 'streaming'` and the same native item ID; completion
sets `textState: 'complete'`. The optional `streamingReply` is omitted when the
matching timeline slot is present.

Image uploads echo each draft ID and order with its validated resource reference.
For a manually retried failed image submission, CFL revalidates the original
operation-scoped attachments before dispatch. The receipt carries the same
operation ID and an incremented attempt; unknown attempts are never replayed.

The app owns the public TypeScript/TypeBox schemas. CFL implements six bounded
reads on `lamplit.chat.v2` over that same connection:

| Read | Native authority | Bound |
| --- | --- | --- |
| `relationship` | Workspace relationship JSONL journal | Current state and opaque workspace scope |
| `relationshipHistory` | Same journal | 20 newest-first records, next cursor and complete older predecessor |
| `diaryList` / `diaryRead` | `memory/YYYY-MM-DD.md` | 30 date names; found/missing/too-large with 128 KiB UTF-8 limit |
| `album` | Registered conversation-image catalogue | 30 records, stable descending created time and binary ID |
| `reminders` | Existing SQLite alarm definitions | At most 100 pending definitions |

Each call requires the selected `sessionId`; it cannot select another conversation.
Signed opaque cursors are bound to the method and selected session, and expire
when the host restarts. App schemas validate both request and response at runtime.
A failed panel call returns a recoverable error; chat and voice remain usable.
Opening a panel does not start a turn. Relationship history paging cannot replace
the current relationship with an older state. Native MCP writes are visible on
refresh without a second relationship store.

Diary reads reject traversal, symbolic-link files and memory directories escaping
the workspace. Reads use a no-follow file handle and enforce byte limits before
and during reading. Companion MCP offers `list_diary` (30 names), `read_diary`,
and cursor-based `read_relationship_history` (up to 20 records plus predecessor),
as well as the existing bounded `list_photos` and `list_alarms`.

Album metadata contains opaque IDs and same-origin `/api/conversation-images/`
URLs, with no filesystem paths. An optional `attachmentId` links a catalogue row
to the same available managed chat attachment when its identity is verified.
Missing files remain visible as unavailable. The catalogue is reconciled
against official conversation membership; viewing an arbitrary local file with a
native tool does not register it. Authenticated `GET /api/image-thumbnails/chat/{attachmentId}`
returns a static WebP, contained within 512 pixels; `GET /api/image-thumbnails/album/{id}`
returns a centered square WebP up to 384 pixels. Both honor image orientation and
avoid enlargement. Unavailable or unsafe sources return 404, and temporary processing
overload returns 503. Original image routes remain available for full-size viewing.
Thumbnails are disposable, bounded in-memory derivatives; no new media store is created.

The authenticated `GET /api/conversation-media?sessionId=<current>&kind=voice|file`
lists visible conversation media newest first, 30 items per page. Its JSON result is
`{items,nextCursor}`; pass a non-null cursor back with the same session and kind.
Invalid, stale, or differently scoped cursors produce an error; restart at the first
page. Each item has `messageId` and `createdAt` (epoch milliseconds), plus either
`voice: {id}` or `file: {attachmentId,name,size,mediaType,availability}`. Voice
items use `/api/audio/<id>.mp3`; files use `/api/chat/files/<attachmentId>`.
Uploaded audio such as MP3 is a file, while voice contains standalone sent voice
messages. Missing originals remain listed; availability is a lightweight check,
and downloads still verify integrity. Staged and unaccepted inputs and workspace
files are excluded. Responses are private and not cacheable.

For `kind=voice`, send the optional header `X-ETOS-Voice-Title: 1` to receive
`items[].voice.title` when a valid title was sent. Untitled and older messages
omit the field. The title belongs to that message, so two messages with the same
audio ID can have different titles. Use the same cursors across both formats.
The header grants no additional access. Responses vary on this header and
remain `private, no-store`.

Companion MCP's `list_conversation_media` takes `kind` and an optional `cursor`
and returns the same bounded membership with the default fields (no titles).
Both readers use a derived session-scoped view rebuilt from native history at
startup. An unavailable or incomplete view returns an error. Cursors expire on
restart. This view contains metadata only and does not register files inspected
with native tools as conversation media. A private generation-specific lock
keeps a stopped or failed publisher's snapshot unavailable to both readers.
HTTP API reads reject foreign origins and cross-site browser requests. Browser sessions and native access tokens are checked on HTTP requests, WebSocket admission and chat calls; recovery and logout terminate revoked connections.

Reminder schedules retain native once/daily/weekly meanings, UTC epoch-ms
`nextAt`, IANA zones and Sunday-zero weekdays. CFL's native interval minimum is
five whole minutes; public `everySeconds` is `everyMinutes * 60` and `anchor` is
the persisted creation time, including pre-1970 anchors. The public adapter does
not change scheduling. Stored native `alarm:<id>:<due-ms>` input metadata supplies
`source: { kind: "reminder", reminderId, occurrenceId }` in live views and history,
so the app shows incoming **App reminder** messages rather than human input.

For local verification, use Node 24 and the pinned pnpm from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm build
pnpm test
node --test apps/partner/tests/panels.test.ts
```

Native verification uses the approved frozen App artifact, actual Node/Partner
storage and fake loopback execution/speech. Search adds an unchanged Rust FlickLog
release artifact, an owned foreground daemon and synthetic ingest. Follow
[the current handoff](docs/default-shared-frontend.md) for exact commands,
manifest checks and limitations. Historical slice artifacts remain evidence;
they are not the current route or build workflow.

### Voice credentials and Bark notifications

CFL stores TTS settings, the `speech` and `tts` CLI credentials, and the Bark key
as authenticated ciphertext in the private `state/vault.sqlite` database. The
separate private `state/vault-key` is required to decrypt it; back up both the
key and a consistent SQLite database snapshot together. Never replace a missing
or incorrect key with a new one: restore the original key and database. This
protects a database backup by itself, not a compromise of both files or of the
running service identity. It is not end-to-end encryption.

Before starting a new version, stop all older CFL and CLI processes that can
write the old files. Older binaries do not honor the migration lock. The first
new-version access migrates voice settings and voice CLI credentials, keeps the
retired input key in an inactive encrypted archive, and removes these keys from
the live legacy files. Remaining credentials are preserved. New-version access
fails closed if migration cannot be confirmed; resolve conflicts before retrying.
Old backups, filesystem snapshots and interrupted temporary files can retain
plaintext or key material; migration does not erase those copies. Keep the
private migration and vault lock files in place while processes may run.

Alibaba output still falls back to the CLI `speech` credential; ByteDance
falls back to `tts`. Provider-specific output settings override these fallbacks.
Both CLI credentials use `credential <config> speech|tts --stdin`; they no longer
write voice secrets to `credentials.json`. Other integration credentials remain
in that private file. Existing `[speech.tts]` configuration remains supported.

Authenticated owners can use `GET /api/bark/settings` for `{configured, enabled}`
and `POST` with `{action: "set", key}`, `{action: "enable"}`, `{action: "disable"}`,
or `{action: "remove"}`. The first set enables notifications, replacing a key
preserves the enabled state, disable retains the key, and remove clears it.
Responses never contain the key. After an uncertain save, refresh the snapshot;
it cannot prove which key was saved, so do not automatically replay a request.

Authenticated clients can send `POST /api/bark/test` with JSON `{}` to request
one clearly marked test notification. This does not change normal-turn claims.
HTTP 200 with `{"status":"accepted"}` means Bark returned 2xx, not that a device
displayed it. HTTP 409 reports `bark_not_configured` or `bark_disabled`; 502
reports `bark_upstream_rejected`; 504 reports `outcome_unknown` after a timeout
or network failure. Do not automatically retry an unknown outcome. The route
uses the existing session and same-origin protections.

Partner emits `bark.notification` structured diagnostics with a random attempt
ID, normal/test kind, time, stage, reason, elapsed milliseconds and, when
available, upstream HTTP status. These records cover eligibility, reply
inspection, claim, configuration and send outcomes without keys, URLs, message
contents, raw exceptions or response bodies.

Bark uses the official HTTPS service and sends a generic notice with the fixed
`etosllmstudio://open/chat` intent, without reply text. One successfully
completed turn with an actual reply has at most one recorded attempt; failed or
unknown requests are not retried automatically. Network loss or a crash can
lose a reminder, and acceptance by Bark does not prove device display. Historical
reads do not send notifications. Disabling or removing a key cannot recall an
already submitted request. Device delivery and the installed ETOS version
still require separate user-authorized verification.

### Workspace images in Partner replies

Partner reply Markdown can display PNG, JPEG, WebP and GIF references to files
in the execution workspace. Relative references resolve against the configured
workspace; absolute references must remain inside it after symlink resolution.
The authenticated `GET /api/chat/workspace-image?path=<encoded literal path>`
endpoint reads the current regular file on every request, up to 20 MiB, and
validates its image bytes. Responses use `no-store` and `nosniff`. Existing API
authorization and same-origin checks apply to each request. Unavailable images
show an unavailable state with Retry in the shared App.

These are live references: reopening history may show changed bytes or an
unavailable file. They do not copy files, retain snapshots, or add images to the
Chat Image Library. Markdown URI decoding happens once in the App; the endpoint
uses the query-decoded path literally, preserving filenames containing `%20`.

### Workspace audio and video

The authenticated, same-origin `GET /api/chat/workspace-media?kind=audio|video&path=<encoded literal path>`
reads a regular file from the configured execution workspace. Supply exactly one
`kind` and one `path`; query decoding occurs once, so a filename containing the
literal characters `%20` remains literal after URL query decoding. Like workspace
images, these are live references: changing or deleting the file affects later
reads and historical messages. CFL does not copy the file or create a database record.

The endpoint accepts WAV (`.wav`, RIFF/WAVE with format and data chunks), MP3
(`.mp3`, MPEG Layer III frames with optional bounded ID3), and MP4 (`.mp4`,
recognized ISO BMFF brands with a checked video track, sample tables and media
data). Video sample entries are limited to `avc1`, `avc3`, `hvc1`, `hev1`,
`mp4v`, `vp09` and `av01`. If no video track has both samples and chunk offsets,
the file must have matching fragment track and run metadata. Inspection is
limited to 4,096 boxes. Other valid MP4 variants may be
rejected, and acceptance does not guarantee that a client can decode the file.
It checks the container signature and structure, not complete media decoding.
Files are limited to 256 MiB and streamed in chunks of at most 64 KiB, with at
most four concurrent workspace media responses. Escaping paths, non-regular
files, unrecognized formats and over-limit files are unavailable. Responses use
`private, no-store` and
`nosniff`; authorization and file identity are checked throughout streaming.

A full response is `200` with `Content-Length`; a single byte range, including
open-ended or suffix ranges, is `206` with `Content-Range` and `Content-Length`.
Invalid, multiple or unsatisfiable ranges return `416` and `Content-Range: bytes */<size>`.
The response includes a weak `ETag` and an opaque `X-CFL-Media-Version` based on
the open file's device, inode, size, modification time and change time. Clients
combining ranges must send the first response's version as
`If-CFL-Media-Version` on every subsequent request; a changed version returns
`412` with no media body. `If-None-Match` supports weak comparison; `If-Range`
cannot use this weak validator and falls back to a complete `200`. Cancellation,
authorization loss or a detected file change stops an active response. This
metadata version is not a content hash: its consistency depends on the filesystem
updating these identity and timestamp fields correctly and cannot defend against
privileged storage manipulation or extreme metadata reuse.

The pinned App contract supplies the workspace media references. Actual iOS
WebKit playback still requires device validation.

### Shared image sending

The shared slice accepts PNG/JPEG/WebP/GIF: six images, 5 MiB each, 20 MiB
original bytes total and 160-character filenames. It serves existing generated
originals up to 32 MiB independently of intake limits. Preview/model uploads keep
the common 160,000/320,000-byte JPEG bounds. Native execution receives the original
bytes, including image-only messages and active-turn steering.

Authenticated `POST /api/chat/images` stages an immutable ordered upload under
this Partner session and operation UUID, returning each draft's `id` and `order`
with its operation-owned `ref`. Upload does not admit a message or add
album membership. `/api/chat/socket` submit binds text and ordered references to
the operation identity. Explicit retry after definite failure uses a new attempt;
changed identity, incomplete references and foreign operations fail.
Authenticated `GET /api/chat/media/{id}/{original|preview|model}` returns private
media with `Cache-Control: private, max-age=2592000` and a strong ETag, or a
non-cacheable error. Native-origin originals need no uploaded variants. When a
request reaches the server for revalidation, authorization and the existing media
checks run before a matching conditional request can return 304. Fresh browser or
device caches can reuse previously authorized bytes for 30 days even after server
changes, permission revocation or an account switch in the same browser. Private
caching does not guarantee account isolation, encryption, retention or offline access;
chat history still requires a connection.

Only a confirmed native history item establishes submission. The frontend retains
definite failures for explicit retry or removal; missing original bytes prevent
dispatch until repaired. Unknown outcomes remain pending without automatic replay.
Replies fail or stop independently of submission.
The shared App at `/` uses these native routes.

See [the shared image protocol and isolated acceptance recipe](docs/image-send-recovery.md).


### Quiet native compaction

The default shared UI keeps manual and automatic successful compaction silent: no completed status, toast or timeline boundary. Running and
failure feedback remain visible. Official compact records remain available for
continuation and conversation search. The current composer is owned by the
shared Svelte/Konsta App.

The shared view carries session-owned `contextUsage: { tokens, capacity }`, with
nullable values, and `compaction: null | { id, status }`. Current usage comes only
from native `thread/tokenUsage/updated` `last.totalTokens` and
`modelContextWindow`, never cumulative billing. Missing/invalid usage displays
zero quietly. Completion clears old tokens and retains known capacity until
fresh native usage arrives; fresh usage in a complete snapshot stays visible.

`compact({ sessionId })` returns `{ sessionId, accepted }`; a true result means
native admission. The adapter rechecks authorization, session and native
idle and pending-work guards after asynchronous prerequisites. Busy work is
refused without a compact queue. Exact bare `/compact` uses this operation and
cannot enter ordinary submit; images refuse and retain the editable selection.
Lost replies and reconnects reconcile observations without automatic replay.

Current native compaction and panel runners use canonical `/`
and the approved full artifact. See [current acceptance commands](docs/default-shared-frontend.md).
Controls are test-only entry points, absent from production routing; native quiet
compaction behavior and the five-minute reminder interval remain unchanged.

### Shared conversation-search acceptance

Current search acceptance uses actual `createConversationSearch`, unchanged
Rust FlickLog release artifact, an owned foreground daemon, synthetic session/config,
a loopback HTTP fake and explicitly ingested test-owned Codex rollouts. Controls
delay/fail delivery while public responses come from the native Rust daemon. Rust-format CLI fixtures remain unit-test seams, not native
acceptance evidence. See [current acceptance commands](docs/default-shared-frontend.md).
Reading archives preserves the active conversation and draft; native matching,
workspace/device scope and context limits remain unchanged.

## Sticker library

CFL's authenticated sticker backend supplies a shared library with separate
Human and Partner favorites. The public HTTP contract is defined by the App source identified
in `lamplit-app.sha`; the frontend must be published before an installed runtime can select it.

Import an administrator-selected directory with the installed CLI:

```sh
codex-for-love import-stickers <config.toml> <directory>
```

The directory is flat and contains `manifest.json` and exactly the named files:

```json
{
  "id": "cats",
  "name": "Cats",
  "description": "Small reactions",
  "stickers": [
    { "id": "hello", "file": "hello.gif", "name": "Hello", "tags": ["wave"] },
    { "id": "happy", "file": "happy.png", "name": "Happy", "tags": ["smile"] }
  ]
}
```

The first entry is the cover and is also sendable. Pack and member IDs use
ASCII letters, digits, `_` or `-` (1–100 characters); each public sticker ID
is derived from its pack and member ID. The same manifest format is accepted
by authenticated `POST /api/stickers/imports?sessionId=...` as a ZIP. Imports
are validated before the index transaction: only flat regular files, no links,
duplicate paths or undeclared entries; at most 500 images, 32 MiB compressed,
64 MiB expanded, 5 MiB per image, 25 million total frame pixels and 100 frames
per image. ZIP reading has a 15-second limit, individual image operations a
5-second limit, and pack validation checks a 30-second deadline between images. Import errors distinguish invalid content, limits, processing timeout,
and storage failure without exposing local paths. JPEG, PNG, WebP and GIF
signatures and decoded contents must match. Internal staged preview and model representations are static JPEGs; GIF originals remain
animated. An identical member ID may acquire a new immutable content version on
reimport. Concurrent conflicting imports reject the stale change; identical
retries are idempotent. Existing favorites follow the member; already sent
messages and their original bytes retain their previous version. Removing a member does not delete
its historical asset or the other participant's favorites.

`/api/stickers/packs`, `/packs/{id}`, `/search`, and `/favorites` provide
bounded pages; `/favorites`, `/favorites/image`, and `/favorites/upload`
modify the authenticated Human's collection. `/stage` binds a sticker ID and
version to a session and operation, returning the existing image reference for
the normal durable chat submission. `/media/{version}/thumbnail` returns a static
WebP first frame, preserving alpha, at most 512 pixels on its longest side without
enlargement and at most 160,000 bytes. It is generated on demand from the
hash-verified original, including for existing assets. Each catalog instance reuses a
bounded in-memory thumbnail cache, with no thumbnail files stored; every request
still reads and verifies the original before using a cached result. `/thumbnail`
and `/original` require owner authentication and use the same 30-day private
HTTP cache and byte-based strong ETags as chat images. A request that reaches the
server revalidates authorization and media before returning 304; fresh caches may
reuse bytes under the limitations described above. Other sticker endpoints and
errors remain `no-store`. The selected App frontend must match the pinned public
contracts. The Partner
uses the separate Companion MCP sticker tools. A conversation image can be
favorited only after it belongs to that conversation; imports and favorites do
not themselves create chat messages or photo-library membership.
Companion's `inspect_sticker` reads the current image without sending it or
changing favorites. It returns JPEG frames in playback order; animations are
sampled at up to six frames, so content between samples may be missed. Frame
indices in `sampledFrames` are zero-based. `send_sticker` remains the separate
sending action. `update_sticker_metadata` changes the shared name and/or tags
for any existing sticker, immediately affecting both participants' browsing
and search. Reimporting the original pack overwrites those edits with its
manifest values; editing metadata does not modify the manifest or image bytes.
When both participants favorite the same conversation image or identical upload,
they share one sticker and its first saved name and tags. Later favorite requests
return that saved metadata; each participant can remove their own favorite
independently. A conversation image identity cannot be reused for different bytes.

The index and immutable files live in `<workspace>/.lamplit/stickers/`;
message attachments remain under `.lamplit/attachments/`. Back up the entire
`.lamplit` tree consistently with the running Partner stopped or using a
SQLite-consistent backup including WAL state. Plan space for original files,
JPEG variants, retained versions, SQLite and import temporaries. The importer
may leave unreferenced immutable files after a failed transaction; there is no
automatic cleanup, since deleting referenced versions would break history.
Never expose this directory as static web content. No live provider, production
deployment or App UI is enabled by these contracts alone.

## Local frontend development fixture

This is a synthetic, unauthenticated loopback-only development host, not an
installation. It uses the real Partner HTTP/WebSocket routes and a fake Codex;
replies labelled `【模拟回复】` are scripted and say nothing about model behavior.
Do not expose it to a network or use real accounts, credentials, workspaces or
conversations. No external messaging service is configured. The sample includes
chat, A2UI cards with local tabs and dialogs, relationship history, diaries,
album images and reminders. A2UI interactions are local and do not send actions
to the fake model. It uses a fixed
clock fixed at 2026-10-02 12:00 UTC (20:00 in Asia/Shanghai), so sample
alarms do not fire during development. The browser uses its own clock and time
zone for dates; the conversation includes 03:59 and 04:00 Asia/Shanghai for
the chat-day boundary. Fake Codex does not provide real model, voice, image
generation or external service behavior. Sample photographs are bundled locally;
see [their provenance](docs/IMPORTS.md#frontend-development-photographs).
The synthetic companion uses a bundled portrait; no user avatar is configured.
On startup, the fixture copies it into `.lamplit/profile/development-companion.jpg`
inside its workspace only if that file is missing. An existing file is preserved,
so an older fixture gets the sample on restart without resetting conversation data.

Use Node 24 and the pinned pnpm; prepare contracts and install dependencies as
described in [shared frontend preparation](docs/default-shared-frontend.md).
From this checkout run:

```sh
pnpm frontend:fixture start        # 127.0.0.1:3090; optional port argument
# In a compatible lamplit-app checkout, with its own dependencies installed:
CHAT_BACKEND=http://127.0.0.1:3090 bun run dev
```

App's existing Vite `/api` HTTP and WebSocket proxy supplies the connection;
choose unused loopback ports and ensure the App contracts match `lamplit-app.sha`.
The state and synthetic workspace are under the ignored
`.scratch/frontend-development-fixture/state`. Normal stop and restart retain
changes, including older fixture samples; new conversation and A2UI samples
appear only on first initialization or an explicit reset. With the host stopped,
`pnpm frontend:fixture reset` removes only the verified fixture data; the next start recreates the samples. Reset rejects an
active or unverified directory. A crash may leave `state/LOCK`: first verify the
recorded process and its fake server are no longer running, then remove that
lock directory manually before starting or resetting. An interrupted seed must
be explicitly reset. A failed or interrupted reset also blocks startup until
an explicit reset completes; it never silently accepts partially deleted data.
The temporary socket directory is independent of persistent
state; no production reset route is exposed.

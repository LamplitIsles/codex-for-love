# Use the official Codex app-server for the Partner runtime

Status: accepted for the standalone core

## Decision

Codex for Love starts one official Codex app-server process and connects the pinned
`@jaminzhou/codex-app-server-client` over its Unix WebSocket. CFL owns the
process lifecycle; the SDK owns the typed protocol boundary and connection.
The configured Codex executable remains the runtime selected by the operator.
Socket configuration, directory requirements and recovery are described in the README.
The app-server owns the authenticated model thread, model history, execution,
official tools, skill discovery, selected MCP clients and compaction. The Node
host owns only the Companion HTTP/SSE projection,
relationship state, STT adapter, image attachment files and UI metadata.

The host uses the official device-auth login already managed by Codex. It
does not parse or copy credentials, add a model Bridge/provider, replay an old
session, or maintain a second transcript. A small app-owned SQLite store keeps
message presentation metadata, unresolved-input/draft visibility, relationship
records, compact boundaries, token observations and attachment paths. Accepted
input bodies are retired after official acknowledgement; only minimal source
segment metadata is retained when a merged official user item must be projected
back to its constituent inputs. Replaced inputs and local attachment
materialization errors remain durable application facts. The Companion does not
call the app-server durable queue APIs. Official history is read through
paginated thread APIs on startup, refresh and resume.

CFL owns the app-server version contract, currently `0.177.4`; the main package pins its Forgejo Generic Package archive and digest. TOML does not support
`codex.version`. Legacy `codex.model` and `codex.fast` are accepted and ignored,
without entering runtime Config. Settings persist model, effort and Fast in one workspace
preference. An absent file selects `gpt-6.3-astra`, medium effort and Fast on.
A project-local Codex config overlay declares the bundled
Companion MCP and relationship-context hook. FlickNote and Web are optional
operator-provided MCPs described by a static template; CFL neither injects them
nor requires them to connect. Native tools, skills and code mode remain
official; the relationship operations and `roll_dice` are exposed through the
current workspace Companion MCP rather than dynamic tool definitions.

Native image generation is capability-gated. The host consumes official
`imageGeneration` item lifecycle events and their saved artifacts, copies
completed PNGs into `.lamplit/attachments/`, and associates them with the
assistant turn in the Companion projection. Uploaded images use native
`localImage` inputs at stable attachment paths. There is no custom image
provider fallback.

Context bootstrap uses an application-owned, hash-verified SessionStart
`startup|compact` hook with `additionalContextLimit=0`. It injects current
relationship state once at a new context and after compaction. Post-compact
text continuity is limited to the configured newest complete text rounds
(default 10) under a 4,000-token soft budget; tool and image payloads are
excluded. The bootstrap
is metadata and historical evidence, not a new user message.

## Customized local compaction

The maintained Codex patches add an explicit local-compaction override
and neutral continuity prefix. With `codex.local_compaction` enabled, CFL
starts the configured direct app-server, verifies its version through the SDK
handshake, then passes the existing Owner prompt and override on thread start
and resume.
Manual and automatic compaction use the official local summarizer while
retaining builtin OpenAI provider identity and existing hook handling.

The patched binary passed isolated SDK checks for both routes, persisted
checkpoint reuse and the neutral prefix in subsequent model context. This
proves protocol behavior, not real model summary quality. Unset retains
upstream routing; remote-v2 does not consume `compact_prompt`. No provider
alias or Bridge fallback is used.

## Consequences

This gives refresh, ordinary completed-thread resume, native turn steering and
native image artifacts a single execution source of truth. The HTTP projection
keeps one canonical result per official turn while input records retain source
identity and delivery state. Revisioned replacement markers and result
revisions make incremental refresh safe against stale pages and overlapping
responses. Definitively
rejected steers can be merged for a later native start, while an ordinary stop
restores only locally unacknowledged input; neither behavior creates a durable
application queue.
It also means app-server version drift, missing native image capability,
a missing bundled Companion MCP and official authentication failures are
startup/operator concerns and must be reported truthfully. Optional MCP
failures remain visible through official Codex status without stopping the
Partner. Docker packaging,
deployment cutover, historical migration and crash-recovery fault testing are
separate work.

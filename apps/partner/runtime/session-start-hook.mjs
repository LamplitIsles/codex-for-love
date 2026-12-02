import { readFile, rename, unlink, writeFile } from 'node:fs/promises';

const contextPath = process.argv[2];
if (!contextPath) process.exit(0);

let input = '';
for await (const chunk of process.stdin) input += chunk;
let hookInput = {};
try { hookInput = JSON.parse(input || '{}'); } catch { process.exit(0); }

const source = hookInput.source ?? hookInput.sessionStartSource ?? hookInput.session_start_source;
let bootstrap;
try { bootstrap = JSON.parse(await readFile(contextPath, 'utf8')); }
catch { bootstrap = undefined; }
const startup = source === 'startup' && bootstrap?.startupPending === true && typeof bootstrap.context === 'string';
// A workspace may be pointed at a different native thread. A compact handoff
// without matching provenance cannot be used for that thread.
const compact = source === 'compact';
const matching = compact && typeof hookInput.session_id === 'string' && typeof bootstrap?.compact === 'string'
  && typeof bootstrap.threadId === 'string' && hookInput.session_id === bootstrap.threadId;
if (!startup && !compact) process.exit(0);

if (startup) {
  const temporary = `${contextPath}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ ...bootstrap, startupPending: false }), { mode: 0o600 });
    await rename(temporary, contextPath);
  } finally { await unlink(temporary).catch(() => undefined); }
}

const context = matching ? bootstrap.compact : typeof bootstrap?.context === 'string' ? bootstrap.context : '';
const additionalContext = `${context ? `${context}\n\n` : ''}Follow the workspace AGENTS.md Session Start instructions now, before replying.`;
if (additionalContext) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext },
  }));
}

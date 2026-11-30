import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completeAlarmOccurrence, createAlarm, deleteAlarm, editAlarm, listAlarms, nextAlarmAt } from '../runtime/alarms.ts';
import { partnerPaths } from '../runtime/storage-paths.ts';
import type { Partner } from '../runtime/partner.ts';
import { fixture } from './fixture.ts';

type NativeTurn = { id: string; status: string; items: Array<{ type: string; clientId?: string; content?: Array<{ type: string; text?: string }> }> };

async function stage<T>(name: string, run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) { throw new Error(`${name} failed`, { cause: error }); }
}

// Reads in these waits must honor the signal so a timed-out observation releases its resources.
async function waitFor(signalName: string, read: (signal: AbortSignal) => Promise<boolean>, timeoutMs = 10_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    while (!await read(controller.signal)) await delay(10, undefined, { signal: controller.signal });
    if (controller.signal.aborted) throw new Error('aborted');
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`Timed out waiting for target state: ${signalName}`, { cause: error });
    throw error;
  } finally { clearTimeout(timer); }
}

async function readJson(path: string, signal: AbortSignal): Promise<{ turns: NativeTurn[] } | undefined> {
  try { return JSON.parse(await readFile(path, { encoding: 'utf8', signal })); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

async function waitForStarts(directory: string, id: string, count: number) {
  await waitFor(`${id}: ${count} native start requests`, async signal => {
    let content: string;
    try { content = await readFile(join(directory, 'requests.jsonl'), { encoding: 'utf8', signal }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    return content.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(request => request.method === 'turn/start' && request.params.clientUserMessageId === id).length >= count;
  });
}

async function waitForNativeTurn(directory: string, id: string) {
  await waitFor(`${id}: native completed turn`, async signal => {
    const state = await readJson(join(directory, 'fake-state.json'), signal);
    return state?.turns.some((turn: NativeTurn) => turn.status === 'completed' && turn.items.some(item => item.type === 'userMessage' && item.clientId === id)) === true;
  });
}

async function waitForHistory(partner: Pick<Partner, 'historyTurns' | 'subscribeHistory'>, turnId: string, timeoutMs = 10_000) {
  await waitFor(`${turnId}: Partner completed history`, signal => new Promise<boolean>((resolve, reject) => {
    const cleanup = () => { unsubscribe(); signal.removeEventListener('abort', abort); };
    const abort = () => { cleanup(); reject(signal.reason); };
    const check = (changed: string) => {
      if (changed === turnId && partner.historyTurns().includes(turnId)) { cleanup(); resolve(true); }
    };
    const unsubscribe = partner.subscribeHistory(check);
    signal.addEventListener('abort', abort, { once: true });
    check(turnId);
  }), timeoutMs);
}

async function assertNativeTurn(f: Awaited<ReturnType<typeof fixture>>, id: string, text: string) {
  const body = `[Partner self-set reminder; not from the Human or Keet]\n${text}`;
  const native = await f.nativeState() as { threadId: string; turns: NativeTurn[] };
  const turns = native.turns.filter(turn => turn.items.some(item => item.type === 'userMessage' && item.clientId === id));
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.status, 'completed');
  assert.deepEqual(turns[0]!.items.filter(item => item.type === 'userMessage' && item.clientId === id).flatMap(item => item.content?.filter(part => part.type === 'text').map(part => part.text) ?? []), [body]);
  const starts = (await f.requests()).filter(request => request.method === 'turn/start' && (request.params as { clientUserMessageId?: string }).clientUserMessageId === id);
  assert(starts.length > 0);
  for (const request of starts) {
    const params = request.params as { threadId: string; input: Array<{ type: string; text?: string }>; additionalContext: Record<string, { kind: string }> };
    assert.equal(params.threadId, native.threadId);
    assert.deepEqual(params.input.filter(item => item.type === 'text').map(item => item.text), [body]);
    assert.equal(params.additionalContext['codex-for-love.alarm']?.kind, 'application');
  }
  return turns[0]!.id;
}

test('alarm observation deadline aborts a held read and cleans it up', async () => {
  let active = 0;
  await assert.rejects(waitFor('held fixture signal', signal => new Promise<boolean>((_resolve, reject) => {
    active++;
    signal.addEventListener('abort', () => { active--; reject(signal.reason); }, { once: true });
  }), 25), /target state: held fixture signal/);
  assert.equal(active, 0);
});

test('alarm history observation unsubscribes when the expected turn never arrives', async () => {
  const listeners = new Set<(turnId: string) => void>();
  const history = {
    historyTurns: () => [],
    subscribeHistory(listener: (turnId: string) => void) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  await assert.rejects(waitForHistory(history, 'missing-turn', 25), /target state: missing-turn: Partner completed history/);
  assert.equal(listeners.size, 0);
});

test('alarm definitions persist with private storage and explicit recurrence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lamplit-alarms-'));
  const path = join(dir, 'alarms.sqlite');
  const now = Date.parse('2026-09-30T00:00:00Z');
  try {
    const once = createAlarm(path, 'check tomorrow', { kind: 'once', at: '2026-10-01T09:00:00+08:00' }, now);
    const daily = createAlarm(path, 'drink tea', { kind: 'daily', hour: 9, minute: 0, timeZone: 'Asia/Taipei' }, now);
    assert.equal(once.nextAt, Date.parse('2026-10-01T01:00:00Z'));
    assert.equal(daily.nextAt, Date.parse('2026-09-30T01:00:00Z'));
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(listAlarms(path).map(alarm => alarm.id), [daily.id, once.id]);
    const edited = editAlarm(path, daily.id, '  make tea instead  ');
    assert.deepEqual(edited, { ...daily, message: 'make tea instead' });
    assert.deepEqual(listAlarms(path)[0], edited);
    assert.equal(editAlarm(path, 'missing', 'no alarm'), undefined);
    assert.throws(() => editAlarm(path, daily.id, '  '));
    assert.equal(deleteAlarm(path, daily.id), true);
    assert.deepEqual(listAlarms(path).map(alarm => alarm.id), [once.id]);
    assert.throws(() => createAlarm(path, 'past', { kind: 'once', at: '2026-09-29T09:00:00Z' }, now), /future/);
    assert.throws(() => createAlarm(path, 'too frequent', { kind: 'interval', everyMinutes: 1 }, now));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('calendar recurrence respects time zones and a DST gap', () => {
  const weekly = { kind: 'weekly' as const, weekday: 0, hour: 2, minute: 30, timeZone: 'America/New_York' };
  const after = Date.parse('2026-03-08T06:00:00Z');
  // 02:30 on spring-forward Sunday does not exist; the next Sunday is due.
  assert.equal(nextAlarmAt(weekly, after), Date.parse('2026-03-15T06:30:00Z'));
});

test('daily alarm does not fire twice in a fall-back hour', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lamplit-alarm-fold-'));
  const path = join(dir, 'alarms.sqlite');
  try {
    const first = Date.parse('2026-11-01T05:30:00Z');
    const alarm = createAlarm(path, 'morning', { kind: 'daily', hour: 1, minute: 30, timeZone: 'America/New_York' }, first - 30 * 60_000);
    assert.equal(alarm.nextAt, first);
    completeAlarmOccurrence(path, alarm, first + 60_000);
    assert.equal(listAlarms(path)[0]?.nextAt, Date.parse('2026-11-02T06:30:00Z'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('one-shot alarm within grace is admitted into the one Codex thread with self provenance', async () => {
  const f = await fixture();
  let clock = Date.parse('2026-09-30T00:00:00Z');
  try {
    const path = partnerPaths(f.workspace).alarms;
    const alarm = createAlarm(path, 'Remember the picnic', { kind: 'once', at: '2026-09-30T09:00:00+08:00' }, clock);
    const id = `alarm:${alarm.id}:${alarm.nextAt}`;
    editAlarm(path, alarm.id, 'Bring tea to the picnic');
    clock += 60 * 60_000 + 60_000;
    const partner = await stage('startup: Partner native connection', () => f.createPartner({ now: () => clock }));
    await waitForNativeTurn(f.directory, id);
    const turnId = await assertNativeTurn(f, id, 'Bring tea to the picnic');
    await waitForHistory(partner, turnId);
    await partner.checkAlarms();
    const snapshot = await partner.snapshot();
    const reminder = snapshot.messages.find(message => message.id === id);
    assert.equal(reminder?.alarm, true);
    assert.equal(reminder?.input, 'Bring tea to the picnic');
    assert.equal(reminder?.turnId, turnId);
    assert(snapshot.results.some(result => result.turnId === turnId && result.sourceIds.includes(id) && result.status === 'completed' && result.answers.length > 0));
    assert.equal('draft' in snapshot, false);
    assert.equal(listAlarms(path).length, 0);
    await stage('shutdown: Partner native process', () => partner.close());
    assert.match(await readFile(f.appServer.env.FAKE_SERVER_LIFECYCLE!, 'utf8'), /^exited:\d+:0$/);
    const resumed = await stage('startup: restart Partner', () => f.createPartner({ now: () => clock }));
    await resumed.checkAlarms();
    const afterRestart = await resumed.snapshot();
    assert.equal(afterRestart.messages.find(message => message.id === id)?.input, 'Bring tea to the picnic');
    assert.equal(afterRestart.messages.find(message => message.id === id)?.alarm, true);
    assert(afterRestart.results.some(result => result.turnId === turnId && result.sourceIds.includes(id) && result.status === 'completed' && result.answers.length > 0));
    assert.equal(await assertNativeTurn(f, id, 'Bring tea to the picnic'), turnId);
    assert.equal((await f.requests()).filter(request => request.method === 'turn/start').length, 1);
  } finally { await stage('shutdown: fixture resources', () => f.close()); }
});

test('a rejected one-shot start retries when Codex becomes available', async () => {
  const f = await fixture();
  const clock = Date.parse('2026-09-30T01:01:00Z');
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const path = partnerPaths(f.workspace).alarms;
    const alarm = createAlarm(path, 'Try again later', { kind: 'once', at: '2026-09-30T09:00:00+08:00' }, clock - 2 * 60 * 60_000);
    const id = `alarm:${alarm.id}:${alarm.nextAt}`;
    await f.rejectStart(true);
    const partner = await stage('startup: Partner native connection', () => f.createPartner({ now: () => clock }));
    await waitForStarts(f.directory, id, 1);
    mock.timers.tick(5_000);
    await waitForStarts(f.directory, id, 2);
    await partner.checkAlarms();
    await waitForStarts(f.directory, id, 3);
    assert.deepEqual(listAlarms(path), [alarm]);
    assert.equal((await f.nativeState() as { turns: NativeTurn[] }).turns.some(turn => turn.items.some(item => item.clientId === id)), false);
    assert.equal('draft' in await partner.snapshot(), false);
    await f.rejectStart(false);
    await partner.checkAlarms();
    await waitForNativeTurn(f.directory, id);
    const turnId = await assertNativeTurn(f, id, 'Try again later');
    await waitForHistory(partner, turnId);
    await partner.checkAlarms();
    const snapshot = await partner.snapshot();
    assert(snapshot.results.some(result => result.turnId === turnId && result.sourceIds.includes(id) && result.status === 'completed' && result.answers.length > 0));
    assert.equal('draft' in snapshot, false);
    assert.equal(listAlarms(path).length, 0);
    assert.equal(await assertNativeTurn(f, id, 'Try again later'), turnId);
  } finally { mock.timers.reset(); await stage('shutdown: fixture resources', () => f.close()); }
});

test('an ambiguous one-shot start waits for restart reconciliation and never becomes a Human draft', async () => {
  const f = await fixture();
  const clock = Date.parse('2026-09-30T01:01:00Z');
  f.appServer.env!.FAKE_HOLD_METHOD = 'turn/start';
  f.appServer.requestTimeoutMs = 2_000;
  try {
    const path = partnerPaths(f.workspace).alarms;
    const alarm = createAlarm(path, 'Resume the picnic reminder', { kind: 'once', at: '2026-09-30T09:00:00+08:00' }, clock - 2 * 60 * 60_000);
    const id = `alarm:${alarm.id}:${alarm.nextAt}`;
    let partner = await stage('startup: Partner native connection', () => f.createPartner({ now: () => clock }));
    await waitForStarts(f.directory, id, 1);
    // The queued check waits for the held request to time out before inspecting it.
    await stage(`target state: ${id}: unresolved delivery`, () => partner.checkAlarms());
    const unresolved = await partner.snapshot();
    assert(unresolved.messages.some(message => message.id === id && message.delivery === 'unresolved'));
    assert.equal('draft' in unresolved, false);
    assert.deepEqual(listAlarms(path), [alarm]);
    assert.equal((await f.nativeState() as { turns: NativeTurn[] }).turns.some(turn => turn.items.some(item => item.clientId === id)), false);
    await partner.checkAlarms();
    assert.equal((await f.requests()).filter(request => request.method === 'turn/start').length, 1);
    await stage('shutdown: Partner native process', () => partner.close());
    f.appServer.env!.FAKE_HOLD_METHOD = '';
    partner = await stage('startup: restart Partner', () => f.createPartner({ now: () => clock }));
    await waitForNativeTurn(f.directory, id);
    const turnId = await assertNativeTurn(f, id, 'Resume the picnic reminder');
    await waitForHistory(partner, turnId);
    await partner.checkAlarms();
    const snapshot = await partner.snapshot();
    assert(snapshot.results.some(result => result.turnId === turnId && result.sourceIds.includes(id) && result.status === 'completed' && result.answers.length > 0));
    assert.equal('draft' in snapshot, false);
    assert.equal((await f.requests()).filter(request => request.method === 'turn/start').length, 2);
    assert.equal(listAlarms(path).length, 0);
  } finally { await stage('shutdown: fixture resources', () => f.close()); }
});

test('overdue recurring occurrences are skipped after restart', async () => {
  const f = await fixture();
  let clock = Date.parse('2026-09-30T00:00:00Z');
  try {
    const path = partnerPaths(f.workspace).alarms;
    createAlarm(path, 'Daily note', { kind: 'daily', hour: 9, minute: 0, timeZone: 'Asia/Taipei' }, clock);
    clock += 3 * 24 * 60 * 60_000;
    const partner = await stage('startup: Partner native connection', () => f.createPartner({ now: () => clock }));
    await partner.checkAlarms();
    assert.equal((await f.requests()).filter(request => request.method === 'turn/start').length, 0);
    assert.equal(listAlarms(path).length, 1);
    assert(listAlarms(path)[0]!.nextAt > clock);
  } finally { await stage('shutdown: fixture resources', () => f.close()); }
});

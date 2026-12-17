// A conversation hosted by `claude rc` (Remote Control) belongs to rc.
//
// rc runs each session as an SDK child (`--print --sdk-url`, entrypoint
// "sdk-cli") that stays alive between turns and is driven from claude.ai or the
// mobile app. When one hits a limit, rc still holds it: reopening it with
// `claude --resume` in a new terminal makes a second live copy of the same
// conversation. Its registry record (<claude dir>/sessions/<pid>.json) is what
// says so: only a Remote Control child carries a bridgeSessionId.
//
// unsnooze's own headless revival also runs as "sdk-cli" (no TTY), so the
// entrypoint alone cannot tell the two apart — and a headless revival that hits
// the next limit must still be recorded, pane and all.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIR = mkdtempSync(join(tmpdir(), 'unsnooze-rc-'));
process.env.UNSNOOZE_STATE_DIR = join(DIR, 'state');
process.env.UNSNOOZE_CLAUDE_DIR = join(DIR, 'claude');
process.env.UNSNOOZE_NOTIFICATIONS = 'off';
const REGISTRY = join(DIR, 'claude', 'sessions');
mkdirSync(REGISTRY, { recursive: true });

const { heldByRemoteControl, sameRegistryProcess } = await import('../src/sessions.js');
const { hookContext } = await import('../src/hook.js');
const { dispatchCandidate } = await import('../src/watcher.js');
const { readState } = await import('../src/state.js');
const { LOG_FILE, RESUMER_LOCK, ensureStateDir } = await import('../src/config.js');

after(() => rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

let n = 0;
const sessionId = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
function register(record) {
  writeFileSync(join(REGISTRY, `${100000 + n}.json`), JSON.stringify(record));
}
// What `claude rc` writes for each session it hosts (fields as of 2.1.340).
const rcChild = (id, pid = process.pid) =>
  register({ pid, sessionId: id, entrypoint: 'sdk-cli', kind: 'interactive', bridgeSessionId: 'cse_01test' });
const recorded = id => Object.values(readState().sessions).some(s => s.sessionId === id);

test('heldByRemoteControl: a live Remote Control child holds its conversation', () => {
  const id = sessionId();
  rcChild(id);
  assert.equal(heldByRemoteControl(id, REGISTRY), true);
  assert.equal(heldByRemoteControl(id, REGISTRY, () => false), false, 'not once its process is gone');
  assert.equal(heldByRemoteControl(sessionId(), REGISTRY), false, 'another conversation');
  assert.equal(heldByRemoteControl(id, join(DIR, 'missing')), false);
  assert.equal(heldByRemoteControl(null, REGISTRY), false);
});

test('heldByRemoteControl: a terminal UI or a run without a TTY is not Remote Control', () => {
  const tui = sessionId();
  register({ pid: process.pid, sessionId: tui, entrypoint: 'cli', kind: 'interactive' });
  assert.equal(heldByRemoteControl(tui, REGISTRY), false);
  // `claude -p`, or unsnooze's headless `claude --resume <id> "<prompt>"`.
  const headless = sessionId();
  register({ pid: process.pid, sessionId: headless, entrypoint: 'sdk-cli', kind: 'interactive' });
  assert.equal(heldByRemoteControl(headless, REGISTRY), false);
});

test('heldByRemoteControl: a terminal session with Remote Control switched on is still the terminal\'s', () => {
  // /remote-control in a TUI also gives its record a bridge id, but the TUI is
  // the one process running the conversation: unsnooze resumes it in its tab.
  const id = sessionId();
  register({ pid: process.pid, sessionId: id, entrypoint: 'cli', kind: 'interactive', bridgeSessionId: 'session_01test' });
  assert.equal(heldByRemoteControl(id, REGISTRY), false);
});

test('hook keeps the pane of a headless revival, which Claude runs as sdk-cli', () => {
  // The pane is unsnooze's handle on the process it launched, not a screen the
  // agent inherited from another program.
  assert.deepEqual(
    hookContext({ UNSNOOZE_MUX: 'headless', UNSNOOZE_PANE: 'pid:4242', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, {}),
    { muxName: 'headless', pane: 'pid:4242', paneOwner: null });
});

test('the transcript watcher leaves a conversation Remote Control holds to rc', () => {
  const held = sessionId();
  rcChild(held);
  const free = sessionId();
  for (const id of [held, free]) {
    dispatchCandidate({ agent: 'claude', sessionId: id, cwd: '/tmp/rc-proj', origin: 'sdk-cli',
      limitType: '5h', resetLine: 'resets 5pm', timestampMs: Date.now() });
  }
  assert.equal(recorded(held), false, 'rc keeps it: no second copy at reset');
  assert.equal(recorded(free), true, 'any other sdk-cli stop is recorded as before');
});

// In a child with stdin closed: the hook reads its payload from stdin.
// `ps -o lstart` reads local time; Claude's procStart is the same in UTC.
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = v => String(v).padStart(2, '0');
const lstart = (d, utc) => {
  const g = k => d[`get${utc ? 'UTC' : ''}${k}`]();
  return `${DAYS[g('Day')]} ${MONTHS[g('Month')]} ${g('Date')} ${pad(g('Hours'))}:${pad(g('Minutes'))}:${pad(g('Seconds'))} ${g('FullYear')}`;
};

test('heldByRemoteControl: a recycled pid is not the rc child that registered it', () => {
  const started = new Date('2026-12-16T11:33:12Z');
  const id = sessionId();
  register({ pid: process.pid, sessionId: id, entrypoint: 'sdk-cli', bridgeSessionId: 'cse_01', procStart: lstart(started, true) });
  const alive = () => true;
  assert.equal(heldByRemoteControl(id, REGISTRY, alive, () => lstart(started, false)), true, 'same start: still rc');
  assert.equal(heldByRemoteControl(id, REGISTRY, alive, () => lstart(new Date(started.getTime() + 3_600_000), false)), false,
    'a later start under the same pid is some other process');
  assert.equal(heldByRemoteControl(id, REGISTRY, alive, () => null), true, 'no birth time on this host: trust the pid');
});

test('sameRegistryProcess compares raw counters exactly and trusts what it cannot compare', () => {
  assert.equal(sameRegistryProcess({ pid: 1 }, () => 'x'), true, 'no procStart recorded');
  assert.equal(sameRegistryProcess({ pid: 1, procStart: '12345' }, () => '12345'), true);
  assert.equal(sameRegistryProcess({ pid: 1, procStart: '12345' }, () => '99999'), false);
  assert.equal(sameRegistryProcess({ pid: 1, procStart: 'Wed Dec 16 11:33:12 2026' }, () => '12345'), true);
});

test('watcher: an rc conversation of a sandboxed Claude is read from that Claude\'s registry', () => {
  const sandbox = join(DIR, 'sandbox-claude');
  mkdirSync(join(sandbox, 'sessions'), { recursive: true });
  const id = sessionId();
  writeFileSync(join(sandbox, 'sessions', `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: id, entrypoint: 'sdk-cli', bridgeSessionId: 'cse_02' }));
  dispatchCandidate({ agent: 'claude', sessionId: id, cwd: '/tmp/rc-proj', origin: 'sdk-cli',
    limitType: '5h', resetLine: 'resets 5pm', timestampMs: Date.now(), env: { CLAUDE_CONFIG_DIR: sandbox } });
  assert.equal(recorded(id), false);
});

function runHookWith(payload) {
  const hook = pathToFileURL(fileURLToPath(new URL('../src/hook.js', import.meta.url))).href;
  const script = `const { runHook } = await import(${JSON.stringify(hook)});
    await runHook(['--agent', 'claude'], { ensureDaemonFn: () => {} });`;
  const env = { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' };
  for (const key of ['TMUX', 'TMUX_PANE', 'ZELLIJ', 'ZELLIJ_PANE_ID', 'HERDR_PANE_ID', 'HC_TERMINAL_ID',
    'UNSNOOZE_MUX', 'UNSNOOZE_PANE', 'UNSNOOZE_PANE_OWNER', 'UNSNOOZE_LEASE_ID', 'UNSNOOZE_PRIME']) env[key] = '';
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    input: JSON.stringify(payload), encoding: 'utf-8', timeout: 30_000, env,
  });
  assert.equal(r.status, 0, r.stderr);
}

test('the StopFailure hook leaves a conversation Remote Control holds to rc', () => {
  // A resumer "already running" (this process), so the hook spawns none.
  ensureStateDir();
  writeFileSync(RESUMER_LOCK, String(process.pid));
  const held = sessionId();
  rcChild(held);
  const free = sessionId();
  for (const id of [held, free]) {
    runHookWith({ hook_event_name: 'StopFailure', session_id: id, cwd: '/tmp/rc-proj', error: 'rate_limit' });
  }
  assert.equal(recorded(held), false, 'rc keeps it: no second copy at reset');
  assert.equal(recorded(free), true, 'any other sdk-cli stop is recorded as before');
  assert.match(readFileSync(LOG_FILE, 'utf-8'), new RegExp(`${held}.*Remote Control`));
});

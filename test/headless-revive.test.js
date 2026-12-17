// End-to-end headless revive: the real resumer, the real headless backend, a
// real spawned process. The unit tests cover each half; this proves the seam
// between them, which is where a pane-less revive would actually break —
// capturePane() returning '' has to route the dispatch through reopen(), and
// reopen() has to hand the prompt over in argv because there is nothing to
// type into.

import { test as baseTest, after } from 'node:test';

// Spawns a POSIX shim as the "agent". The behaviour under test is
// platform-independent and covered on Windows by test/headless.test.js.
const test = process.platform === 'win32'
  ? (name, fn) => baseTest(name, { skip: 'unix-only harness (sh agent shim)' }, fn)
  : baseTest;
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIR = mkdtempSync(join(tmpdir(), 'unsnooze-headless-revive-'));
process.env.UNSNOOZE_STATE_DIR = DIR;
process.env.UNSNOOZE_NOTIFICATIONS = 'off';
process.env.UNSNOOZE_CLAUDE_DIR = join(DIR, 'claude');
process.env.UNSNOOZE_VERIFY_DELAY_MS = '0';

const { dispatchOne, verifyOne } = await import('../src/resumer.js');
const { upsertSession, readState } = await import('../src/state.js');
const { createHeadless } = await import('../src/multiplexers/headless.js');
const { RESUME_SESSION_NAME } = await import('../src/config.js');
const { readLease, writeLease, processBirth } = await import('../src/lease.js');
const { listOwnedSessions } = await import('../src/reap.js');

after(() => rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

// A stand-in for `node bin/unsnooze.js _run claude …`: records the argv it was
// launched with so we can assert what a real revive would have run.
const RECORD = join(DIR, 'argv.txt');
const SHIM = join(DIR, 'fake-agent.sh');
writeFileSync(SHIM, `#!/bin/sh\nprintf '%s\\n' "$@" > "${RECORD}"\necho "agent started"\n`);
chmodSync(SHIM, 0o755);

function seed(overrides = {}) {
  const rec = {
    sessionId: '00000000-0000-4000-8000-000000000042',
    cwd: DIR, pane: null, mux: 'headless', paneOwner: null,
    muxSession: 'unsnooze-headless', agent: 'claude',
    status: 'stopped', limitType: '5h', detectedVia: 'hook',
    detectedAt: Date.now() - 3_600_000, resetAt: Date.now() - 1000,
    resetSource: 'absolute', attempts: 0,
    ...overrides,
  };
  const state = upsertSession(rec);
  return Object.values(state.sessions).find(s => s.sessionId === rec.sessionId);
}

// A detached child writes on its own schedule, and under a loaded full-suite
// run the file can exist before its last line does: wait for content that
// ends in a newline, not for the path.
async function waitForWritten(path, { timeoutMs = 10_000 } = {}) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (existsSync(path)) {
      const text = readFileSync(path, 'utf-8');
      if (text.endsWith('\n')) return text;
    }
    await new Promise(r => setTimeout(r, 25));
  }
  return existsSync(path) ? readFileSync(path, 'utf-8') : null;
}

async function waitForOutcome(mux, pane, { timeoutMs = 10_000 } = {}) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const o = await mux.paneOutcome(pane);
    if (o?.exited) return o;
    await new Promise(r => setTimeout(r, 25));
  }
  return mux.paneOutcome(pane);
}

test('a headless revive spawns a real process and carries the prompt in argv', async () => {
  const rec = seed();
  const mux = createHeadless({ logDir: join(DIR, 'logs'), env: {} });

  const result = await dispatchOne(rec, {
    mux,
    resolveMux: () => mux,
    selfCmd: [SHIM],   // stands in for [node, bin/unsnooze.js]
  });

  assert.equal(result, 'reopen', 'no pane to type into means the reopen path');

  const written = await waitForWritten(RECORD);
  assert.ok(written, 'the revive must actually start a process');

  const argv = written.trim().split('\n');
  assert.deepEqual(argv.slice(0, 3), ['_run', 'claude', '--resume'],
    `revive argv was ${JSON.stringify(argv)}`);
  assert.equal(argv[3], '00000000-0000-4000-8000-000000000042');
  assert.ok(argv[4] && argv[4].length > 0,
    'the resume prompt must ride in argv — headless can never type it');
});

test('the revive output is captured where a user can actually read it', async () => {
  const logDir = join(DIR, 'logs');
  assert.ok(existsSync(logDir), 'headless must create its log dir');
  // Named for the session the revive actually landed in, not the record's
  // muxSession: headless deliberately has no sessionExists(), so reviveTarget()
  // cannot confirm the old session and falls through to RESUME_SESSION_NAME.
  const log = join(logDir, `${RESUME_SESSION_NAME}.log`);
  // The file appears before the child writes to it, so wait for the content,
  // not just the file (a slow CI runner read it empty in between).
  const started = () => existsSync(log) && /agent started/.test(readFileSync(log, 'utf-8'));
  for (let i = 0; i < 100 && !started(); i++) {
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(existsSync(log), `expected a log at ${log}`);
  assert.match(readFileSync(log, 'utf-8'), /agent started/,
    'with no pane to scroll back through, the log is the only record');
});

// #25: every headless Codex revival used to run the TUI form, which exits 1
// before touching the session ("stdin is not a terminal"). The seam that has
// to hold is backendCanType(headless) → codex.resumeArgs(canType: false) →
// argv, through the real resumer.
test('a headless codex revive runs `exec resume`, not the TUI', async () => {
  const record = join(DIR, 'argv-codex.txt');
  const shim = join(DIR, 'fake-codex-launcher.sh');
  writeFileSync(shim, `#!/bin/sh\nprintf '%s\\n' "$@" > "${record}"\n`);
  chmodSync(shim, 0o755);
  const rec = seed({ agent: 'codex', sessionId: '019f56fe-3508-7f10-8bb2-5e1db403916f', detectedVia: 'transcript' });
  const mux = createHeadless({ logDir: join(DIR, 'logs'), env: {} });

  const result = await dispatchOne(rec, { mux, resolveMux: () => mux, selfCmd: [shim] });
  assert.equal(result, 'reopen');
  const written = await waitForWritten(record);
  assert.ok(written, 'the revive must actually start a process');
  const argv = written.trim().split('\n');
  assert.deepEqual(argv.slice(0, 6),
    ['_run', 'codex', 'exec', '--skip-git-repo-check', 'resume', '019f56fe-3508-7f10-8bb2-5e1db403916f'],
    `revive argv was ${JSON.stringify(argv)}`);
  assert.ok(argv[6] && argv[6].length > 0, 'the wake prompt rides in argv');
});

// #25: the launcher died with `spawn codex ENOENT` (exit 127) and verifyOne
// read the empty headless capture as a cleared banner — "verified resumed"
// for a process that lived a few hundred milliseconds. The exit is recorded
// now, and a non-zero one puts the stop back on the ledger with the reason.
test('a headless revive that dies non-zero goes back to stopped with the child\'s own words', async () => {
  const shim = join(DIR, 'dying-launcher.sh');
  writeFileSync(shim, '#!/bin/sh\necho "unsnooze: failed to launch codex: spawn codex ENOENT" >&2\nexit 127\n');
  chmodSync(shim, 0o755);
  const rec = seed({ agent: 'codex', sessionId: '019f56fe-0000-4000-8000-00000000dead', detectedVia: 'transcript' });
  const mux = createHeadless({ logDir: join(DIR, 'logs'), env: {} });

  assert.equal(await dispatchOne(rec, { mux, resolveMux: () => mux, selfCmd: [shim] }), 'reopen');
  let cur = readState().sessions[rec.key];
  assert.equal(cur.status, 'resuming');
  const outcome = await waitForOutcome(mux, cur.pane);
  assert.equal(outcome?.exited, true, `outcome was ${JSON.stringify(outcome)}`);
  assert.equal(outcome.code, 127);
  assert.match(outcome.output, /spawn codex ENOENT/);

  assert.equal(await verifyOne(rec.key, { resolveMux: () => mux }), 'retry');
  cur = readState().sessions[rec.key];
  assert.equal(cur.status, 'stopped', 'a dead launcher is not a resumed session');
  assert.equal(cur.attempts, 1);
  assert.ok(cur.resetAt > Date.now(), 'retried with backoff, not immediately');
  assert.match(cur.lastError, /exit 127/);
  assert.match(cur.lastError, /spawn codex ENOENT/, 'the reason must reach `unsnooze status`');
});

test('a headless revive that ran to completion (exit 0) still verifies as resumed', async () => {
  const shim = join(DIR, 'finishing-launcher.sh');
  writeFileSync(shim, '#!/bin/sh\necho "continuing the task"\nexit 0\n');
  chmodSync(shim, 0o755);
  const rec = seed({ sessionId: '00000000-0000-4000-8000-0000000000ok' });
  const mux = createHeadless({ logDir: join(DIR, 'logs'), env: {} });

  assert.equal(await dispatchOne(rec, { mux, resolveMux: () => mux, selfCmd: [shim] }), 'reopen');
  const cur = readState().sessions[rec.key];
  assert.equal((await waitForOutcome(mux, cur.pane))?.code, 0);
  assert.equal(await verifyOne(rec.key, { resolveMux: () => mux }), 'resumed');
  assert.equal(readState().sessions[rec.key].status, 'resumed');
});

// #49: Codex Desktop's app-server still owns the thread, so every headless
// `exec resume` fails the same way. That is not worth five attempts and a
// vague give-up: fail once, with the reason the user can act on.
test('a codex revive refused because Desktop owns the thread fails at once, with the reason', async () => {
  const shim = join(DIR, 'writer-conflict-launcher.sh');
  writeFileSync(shim, '#!/bin/sh\necho "Error: thread/resume: thread/resume failed: thread 01a1 already has an active writer (code -32600)" >&2\nexit 1\n');
  chmodSync(shim, 0o755);
  const rec = seed({ agent: 'codex', sessionId: '01a12f81-0000-4000-8000-00000000a11e', detectedVia: 'transcript' });
  const mux = createHeadless({ logDir: join(DIR, 'logs'), env: {} });

  assert.equal(await dispatchOne(rec, { mux, resolveMux: () => mux, selfCmd: [shim] }), 'reopen');
  const outcome = await waitForOutcome(mux, readState().sessions[rec.key].pane);
  assert.equal(outcome?.code, 1, `outcome was ${JSON.stringify(outcome)}`);

  assert.equal(await verifyOne(rec.key, { resolveMux: () => mux }), 'held');
  const cur = readState().sessions[rec.key];
  assert.equal(cur.status, 'failed', 'a structural refusal is not retried');
  assert.equal(cur.attempts, 1);
  assert.match(cur.lastError, /open in another Codex process/);
});

// #55: a headless revive gets an ownership record (a pid lease with its birth
// time), so `sessions` can list it and `reap` can close it.
function killGroup(pid) {
  try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
  try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
}

async function waitFor(pred, { timeoutMs = 10_000 } = {}) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await pred()) return true;
    await new Promise(r => setTimeout(r, 25));
  }
  return false;
}

function longRunningShim(name, spawnsLog) {
  const shim = join(DIR, name);
  writeFileSync(shim, `#!/bin/sh\necho spawned >> "${spawnsLog}"\nexec sleep 30\n`);
  chmodSync(shim, 0o755);
  return shim;
}

function spawnCount(path) {
  return existsSync(path) ? readFileSync(path, 'utf-8').split('\n').filter(Boolean).length : 0;
}

test('a headless revive writes a pid lease and shows up in `unsnooze sessions`', async () => {
  const spawns = join(DIR, 'spawns-lease.txt');
  const shim = longRunningShim('long-launcher.sh', spawns);
  const rec = seed({ sessionId: '00000000-0000-4000-8000-00000000lea5' });
  const mux = createHeadless({ logDir: join(DIR, 'logs'), env: {} });
  assert.equal(await dispatchOne(rec, { mux, resolveMux: () => mux, selfCmd: [shim] }), 'reopen');
  const cur = readState().sessions[rec.key];
  const pid = Number(cur.pane.slice('pid:'.length));
  try {
    const lease = readLease(cur, cur.leaseId);
    assert.ok(lease, 'the resumer wrote a lease for the detached revive');
    assert.deepEqual(
      { mux: lease.mux, paneOwner: lease.paneOwner, pane: lease.pane, agent: lease.agent, pid: lease.pid },
      { mux: 'headless', paneOwner: null, pane: cur.pane, agent: 'claude', pid });
    assert.ok(lease.pidBirth, 'with the birth time that exposes a recycled pid');

    const owned = await listOwnedSessions({ muxNames: ['headless'], getMux: () => mux });
    const row = owned.find(s => s.panes.includes(cur.pane));
    assert.ok(row, `listed: ${JSON.stringify(owned)}`);
    assert.equal(row.records[0].key, rec.key);
  } finally {
    killGroup(pid);
  }
});

// The behaviour change that comes with ownership: a stop recorded against a
// revive that is still running is held as busy instead of starting a second
// copy of the same conversation beside it.
test('a stop on a still-running owned headless revive is busy — no second copy', async () => {
  const spawns = join(DIR, 'spawns-busy.txt');
  const shim = longRunningShim('long-launcher-2.sh', spawns);
  const rec = seed({ sessionId: '00000000-0000-4000-8000-00000000b005' });
  const mux = createHeadless({ logDir: join(DIR, 'logs'), env: {} });
  assert.equal(await dispatchOne(rec, { mux, resolveMux: () => mux, selfCmd: [shim] }), 'reopen');
  assert.ok(await waitFor(() => spawnCount(spawns) === 1));
  let cur = readState().sessions[rec.key];
  const pid = Number(cur.pane.slice('pid:'.length));
  try {
    // The verify pass sends a revive back to 'stopped' keeping its pane.
    const { updateState } = await import('../src/state.js');
    updateState(state => {
      Object.assign(state.sessions[rec.key], { status: 'stopped', resetAt: Date.now() - 1000, resumeEpisodeAt: null });
      return state;
    });
    cur = readState().sessions[rec.key];
    assert.equal(await dispatchOne(cur, { mux, resolveMux: () => mux, selfCmd: [shim] }), 'busy');
    await new Promise(r => setTimeout(r, 200));
    assert.equal(spawnCount(spawns), 1, 'nothing new was started');
    assert.equal(readState().sessions[rec.key].status, 'stopped');

    // A recycled pid (same number, different birth) is not ours: reopen as before.
    writeLease({ ...readLease(cur, cur.leaseId), pidBirth: 'Thu Jan  1 00:00:00 1970' });
    const again = await dispatchOne(readState().sessions[rec.key], { mux, resolveMux: () => mux, selfCmd: [shim] });
    assert.equal(again, 'reopen');
    assert.ok(await waitFor(() => spawnCount(spawns) === 2));
    killGroup(Number(readState().sessions[rec.key].pane.slice('pid:'.length)));
  } finally {
    killGroup(pid);
  }
});

test('a dead headless revive is not busy: the next stop reopens', async () => {
  const shim = join(DIR, 'quick-launcher.sh');
  writeFileSync(shim, '#!/bin/sh\nexit 0\n');
  chmodSync(shim, 0o755);
  const rec = seed({ sessionId: '00000000-0000-4000-8000-00000000dea0' });
  const mux = createHeadless({ logDir: join(DIR, 'logs'), env: {} });
  assert.equal(await dispatchOne(rec, { mux, resolveMux: () => mux, selfCmd: [shim] }), 'reopen');
  const cur = readState().sessions[rec.key];
  assert.equal((await waitForOutcome(mux, cur.pane))?.exited, true);
  const { updateState } = await import('../src/state.js');
  updateState(state => {
    Object.assign(state.sessions[rec.key], { status: 'stopped', resetAt: Date.now() - 1000, resumeEpisodeAt: null });
    return state;
  });
  assert.equal(await dispatchOne(readState().sessions[rec.key], { mux, resolveMux: () => mux, selfCmd: [shim] }), 'reopen');
});

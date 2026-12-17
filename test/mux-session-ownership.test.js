// `reap` deletes multiplexer sessions. Until now the only thing standing
// between a user's session and deletion was its name: anything matching
// `unsnooze` / `unsnooze-N` was assumed to be ours.
//
// Users name sessions too. On tmux and zellij the damage was bounded (a
// session has to be empty or exited to qualify), but herdr keeps stopped
// sessions listed forever, so a user's own stopped `unsnooze-9` — a real
// reproduction from review — was stopped and deleted on sight.
//
// Deletion now requires evidence: a record written when we created the
// session, or a live state record still pointing at it.

import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIR = mkdtempSync(join(tmpdir(), 'unsnooze-mux-own-'));
process.env.UNSNOOZE_STATE_DIR = DIR;
process.env.UNSNOOZE_NOTIFICATIONS = 'off';

const { reap, listOwnedSessions } = await import('../src/reap.js');
const { writeLease, readLease, processBirth } = await import('../src/lease.js');
const { createHeadless } = await import('../src/multiplexers/headless.js');
const { recordOwnedSession, ownsSession, forgetSession } = await import('../src/mux-sessions.js');
const { readState, updateState, upsertSession } = await import('../src/state.js');

after(() => rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

beforeEach(() => {
  updateState(state => { state.sessions = {}; return state; });
});

// A backend holding one stopped session with an unsnooze-shaped name.
function fakeMux(deleted, name = 'unsnooze-9') {
  const mux = {
    name: 'tmux',
    available: () => true,
    listSessions: async () => [{ name, exited: true }],
    listSessionPanes: async () => [],
    deleteSession: async session => { deleted.push(session); },
    bind: () => mux,
  };
  return mux;
}

test('a session with an unsnooze-shaped name is NOT deleted without evidence', async () => {
  const deleted = [];
  const mux = fakeMux(deleted);
  const result = await reap({
    yes: true, muxNames: ['tmux'], getMux: () => mux, resolveMux: () => mux,
  });
  assert.deepEqual(deleted, [], 'a name is not proof of ownership');
  const skipped = result.actions.find(a => a.kind === 'skip-unowned-session');
  assert.ok(skipped, 'the refusal is reported, not silent');
  assert.equal(skipped.name, 'unsnooze-9');
  assert.match(skipped.reason, /no record/);
});

test('the same session IS deleted once there is a record that we created it', async () => {
  const deleted = [];
  const mux = fakeMux(deleted);
  recordOwnedSession({ mux: 'tmux', name: 'unsnooze-9' });
  await reap({ yes: true, muxNames: ['tmux'], getMux: () => mux, resolveMux: () => mux });
  assert.deepEqual(deleted, ['unsnooze-9'], 'evidence unlocks the cleanup');
  assert.equal(ownsSession('tmux', 'unsnooze-9'), false, 'and the spent record is cleaned up');
});

test('a session we recorded creating IS deleted, and the record is cleaned up', async () => {
  recordOwnedSession({ mux: 'tmux', name: 'unsnooze-9' });
  assert.equal(ownsSession('tmux', 'unsnooze-9'), true);
  forgetSession('tmux', 'unsnooze-9');
  assert.equal(ownsSession('tmux', 'unsnooze-9'), false, 'forget removes the evidence');
});

test('the ownership record survives a round trip and is scoped per backend', () => {
  recordOwnedSession({ mux: 'herdr', name: 'unsnooze' });
  assert.equal(ownsSession('herdr', 'unsnooze'), true);
  assert.equal(ownsSession('tmux', 'unsnooze'), false, 'same name, different backend, different session');
  assert.equal(ownsSession('herdr', 'unsnooze-2'), false);
  forgetSession('herdr', 'unsnooze');
});

test('a missing or unreadable record reads as "not ours", never as ours', () => {
  assert.equal(ownsSession('herdr', 'never-created'), false);
  assert.equal(ownsSession(undefined, undefined), false);
  assert.equal(recordOwnedSession({ mux: 'herdr' }), null, 'a nameless session cannot be recorded');
});

test('a live state record naming the session counts as evidence', async () => {
  upsertSession({
    sessionId: 'own-1', cwd: '/tmp', pane: '%1', mux: 'tmux', paneOwner: null,
    muxSession: 'unsnooze-9', status: 'resumed', limitType: '5h', detectedVia: 'hook',
    detectedAt: Date.now(), resetAt: Date.now(), resetSource: 'absolute',
    attempts: 0, lastAttemptAt: Date.now(), lastError: null,
  });
  const claimed = Object.values(readState().sessions)
    .some(rec => rec.mux === 'tmux' && rec.muxSession === 'unsnooze-9');
  assert.equal(claimed, true, 'the state record is the second form of evidence reap accepts');
});

// #55 visibility: `sessions` says whether anyone is looking at a session.
function sessionsMux(rows, panesBySession = {}) {
  const mux = {
    name: 'tmux',
    available: () => true,
    listSessions: async () => rows,
    listSessionPanes: async name => panesBySession[name] || [],
    bind: () => mux,
  };
  return mux;
}

test('listOwnedSessions passes the client count through and flags detached sessions', async () => {
  const mux = sessionsMux([
    { name: 'unsnooze', exited: false, attached: 1 },
    { name: 'unsnooze-2', exited: false, attached: 0 },
    { name: 'unsnooze-3', exited: false, attached: 0 },
    { name: 'main', exited: false, attached: 0 },
  ], { unsnooze: ['%1'], 'unsnooze-2': ['%4'] });
  const owned = await listOwnedSessions({ muxNames: ['tmux'], getMux: () => mux });
  const by = Object.fromEntries(owned.map(s => [s.name, s]));
  assert.deepEqual(Object.keys(by), ['unsnooze', 'unsnooze-2', 'unsnooze-3'], 'user sessions stay out');
  assert.equal(by.unsnooze.attached, 1);
  assert.equal(by.unsnooze.detached, false);
  assert.equal(by['unsnooze-2'].attached, 0);
  assert.equal(by['unsnooze-2'].detached, true, 'alive, has panes, nobody attached');
  assert.equal(by['unsnooze-3'].detached, false, 'no panes: nothing is running unseen');
});

test('listOwnedSessions reports attached: null where the backend cannot count clients', async () => {
  const mux = sessionsMux([{ name: 'unsnooze', exited: false }], { unsnooze: ['3'] });
  const [row] = await listOwnedSessions({ muxNames: ['zellij'], getMux: () => mux });
  assert.equal(row.attached, null);
  assert.equal(row.detached, false, 'unknown is never reported as detached');
});

// Headless revives: no session registry, so state + a pid lease stand in.
const unixTest = process.platform === 'win32'
  ? (name, fn) => test(name, { skip: 'unix-only harness (sleep child)' }, fn)
  : test;

function headlessRecord(pid, overrides = {}) {
  const state = upsertSession({
    sessionId: `hl-${pid}`, cwd: '/tmp', pane: `pid:${pid}`, mux: 'headless', paneOwner: null,
    muxSession: 'unsnooze-resumed', agent: 'codex', leaseId: `lease-${pid}`,
    status: 'resumed', limitType: '5h', detectedVia: 'transcript',
    detectedAt: Date.now() - 30 * 86_400_000, resetAt: Date.now(), resetSource: 'absolute',
    attempts: 0, lastAttemptAt: Date.now() - 30 * 86_400_000, lastError: null,
    ...overrides,
  });
  return Object.values(state.sessions).find(r => r.sessionId === `hl-${pid}`);
}

function headlessLease(rec, pid, pidBirth = processBirth(pid)) {
  return writeLease({
    leaseId: rec.leaseId, mux: 'headless', paneOwner: null, pane: rec.pane,
    agent: rec.agent, pid, pidBirth,
  });
}

unixTest('a live headless revive with a matching lease is listed by sessions', async () => {
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  try {
    const rec = headlessRecord(child.pid);
    headlessLease(rec, child.pid);
    const mux = createHeadless({ logDir: join(DIR, 'hl-logs'), env: {} });
    const owned = await listOwnedSessions({ muxNames: ['headless'], getMux: () => mux });
    assert.equal(owned.length, 1);
    assert.equal(owned[0].mux, 'headless');
    assert.equal(owned[0].name, 'unsnooze-resumed');
    assert.deepEqual(owned[0].panes, [`pid:${child.pid}`]);
    assert.equal(owned[0].records[0].key, rec.key);
    assert.equal(owned[0].attached, null);
    assert.equal(owned[0].detached, false);
    assert.equal(owned[0].attach, null, 'there is nothing to attach to');
  } finally {
    child.kill('SIGKILL');
  }
});

unixTest('a headless record whose pid was recycled (birth mismatch) is not listed', async () => {
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  try {
    const rec = headlessRecord(child.pid);
    headlessLease(rec, child.pid, 'Thu Jan  1 00:00:00 1970');
    const mux = createHeadless({ logDir: join(DIR, 'hl-logs'), env: {} });
    const owned = await listOwnedSessions({ muxNames: ['headless'], getMux: () => mux });
    assert.deepEqual(owned, []);
  } finally {
    child.kill('SIGKILL');
  }
});

test('a headless record with no lease (pre-1.22 revive) is not listed', async () => {
  headlessRecord(process.pid, { leaseId: null });
  const mux = createHeadless({ logDir: join(DIR, 'hl-logs'), env: {} });
  assert.deepEqual(await listOwnedSessions({ muxNames: ['headless'], getMux: () => mux }), []);
});

unixTest('reap closes an idle headless revive by killing its process group, and drops its lease', async () => {
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  try {
    const rec = headlessRecord(child.pid);
    headlessLease(rec, child.pid);
    const killed = [];
    const mux = createHeadless({ logDir: join(DIR, 'hl-logs'), env: {}, kill: pid => killed.push(pid) });

    const dry = await reap({ muxNames: [], resolveMux: () => mux });
    assert.ok(dry.actions.some(a => a.kind === 'close-pane' && a.pane === rec.pane), 'dry-run names it');
    assert.deepEqual(killed, [], 'dry-run touches nothing');

    await reap({ yes: true, muxNames: [], resolveMux: () => mux });
    assert.deepEqual(killed, [child.pid], 'closePane signals the revive (its group, see #64)');
    assert.equal(readState().sessions[rec.key], undefined);
    assert.equal(readLease(rec, rec.leaseId), null, 'the resumer-written lease goes with it');
  } finally {
    child.kill('SIGKILL');
  }
});

test('reap drops a dead headless revive and its lease', async () => {
  // A pid that cannot be running: far above any real pid_max.
  const rec = headlessRecord(2 ** 30);
  headlessLease(rec, 2 ** 30, null);
  const mux = createHeadless({ logDir: join(DIR, 'hl-logs'), env: {}, kill: () => assert.fail('nothing to kill') });
  const result = await reap({ yes: true, muxNames: [], resolveMux: () => mux });
  assert.ok(result.actions.some(a => a.kind === 'drop-record' && a.key === rec.key));
  assert.equal(readLease(rec, rec.leaseId), null);
});

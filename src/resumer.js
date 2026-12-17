// Resumer daemon (`unsnooze _resumer`) — SINGLETON. Watches state.json for stopped
// sessions, polls wall-clock against the earliest resetAt (interval polling,
// never one long setTimeout — survives laptop sleep; a wake past the target
// fires on the next tick), then re-opens/continues every due session.
// Exits when no non-terminal records remain; the next limit event respawns it.

import { writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { getMultiplexer, backendCanType } from './multiplexer.js';
import {
  RESUMER_LOCK, POLL_INTERVAL_MS, STAGGER_MS, VERIFY_DELAY_MS, HEADLESS_SETTLE_MS, ensureStateDir,
  BUSY_DEFER_MS, MAX_BUSY_DEFERS, MAX_RESUME_ATTEMPTS, READY_TIMEOUT_MS,
  CAPTURE_LINES, PANE_SCAN_LINES, RESUME_SESSION_NAME,
  RESET_MARGIN_MS, FALLBACK_RESET_MS, PROBE_INTERVAL_MS, PROBE_MAX_MS,
} from './config.js';
import { detectLimit, detectAgentLimit, isBusy, modelRemedy } from './patterns.js';
import { getAgent } from './agents/index.js';
import { pendingCodexPrompt } from './agents/codex.js';
import { parseResetTime, resetAtMs, nextProbeDelayMs } from './time-parser.js';
import {
  readState, updateState, setStatus, dueSessions, activeStopped,
  prune, sweepRecords, markStaleAbandoned,
} from './state.js';
import { approxTokens, hasClaudeParentUsageAfter } from './sessions.js';
import { latestRateLimitFromTranscript } from './watchers/claude.js';
import { getConfig, resolveResumeMessage, resolveResumeExtraArgs } from './settings.js';
import { workspaceFingerprint, workspaceChanged, describeChange } from './workspace.js';
import { notify } from './notify.js';
import { UNSNOOZE_BIN, spawnDetached, pidAlive } from './spawn.js';
import { restartOnVersionSkew, hasVersionSkew, PKG_VERSION } from './update-check.js';
import { makeLogger } from './logger.js';
import {
  createLeaseId, leaseMatches, paneOwnedByRecord, writeLease, processBirth,
} from './lease.js';
import { parsePidAddress } from './multiplexers/headless.js';
import { autoReapIfEnabled, attachHint } from './reap.js';
import { tickUsageWarnings } from './usage.js';

const log = makeLogger('resumer');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const MAX_VERIFY_RETRIES = 3;
const ctxOf = rec => ({ mux: rec.mux, pane: rec.pane, paneOwner: rec.paneOwner });

// Is the lock-holder pid actually an unsnooze resumer? Pids get recycled: a
// lock naming a live-but-unrelated program would otherwise be honored forever
// and stops would never dispatch. Lock acquirers are only ever `_resumer` or
// `daemon` processes, so require both tokens — a bare /unsnooze/ substring
// would let any process that merely mentions the name squat the lock.
// No evidence (empty/failed ps) → true: never steal on doubt.
export function looksLikeResumerCommand(cmd) {
  const c = String(cmd || '').trim();
  if (c === '') return true;
  return /unsnooze/i.test(c) && /(?:^|\s)(?:_resumer|daemon)(?:\s|$)/.test(c);
}

function defaultIsResumer(pid) {
  try {
    const r = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf-8' });
    if (r.error || r.status !== 0) return true;
    return looksLikeResumerCommand(r.stdout);
  } catch {
    return true;
  }
}

// Atomic acquire: `wx` create wins or loses the race outright — no
// read-check-write window. A held lock is honored only when its pid is alive
// AND looks like a resumer; stale/garbage/recycled locks are replaced.
export function acquireSingleton({ isResumer = defaultIsResumer } = {}) {
  ensureStateDir();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(RESUMER_LOCK, String(process.pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch { /* lock exists — inspect the holder below */ }
    let pid = NaN;
    try { pid = parseInt(readFileSync(RESUMER_LOCK, 'utf-8'), 10); }
    catch { /* vanished between wx and read — retry the create */ }
    if (pid === process.pid) return true;   // we already hold it
    if (Number.isFinite(pid) && pidAlive(pid) && isResumer(pid)) return false;
    try { unlinkSync(RESUMER_LOCK); } catch { /* raced with another cleaner */ }
  }
  return false;   // lost the post-cleanup race to another acquirer
}

export function releaseSingleton() {
  try {
    const pid = parseInt(readFileSync(RESUMER_LOCK, 'utf-8'), 10);
    if (pid === process.pid) unlinkSync(RESUMER_LOCK);
  } catch { /* already gone */ }
}

// Exponential backoff between failed resume attempts: 1m, 2m, 4m, 8m … capped
// at 30m. Without it, a due record whose resetAt already passed retries every
// poll tick and burns all MAX_RESUME_ATTEMPTS in ~2 minutes (observed).
// A transient hook-spawned resumer keeps holding the singleton lock through
// the backoff window — intentional, and consistent with it holding the lock
// through a multi-hour reset wait (the daemon politely waits either way).
export function retryBackoffMs(attempts, { baseMs = 60_000, maxMs = 1_800_000 } = {}) {
  return Math.min(baseMs * 2 ** Math.max(0, attempts - 1), maxMs);
}

// Waiting behind a legitimately-held lock is normal (a transient hook-spawned
// resumer riding out a long reset); logging it every 30s tick for hours is
// not. First tick, then every 30th (~15 min).
export function shouldLogLockWait(n) {
  return n === 1 || n % 30 === 0;
}

// Due sessions that are actually allowed to dispatch: everything when
// autoResume is on; only explicitly `resume-now`-marked (manual) records when
// it's off. Stops stay tracked either way.
export function dueForDispatch(now = Date.now()) {
  const auto = getConfig('autoResume');
  // workspaceHold: guarded sessions wait for an explicit resume-now (manual).
  return dueSessions(now).filter(s => (auto || s.manual) && (!s.workspaceHold || s.manual));
}

function selfCommand() {
  return process.env.UNSNOOZE_SELF
    ? [process.env.UNSNOOZE_SELF]
    : [process.execPath, UNSNOOZE_BIN];
}

export function resolveRecordMux(rec) {
  return getMultiplexer(rec.mux, { owner: rec.paneOwner });
}

// The user's resumeExtraArgs, placed where the adapter's command parses them:
// appended, unless the adapter names an index (codex's `exec resume` takes
// its options after `exec`, not after the prompt).
function withResumeExtraArgs(resume, agentId) {
  const extra = resolveResumeExtraArgs(agentId);
  const at = Number.isInteger(resume.extraArgsAt) ? resume.extraArgsAt : resume.args.length;
  return [...resume.args.slice(0, at), ...extra, ...resume.args.slice(at)];
}

const stopEpisodeAt = rec => rec?.bannerAt ?? rec?.detectedAt;

// An adapter that cannot resume a record says so with { refuse: reason }. A
// throw is treated the same way: dispatch runs inside the resumer loop, and an
// exception there would stop every agent's resumes, not just this record's.
function resolveResumeArgs(agent, rec, message, mux) {
  try {
    return agent.resumeArgs(rec.sessionId, message, { canType: backendCanType(mux), cwd: rec.cwd });
  } catch (err) {
    return { refuse: `${agent.id} cannot build resume arguments: ${err.message}` };
  }
}

// Newer non-error parent-context Claude usage proves that a user/provider retry
// already made progress after this stop. Banner absence alone does not.
function agentProgressedAfterStop(rec, agent) {
  const cutoff = stopEpisodeAt(rec);
  return agent.hasProgressAfter ? agent.hasProgressAfter(rec, cutoff) === true
    : agent.id === 'claude' && hasClaudeParentUsageAfter(rec, cutoff);
}

// Compare-and-set for one stop episode, with an applied result for callers
// that must suppress stale logs, notifications, or follow-up actions.
function transitionStopEpisode(rec, status, extra = {}, {
  expect = ['stopped', 'resuming'],
} = {}) {
  const cutoff = stopEpisodeAt(rec);
  let applied = false;
  updateState(state => {
    const current = state.sessions[rec.key];
    if (!current || !expect.includes(current.status)
      || stopEpisodeAt(current) !== cutoff) return state;
    Object.assign(current, extra, { status });
    if (status !== 'resuming') current.resumeEpisodeAt = null;
    applied = true;
    return state;
  });
  return applied;
}

// Reconcile durable progress without letting a stale snapshot clear a newer
// stop episode. A false return means no progress was observed; true means this
// dispatch must stop, whether the transition applied or the snapshot went stale.
function finishIfAgentProgressed(rec, agent) {
  if (!agentProgressedAfterStop(rec, agent)) return false;
  const cutoff = stopEpisodeAt(rec);
  let applied = false;
  updateState(state => {
    const current = state.sessions[rec.key];
    if (current?.status === 'stopped'
      && stopEpisodeAt(current) === cutoff) {
      Object.assign(current, {
        status: 'resumed', lastAttemptAt: Date.now(), bannerCleared: true,
        lastError: null, verifyRetries: 0, resumeEpisodeAt: null,
        // Something other than unsnooze got this session moving: the user, or
        // (since 2026-08-14) Claude's own auto-continue, which resumes a
        // five_hour stop in-process when the window resets. Recording who did
        // it keeps `unsnooze status` honest — a session that woke itself
        // otherwise looks exactly like one unsnooze woke, and the difference is
        // the whole reason unsnooze is not double-resuming anything.
        resumedBy: 'native',
      });
      applied = true;
    }
    return state;
  });
  log(applied
    ? `${rec.key}: newer non-error parent-context usage recorded — no wake sent`
    : `${rec.key}: stop episode changed during progress check — stale dispatch skipped`);
  return true;
}

function samePaneTarget(a, b) {
  return !!(a?.pane && b?.pane
    && a.mux === b.mux && a.paneOwner === b.paneOwner && a.pane === b.pane
    && a.agent === b.agent && a.cwd === b.cwd
    // A different non-null lease is a different pane generation. Missing
    // legacy leases only coalesce with each other; they cannot overrule a
    // record whose current generation is demonstrable.
    && (a.leaseId ?? null) === (b.leaseId ?? null));
}

function newerStop(a, b) {
  const aCutoff = stopEpisodeAt(a) ?? 0;
  const bCutoff = stopEpisodeAt(b) ?? 0;
  if (aCutoff !== bCutoff) return aCutoff > bCutoff ? a : b;
  if ((a.detectedAt ?? 0) !== (b.detectedAt ?? 0)) {
    return (a.detectedAt ?? 0) > (b.detectedAt ?? 0) ? a : b;
  }
  if (!!a.sessionId !== !!b.sessionId) return a.sessionId ? a : b;
  return String(a.key).localeCompare(String(b.key)) >= 0 ? a : b;
}

function paneStopOwner(rec, state = readState()) {
  if (!rec?.pane) return rec;
  const contenders = Object.values(state.sessions).filter(s =>
    ['stopped', 'resuming'].includes(s.status) && samePaneTarget(s, rec));
  return contenders.reduce((latest, candidate) => newerStop(latest, candidate), rec);
}

// Atomically own this exact stop before the irreversible pane/window action.
// One live pane can accept one wake. Legacy/subagent detections outside the
// short ingest-dedupe window are therefore collapsed here: the newest active
// stop owns the target and older active records become explicit history.
function claimStopForResume(rec, pendingPrompt = null) {
  const cutoff = stopEpisodeAt(rec);
  let claimed = false;
  updateState(state => {
    const current = state.sessions[rec.key];
    if (current?.status !== 'stopped'
      || stopEpisodeAt(current) !== cutoff) return state;

    const contenders = current.pane
      ? Object.values(state.sessions).filter(s => ['stopped', 'resuming'].includes(s.status)
        && samePaneTarget(s, current))
      : [current];
    const owner = paneStopOwner(current, state);
    const now = Date.now();
    for (const candidate of contenders) {
      if (candidate.key === owner.key) continue;
      Object.assign(candidate, {
        status: 'cancelled', lastAttemptAt: now, verifyRetries: 0,
        resumeEpisodeAt: null,
        lastError: `superseded by newer stop ${owner.key} on the same pane`,
      });
    }
    if (owner.key === current.key && current.status === 'stopped') {
      Object.assign(current, {
        status: 'resuming', lastAttemptAt: now, lastError: null, verifyRetries: 0,
        resumeEpisodeAt: cutoff,
        // The counterpart to finishIfAgentProgressed's 'native': this is the
        // single point where unsnooze takes ownership of a stop, whether the
        // wake is typed, driven through the menu, or reopened.
        resumedBy: 'unsnooze',
        pendingPrompt, submitRetries: 0,
      });
      claimed = true;
    }
    return state;
  });
  return claimed;
}

// Join the session the pane lived in only if it is still alive; otherwise the
// daemon gets its own session. It must never CREATE the launcher's base name.
export async function reviveTarget(mux, rec) {
  const named = rec.muxSession ?? rec.tmuxSession;
  if (named && typeof mux.sessionExists === 'function') {
    try {
      if (await mux.sessionExists(named)) return named;
    } catch { /* fall through to resume session */ }
  }
  return RESUME_SESSION_NAME;
}

function reopenEnv(rec, leaseId, target) {
  const env = { ...(rec.env || {}) };
  env.UNSNOOZE_MUX = rec.mux;
  // tmux pane ids are server-global — paneOwner is always null there. Only
  // zellij and herdr need UNSNOOZE_PANE_OWNER so bind() can address the right session.
  if (rec.mux === 'zellij' || rec.mux === 'herdr') {
    env.UNSNOOZE_PANE_OWNER = target || rec.paneOwner || rec.muxSession || '';
  }
  // herdr-core addresses terminals per server, and its owner is that server's
  // socket — never a session name, which hc would read as no server at all.
  if (rec.mux === 'hc') env.UNSNOOZE_PANE_OWNER = rec.paneOwner || '';
  env.UNSNOOZE_LEASE_ID = leaseId;
  return env;
}

async function driveMenu(mux, pane, agent, text) {
  const steps = agent.menu.stepsToWait(text, PANE_SCAN_LINES);
  if (steps === null) return false;
  const key = steps > 0 ? 'Down' : 'Up';
  for (let i = 0; i < Math.abs(steps); i++) await mux.sendKey(pane, key);
  await mux.sendKey(pane, 'Enter');
  return true;
}

// §4: when a fallback record is due, re-capture the pane (or transcript) and
// either resume (banner gone) or reschedule the next probe with backoff.
// Returns null when the caller should proceed with a normal dispatch.
export async function probeFallback(rec, {
  mux = resolveRecordMux(rec),
  now = Date.now(),
} = {}) {
  if (rec.resetSource !== 'fallback' || rec.manual) return null;
  const key = rec.key;
  const agent = getAgent(rec.agent);
  let stillLimited = null;
  let resetLine = null;
  let bannerAt = rec.bannerAt ?? null;

  // Prefer a fresh transcript entry when available (claude).
  const fromTx = agent.id === 'claude' ? latestRateLimitFromTranscript(rec.cwd, rec.sessionId, {
    now, claudeDir: rec.env?.CLAUDE_CONFIG_DIR,
  }) : null;
  if (fromTx) {
    stillLimited = true;
    resetLine = fromTx.resetLine;
    bannerAt = fromTx.timestampMs;
  } else if (rec.pane && await mux.paneAlive(rec.pane)) {
    let text;
    try { text = await mux.capturePane(rec.pane, CAPTURE_LINES); }
    catch (err) {
      log(`${key}: probe capture failed: ${err.message}`);
      return rescheduleProbe(rec, now);
    }
    const d = detectAgentLimit(text, PANE_SCAN_LINES, agent, rec);
    const menu = !!(agent.menu && agent.menu.isPrompt(text, PANE_SCAN_LINES));
    stillLimited = d.hit || menu;
    resetLine = d.hit ? d.resetLine : null;
    bannerAt = d.bannerAt ?? bannerAt;
  } else {
    // No live signal — treat as still unknown and probe again (or give up
    // at the hard ceiling and let reopen try).
    return rescheduleProbe(rec, now);
  }

  if (!stillLimited) {
    // Banner cleared — proceed with a normal wake.
    log(`${key}: probe found banner cleared — resuming`);
    return null;
  }

  // Banner still present. If it now parses to a real time, upgrade off fallback.
  if (resetLine) {
    const { at, source } = resetAtMs(parseResetTime(resetLine), {
      marginMs: RESET_MARGIN_MS,
      fallbackMs: PROBE_INTERVAL_MS,
      now: new Date(now),
      bannerAt,
    });
    if (source !== 'fallback') {
      const applied = transitionStopEpisode(rec, 'stopped', {
        resetAt: at, resetSource: source, bannerAt,
        lastError: 'limit still active (probe upgraded estimate)',
        probeCount: 0,
      }, { expect: ['stopped'] });
      if (!applied) return 'stale';
      log(`${key}: probe upgraded fallback→${source}, rescheduled to ${new Date(at).toISOString()}`);
      return 'probe';
    }
  }

  return rescheduleProbe(rec, now);
}

function rescheduleProbe(rec, now = Date.now()) {
  const key = rec.key;
  const probeCount = rec.probeCount || 0;
  const detectedAt = rec.detectedAt || now;
  const ceiling = detectedAt + FALLBACK_RESET_MS + RESET_MARGIN_MS;
  // Past the hard ceiling: schedule a final attempt at the ceiling (or now
  // if already past) and stop tagging as endless probes — reopen path runs.
  if (now >= ceiling) {
    // A model limit is lifted by a human choice (switch models, add credits),
    // never by waiting it out. Typing a wake into it would hit the same wall,
    // so make the stall a visible terminal state instead of a futile resume.
    if (rec.limitType === 'model') {
      // The agent's own remedy: `unsnooze status` shows this line, and
      // Claude's slash commands mean nothing to a Codex workspace wall.
      const remedy = modelRemedy(getAgent(rec.agent));
      setStatus(key, 'failed', {
        lastError: `model limit still active — ${remedy}`,
        probeCount: probeCount + 1,
      }, { expect: ['stopped'] });
      log(`${key}: model limit still active at probe ceiling — needs a human`);
      notify('unsnooze: model limit needs you ⚠️',
        `${rec.cwd}: still limited after probing — ${remedy}`,
        { context: ctxOf(rec), priority: 4 });
      return 'held';
    }
    const applied = transitionStopEpisode(rec, 'stopped', {
      resetAt: now,
      resetSource: 'fallback',
      lastError: 'probe ceiling reached — attempting resume',
      probeCount: probeCount + 1,
    }, { expect: ['stopped'] });
    if (!applied) return 'stale';
    log(`${key}: probe ceiling reached — attempting resume`);
    return null;   // proceed with dispatch
  }
  const delay = nextProbeDelayMs(probeCount, {
    intervalMs: PROBE_INTERVAL_MS, maxMs: PROBE_MAX_MS,
  });
  let nextAt = now + delay + RESET_MARGIN_MS;
  if (nextAt > ceiling) nextAt = ceiling;
  const applied = transitionStopEpisode(rec, 'stopped', {
    resetAt: nextAt,
    resetSource: 'fallback',
    lastError: 'limit still active — probing',
    probeCount: probeCount + 1,
  }, { expect: ['stopped'] });
  if (!applied) return 'stale';
  log(`${key}: probe #${probeCount + 1} rescheduled to ${new Date(nextAt).toISOString()}`);
  return 'probe';
}

// --- shared decision core (dispatchOne acts on it, planFor narrates it) -----
// These helpers are DECISION-ONLY: no state writes, no notifications, no
// keystrokes. `unsnooze preview` reuses them verbatim, so the dry-run cannot
// drift from what dispatch actually does.

// Workspace guard: returns the (possibly suffixed) message, or a hold.
export function evaluateWorkspaceGuard(rec, message, { fingerprint = workspaceFingerprint } = {}) {
  const mode = getConfig('workspaceGuard');
  if (!rec.workspace || mode === 'off' || rec.manual) return { message, hold: null, informed: null };
  const change = workspaceChanged(rec, fingerprint(rec.cwd));
  if (!change) return { message, hold: null, informed: null };
  const desc = describeChange(change);
  if (mode === 'pause') return { message, hold: { reason: `workspace changed (${desc})`, desc }, informed: null };
  return {
    message: message + `\n\nHeads up: this workspace changed while the session was stopped (${desc}). Re-read the current state of the repo before continuing.`,
    hold: null,
    informed: desc,
  };
}

// Context-size guard: returns a hold, an inform note, or neither.
export function evaluateContextGuard(rec, agent, { contextTokens = null } = {}) {
  const mode = getConfig('contextGuard');
  if (mode === 'off' || rec.manual) return { hold: null, note: null, tokens: null };
  const estimate = contextTokens
    ?? (typeof agent.contextTokens === 'function' ? r => agent.contextTokens(r) : null);
  let tokens = null;
  try { tokens = estimate ? estimate(rec) : null; } catch { tokens = null; }
  if (tokens == null || tokens < getConfig('contextGuardTokens')) return { hold: null, note: null, tokens };
  const size = approxTokens(tokens);
  if (mode === 'pause') return { hold: { reason: `context ${size} tokens`, size }, note: null, tokens };
  return {
    hold: null,
    note: `${rec.cwd}: waking a ${size}-token session — its full context is re-read at full (uncached) price`,
    tokens,
  };
}

// Read-only live-pane classification: liveness, busy/menu/idle content, and
// the identity/liveness ownership triad. Never sends anything.
export async function assessPane(rec, agent, { mux, matchesLease = leaseMatches } = {}) {
  if (!rec.pane) return { alive: false };
  let alive = false;
  try { alive = await mux.paneAlive(rec.pane); } catch { alive = false; }
  if (!alive) return { alive: false };
  let text;
  try { text = await mux.capturePane(rec.pane, CAPTURE_LINES); }
  catch (err) { return { alive: true, captureError: err.message }; }
  const busy = isBusy(text, agent.patterns.busyPatterns) || !!agent.isBusy?.(text, rec);
  const d = detectAgentLimit(text, PANE_SCAN_LINES, agent, rec);
  const menu = !!(agent.menu && agent.menu.isPrompt(text, PANE_SCAN_LINES));
  let cmd = null;
  try { cmd = await mux.paneCurrentCommand?.(rec.pane); }
  catch (err) { log(`${rec.key}: pane command lookup failed: ${err.message}`); }
  const contentOwned = menu || d.hit || agent.patterns.idleRegex.test(text);
  // Two independent questions, both required before touching the pane:
  //   identity — is this pane still OURS? (stamp/lease; false VETOES)
  //   liveness — is our agent still RUNNING in it? (lease pid+birth, or the
  //     foreground command; the stamp alone never counts — it outlives the
  //     agent and the pane may now be the user's shell.)
  // A backend that can tell (herdr-core) vetoes a pane the conversation's
  // own running process is not in: the stop was attributed to it by an
  // inherited variable, and its agent is some other conversation.
  let heldElsewhere = false;
  if (typeof mux.paneHoldsSession === 'function') {
    try {
      heldElsewhere = await mux.paneHoldsSession(rec.pane, rec.sessionId,
        { claudeDir: rec.env?.CLAUDE_CONFIG_DIR || null }) === false;
    } catch { /* cannot tell — the checks below decide */ }
  }
  const identity = heldElsewhere ? false : await paneOwnedByRecord(rec, { mux, matchesLease });
  const leased = await matchesLease(rec, { mux });
  const owned = identity !== false && (leased || agent.isForegroundCommand(cmd));
  const authorized = owned && contentOwned;
  return { alive: true, text, busy, d, menu, cmd, contentOwned, identity, leased, owned, authorized, heldElsewhere };
}

// Dry-run: what WOULD dispatch do with this record right now, and why.
// Read-only pane captures only — never mutates state, types, or opens panes.
export async function planFor(rec, {
  mux = resolveRecordMux(rec), matchesLease = leaseMatches,
  fingerprint = workspaceFingerprint, contextTokens = null, now = Date.now(),
  paneFinders = defaultPaneFinders,
} = {}) {
  const agent = getAgent(rec.agent);
  const gates = [];
  const base = { key: rec.key, sessionId: rec.sessionId, agent: agent.id, cwd: rec.cwd, status: rec.status, gates };

  if (rec.status !== 'stopped') {
    if (rec.status === 'resuming') {
      gates.push('resume in flight — the next tick verifies the outcome');
      return { ...base, action: 'verifying' };
    }
    gates.push(`status ${rec.status} — nothing to dispatch`);
    return { ...base, action: 'none' };
  }
  if (agentProgressedAfterStop(rec, agent)) {
    gates.push('newer non-error parent-context usage shows that the session already resumed');
    return { ...base, action: 'none' };
  }
  const paneOwner = paneStopOwner(rec);
  if (paneOwner?.key !== rec.key) {
    gates.push(`newer active stop ${paneOwner.key} owns this live pane target`);
    return { ...base, action: 'none' };
  }
  // Gate order mirrors runResumer exactly: give-up only ever happens to
  // records that pass dueForDispatch (due AND auto-or-manual AND not held),
  // so paused/held/backing-off records are narrated as such even when their
  // attempt counter is maxed — dispatch is genuinely still waiting on them.
  if (!getConfig('autoResume') && !rec.manual) {
    gates.push('paused — autoResume is off (`unsnooze resume-now` overrides)');
    return { ...base, action: 'paused' };
  }
  if (rec.workspaceHold && !rec.manual) {
    gates.push(`held: ${rec.holdReason ?? 'guard hold'} — \`unsnooze resume-now\` wakes it`);
    return { ...base, action: 'held' };
  }
  const isProbe = rec.resetSource === 'fallback' && !rec.manual;
  if ((rec.resetAt || 0) > now) {
    gates.push(`not due — ${isProbe ? 'next probe' : 'resets'} ${new Date(rec.resetAt).toLocaleString()}`);
    if (isProbe) gates.push('reset time unknown — cheap pane probes stand in for a schedule');
    return { ...base, action: isProbe ? 'probe' : 'waiting', at: rec.resetAt };
  }
  if ((rec.attempts || 0) >= MAX_RESUME_ATTEMPTS) {
    gates.push(`attempts ${rec.attempts}/${MAX_RESUME_ATTEMPTS} exhausted — would be marked failed (re-arms on a fresh detection)`);
    return { ...base, action: 'give-up' };
  }
  if (isProbe) {
    // Past the hard ceiling, rescheduleProbe deterministically stops probing
    // and dispatch falls through to a REAL wake — narrate that, not a probe.
    const ceiling = (rec.detectedAt || now) + FALLBACK_RESET_MS + RESET_MARGIN_MS;
    if (now < ceiling) {
      gates.push('reset time unknown — would probe the pane/transcript before any resume (a cleared banner resumes immediately)');
      return { ...base, action: 'probe', at: rec.resetAt };
    }
    gates.push('probe ceiling reached — probing is over, a real resume follows');
  }

  // Same message precedence and guard evaluation dispatch uses.
  let message = rec.resumeMessage ?? resolveResumeMessage(agent.id);
  const ws = evaluateWorkspaceGuard(rec, message, { fingerprint });
  if (ws.hold) {
    gates.push(`would hold: ${ws.hold.reason} (workspaceGuard=pause)`);
    return { ...base, action: 'held' };
  }
  message = ws.message;
  if (ws.informed) gates.push(`workspace changed (${ws.informed}) — the wake message warns the agent`);
  const ctx = evaluateContextGuard(rec, agent, { contextTokens });
  if (ctx.hold) {
    gates.push(`would hold: ${ctx.hold.reason} (contextGuard=pause)`);
    return { ...base, action: 'held' };
  }
  if (ctx.note) gates.push(`big-context wake: ~${approxTokens(ctx.tokens)} tokens re-read at full (uncached) price`);

  // Same live-pane classification dispatch uses.
  const a = await assessPane(rec, agent, { mux, matchesLease });
  if (a.alive) {
    if (a.captureError) {
      gates.push(`pane capture failed (${a.captureError}) — dispatch would record the error and retry with backoff`);
      return { ...base, action: 'retry', target: { pane: rec.pane } };
    }
    if (a.heldElsewhere) {
      gates.push(`this conversation runs outside ${rec.mux} pane ${rec.pane} — would mark failed and notify rather than type there or clone it`);
      return { ...base, action: 'give-up' };
    }
    if (a.busy) {
      gates.push('agent is mid-work (busy footer) — dispatch defers, never interrupts');
      return { ...base, action: 'busy', target: { pane: rec.pane } };
    }
    if (a.menu && a.authorized) {
      if (!getConfig('menuAutoAnswer')) {
        gates.push('limit menu on screen but menuAutoAnswer is off — would wait for you');
        return { ...base, action: 'menu-held', target: { pane: rec.pane } };
      }
      return { ...base, action: 'drive-menu', target: { pane: rec.pane } };
    }
    if (a.authorized) return { ...base, action: 'inject', target: { pane: rec.pane }, message };
    if (a.owned && !a.menu) {
      gates.push('pane is ours but not at an idle prompt — dispatch defers');
      return { ...base, action: 'busy', target: { pane: rec.pane } };
    }
    if (a.identity === false) gates.push('pane id was recycled — demonstrably not ours anymore');
    else gates.push('pane content/ownership unproven — no keystrokes allowed');
  } else if (rec.pane) {
    gates.push('original pane is gone');
  } else {
    gates.push('no pane recorded (GUI/transcript detection)');
  }

  // Same rule dispatch applies: only one anonymous record per agent+project
  // may revive, or they all revive the same conversation.
  const superseded = supersedingAnonymousRecord(rec);
  if (superseded) {
    gates.push(`another record (${superseded.key}) covers the same agent and project, and neither`
      + ' knows its session id — reviving both would clone the conversation');
    return { ...base, action: 'superseded', target: { key: superseded.key } };
  }
  const { matches, failed } = await lookupExistingPane(rec, agent, mux, paneFinders);
  if (failed) {
    gates.push('existing-pane lookup failed — dispatch counts it as a failed attempt');
    return { ...base, action: 'retry', target: { pane: rec.pane } };
  }
  if (matches.length > 1) {
    gates.push(`${matches.length} panes claim this session — would mark failed and notify rather than guess`);
    return { ...base, action: 'give-up' };
  }
  if (matches.length === 1) {
    const [hit] = matches;
    if (foreignStamp(hit, rec)) {
      gates.push(`existing pane ${paneLabel(hit)} is owned by another unsnooze — left to it, dispatch counts it as a failed attempt`);
      return { ...base, action: 'retry', target: { pane: hit.pane } };
    }
    if (hit.status === 'working') {
      gates.push(`existing pane ${paneLabel(hit)} holds this session and ${hit.finder.name} reports it working — deferring`);
      return { ...base, action: 'busy', target: { pane: hit.pane } };
    }
    if (!hit.paneOwner) {
      gates.push(`existing pane ${hit.pane} holds this session but its ${hit.finder.name} server is unknown — would mark failed and notify rather than type into it`);
      return { ...base, action: 'give-up' };
    }
    gates.push(`found existing pane ${paneLabel(hit)} by session id — would resume there if idle (no new tab)`);
    return { ...base, action: 'inject', target: { pane: hit.pane, session: hit.paneOwner }, message };
  }
  const target = await reviveTarget(mux, rec);
  // The same argv reopen() builds: on a backend with no pane the prompt rides
  // in argv, and for codex the command itself changes (`exec resume`).
  const resume = resolveResumeArgs(agent, rec, message, mux);
  if (resume.refuse) {
    gates.push(`can't resume: ${resume.refuse} — would mark failed and notify`);
    return { ...base, action: 'give-up' };
  }
  return {
    ...base, action: 'reopen', target: { session: target }, message,
    argv: [agent.id, ...withResumeExtraArgs(resume, agent.id)],
    messageViaPane: !!resume.messageViaPane,
  };
}

// An existing pane that already holds this conversation, found by agent
// session id (never by cwd). Only multiplexers that expose findSessionPanes
// (herdr, herdr-core) can answer. A record with no pane is also tried against
// every one of them that is installed, since transcript detection never learns
// the pane (and a hook outside any known multiplexer records none) — unless its
// origin is a GUI app, which no terminal can be hosting.
const GUI_ORIGIN = /desktop|vscode|jetbrains|ide/i;
const PANE_FINDER_MUXES = ['herdr', 'hc'];

function defaultPaneFinders() {
  const finders = [];
  for (const name of PANE_FINDER_MUXES) {
    try {
      const finder = getMultiplexer(name);
      // hc checks itself, and only once Claude's registry shows a process
      // for the conversation: no `hc` is run for a stop nothing holds.
      if (name === 'hc' || finder.available()) finders.push(finder);
    } catch { /* not this one */ }
  }
  return finders;
}

function existingPaneFinders(rec, mux, paneFinders) {
  if (!rec.sessionId) return [];
  if (typeof mux?.findSessionPanes === 'function') return [mux];
  // Transcript records carry the default backend's name but no pane.
  if (rec.mux && !PANE_FINDER_MUXES.includes(rec.mux) && rec.pane) return [];
  if (rec.origin && GUI_ORIGIN.test(rec.origin)) return [];
  return paneFinders();
}

// Every match, from every finder, each tagged with the backend that found it.
// One finder failing does not discard what the others found: `failed` only
// blocks a stop when nothing matched, since then the unreadable backend may be
// the one holding the conversation and a new tab could clone it.
async function lookupExistingPane(rec, agent, mux, paneFinders = defaultPaneFinders) {
  const matches = [];
  let failed = null;
  const claudeDir = rec.env?.CLAUDE_CONFIG_DIR || null;
  for (const finder of existingPaneFinders(rec, mux, paneFinders)) {
    try {
      for (const hit of await finder.findSessionPanes(rec.sessionId, { agent: agent.id, claudeDir })) {
        matches.push({ ...hit, finder });
      }
    } catch (err) {
      log(`${rec.key}: existing-pane lookup in ${finder.name ?? 'multiplexer'} failed: ${err.message}`);
      failed ??= err;
    }
  }
  return failed && matches.length === 0 ? { matches, failed } : { matches };
}

// `owner:pane` where the backend scopes panes to an owner, else the pane.
function paneLabel({ paneOwner, pane }) {
  return paneOwner ? `${paneOwner}:${pane}` : String(pane);
}

// A pane stamped by a different unsnooze owner is tracked (and will be
// resumed) by that owner: another launcher on this box, or a fleet host.
function foreignStamp(hit, rec) {
  return Boolean(hit.stamp) && hit.stamp !== rec.leaseId;
}

function giveUpOnExistingPane(rec, reason, notifier = notify) {
  if (!transitionStopEpisode(rec, 'failed', {
    lastError: reason, verifyRetries: 0, resumeEpisodeAt: null,
  }, { expect: ['stopped'] })) return 'stale';
  log(`${rec.key}: ${reason}`);
  notifier('unsnooze needs you ⚠️', `${rec.cwd}: ${reason}`, { context: ctxOf(rec), priority: 4 });
  return 'skipped';
}

// Point the stop at the pane that already holds the conversation so the normal
// live-pane gates (busy, menu, idle prompt, ownership) decide what happens.
// Adopted only when the pane carries no unsnooze stamp or this record's own;
// identity is then the exact agent session id plus the agent still running in
// the pane (a shell is refused downstream). Returns { rec, mux } to resume
// into, a dispatch outcome when this stop ends here, or null to reopen.
async function adoptExistingPane(rec, agent, mux, notifier, paneFinders) {
  const { matches, failed } = await lookupExistingPane(rec, agent, mux, paneFinders);
  if (failed) {
    // Charged as an attempt, so a herdr that keeps failing reaches the normal
    // give-up path instead of silently holding the record.
    if (!transitionStopEpisode(rec, 'stopped', {
      lastError: `existing-pane lookup: ${failed.message}`,
    }, { expect: ['stopped'] })) return { outcome: 'stale' };
    return { outcome: 'retry' };
  }
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    const panes = matches.map(paneLabel).join(', ');
    const backends = [...new Set(matches.map(m => m.finder.name))].join('/');
    return { outcome: giveUpOnExistingPane(rec,
      `found ${matches.length} ${backends} panes for this session (${panes}) — not guessing, resume it by hand`, notifier) };
  }
  const [hit] = matches;
  const { finder } = hit;
  if (foreignStamp(hit, rec)) {
    // Not typed into, and charged as an attempt: if that owner never resumes
    // it, the normal give-up path still ends the stop.
    if (!transitionStopEpisode(rec, 'stopped', {
      lastError: `existing pane ${paneLabel(hit)} is owned by another unsnooze — left to it`,
    }, { expect: ['stopped'] })) return { outcome: 'stale' };
    return { outcome: 'retry' };
  }
  // The multiplexer's own agent status catches a busy agent the screen scrape can miss.
  if (hit.status === 'working') return { outcome: 'busy' };
  // Panes are addressed per server: without the owner the keystrokes could
  // land in a same-named pane elsewhere, and a new tab would clone it.
  if (!hit.paneOwner) {
    return { outcome: giveUpOnExistingPane(rec,
      `${finder.name} pane ${hit.pane} holds this session but its server is unknown — resume it there by hand`, notifier) };
  }
  // Already pointed at it and it was not safe to resume: a new tab would clone it.
  if (hit.pane === rec.pane && hit.paneOwner === rec.paneOwner) {
    return { outcome: giveUpOnExistingPane(rec,
      `${finder.name} pane ${paneLabel(hit)} holds this session but is not safe to type into — resume it there by hand`, notifier) };
  }
  const bound = finder.bind ? finder.bind(hit.paneOwner) : finder;
  // What a user attaches to: herdr's session (the owner), herdr-core's terminal.
  let muxSession = hit.paneOwner;
  if (typeof bound.sessionForPane === 'function') {
    try { muxSession = (await bound.sessionForPane(hit.pane)) ?? hit.paneOwner; } catch { /* keep the owner */ }
  }
  const cutoff = stopEpisodeAt(rec);
  let adopted = null;
  updateState(state => {
    const current = state.sessions[rec.key];
    if (current?.status !== 'stopped' || stopEpisodeAt(current) !== cutoff) return state;
    Object.assign(current, {
      mux: finder.name, pane: hit.pane, paneOwner: hit.paneOwner, muxSession,
      leaseId: hit.stamp,
    });
    adopted = { ...current };
    return state;
  });
  if (!adopted) return null;
  log(`${rec.key}: found existing ${finder.name} pane ${paneLabel(hit)} by session id — resuming there`);
  return { rec: adopted, mux: bound };
}

// Ordered safety decision. Returns: already-resumed | busy | retry | progress |
// held | injected | reopen | probe.
export async function dispatchOne(rec, {
  mux = resolveRecordMux(rec), resolveMux = null,
  resumeMessage, selfCmd = selfCommand(), fingerprint = workspaceFingerprint,
  notifier = notify, matchesLease = leaseMatches, contextTokens = null,
  adoptExisting = true, adopted = false, paneFinders = defaultPaneFinders,
} = {}) {
  resolveMux ||= () => mux;
  const key = rec.key;
  const agent = getAgent(rec.agent);
  // Cheap early reconciliation; this is repeated after asynchronous pane or
  // multiplexer inspection, immediately before any keystroke/window launch.
  if (finishIfAgentProgressed(rec, agent)) return 'already-resumed';
  // Wake-message precedence: per-session (`unsnooze message <id> "..."`) →
  // explicit option → per-agent (`resumeMessages.<id>`) → global. Applies to
  // both the live-pane sendText and the argv reopen path.
  resumeMessage = rec.resumeMessage ?? resumeMessage ?? resolveResumeMessage(agent.id);
  // Guards below suffix the message; an adopted-pane retry re-runs them from the original.
  const baseMessage = resumeMessage;

  // §4: fallback records probe cheaply before a real resume attempt.
  if (rec.resetSource === 'fallback' && !rec.manual) {
    const episode = stopEpisodeAt(rec);
    const probed = await probeFallback(rec, { mux });
    if (probed != null) return probed;
    // null → banner gone or ceiling hit — fall through to normal dispatch.
    // Re-read only this episode in case the ceiling probe updated its fields.
    // A newer stop may not inherit the old episode's due decision.
    const current = readState().sessions[key];
    if (!current || current.status !== 'stopped' || stopEpisodeAt(current) !== episode) {
      return 'stale';
    }
    rec = current;
  }

  // Stale-workspace guard: another session (or a human) may have moved the
  // repo while this one slept. Manual resumes (resume-now) always proceed.
  // Decision comes from the shared evaluator (planFor uses the same one);
  // dispatch owns the side effects.
  const ws = evaluateWorkspaceGuard(rec, resumeMessage, { fingerprint });
  if (ws.hold) {
    if (!transitionStopEpisode(rec, 'stopped', {
      workspaceHold: true, holdReason: ws.hold.reason,
    }, { expect: ['stopped'] })) return 'stale';
    notifier('unsnooze: session held', `${rec.cwd}: workspace changed while stopped (${ws.hold.desc}) — run: unsnooze resume-now`, { context: ctxOf(rec) });
    log(`${key}: workspace changed (${ws.hold.desc}) — held (workspaceGuard=pause)`);
    return 'held';
  }
  if (ws.informed) log(`${key}: workspace changed (${ws.informed}) — informing agent in the wake message`);
  resumeMessage = ws.message;

  // Context-size guard: the prompt cache expired hours ago, so the first wake
  // message re-reads the session's entire context at full (uncached) price.
  // `pause` holds big sessions, `inform` notifies the user — but only once
  // the wake actually lands, since dispatchOne re-runs on every busy/retry
  // tick. Manual resumes proceed.
  const ctx = evaluateContextGuard(rec, agent, { contextTokens });
  if (ctx.hold) {
    if (!transitionStopEpisode(rec, 'stopped', {
      workspaceHold: true, holdReason: ctx.hold.reason,
    }, { expect: ['stopped'] })) return 'stale';
    notifier('unsnooze: session held', `${rec.cwd}: waking would re-read ${ctx.hold.size} tokens of context at full (uncached) price — run: unsnooze resume-now`, { context: ctxOf(rec) });
    log(`${key}: context ${ctx.hold.size} tokens ≥ threshold — held (contextGuard=pause)`);
    return 'held';
  }
  const contextNote = ctx.note;
  if (contextNote) log(`${key}: context ${approxTokens(ctx.tokens)} tokens — informing (contextGuard=inform)`);
  const notifyContext = () => {
    if (contextNote) notifier('unsnooze: big-context wake', contextNote, { context: ctxOf(rec) });
  };
  let a = null;
  // Before opening a new tab, look for the conversation's own pane. The
  // retry re-enters with adoptExisting off so it cannot loop.
  const reopenGuarded = async () => {
    // An adopted pane that is not safe to type into (a shell, a refused menu)
    // still holds the conversation: a new tab would clone it.
    if (adopted) {
      if (!a?.alive) {
        // Closed between lookup and assessment: retry, the next lookup decides.
        if (!transitionStopEpisode(rec, 'stopped', {
          lastError: `existing pane ${rec.paneOwner}:${rec.pane} closed before resume`,
        }, { expect: ['stopped'] })) return 'stale';
        return 'retry';
      }
      const why = agent.isForegroundCommand(a.cmd) ? 'is not safe to type into' : 'no longer runs the agent';
      return giveUpOnExistingPane(rec,
        `${rec.mux} pane ${paneLabel(rec)} holds this session but ${why} — resume it there by hand`, notifier);
    }
    if (adoptExisting) {
      const found = await adoptExistingPane(rec, agent, mux, notifier, paneFinders);
      if (found?.outcome) return found.outcome;
      if (found) {
        return dispatchOne(found.rec, {
          mux: found.mux, resolveMux, resumeMessage: baseMessage, selfCmd,
          fingerprint, notifier, matchesLease, contextTokens, adoptExisting: false, adopted: true, paneFinders,
        });
      }
    }
    return reopen(rec, { mux, resolveMux, agent, resumeMessage, selfCmd, notifier, onDelivered: notifyContext });
  };

  // Live-pane path: classification comes from the shared assessPane (planFor
  // narrates the identical assessment); dispatch owns every side effect.
  a = await assessPane(rec, agent, { mux, matchesLease });
  if (a.alive) {
    if (a.captureError) {
      if (!transitionStopEpisode(rec, 'stopped', {
        lastError: `capture: ${a.captureError}`,
      }, { expect: ['stopped'] })) return 'stale';
      return 'retry';
    }
    // Neither typed into (its agent is another conversation) nor reopened
    // (the conversation is live elsewhere: a new tab would clone it).
    if (a.heldElsewhere) {
      return giveUpOnExistingPane(rec,
        `this conversation runs outside ${rec.mux} pane ${paneLabel(rec)} — resume it where it runs`, notifier);
    }
    if (a.busy) return 'busy';
    if (a.menu) {
      if (finishIfAgentProgressed(rec, agent)) return 'already-resumed';
      if (!a.authorized) return reopenGuarded();
      if (!getConfig('menuAutoAnswer')) return 'held';
      // Menu navigation is an irreversible pane action too. Claim the exact
      // stop after assessment so a refreshed episode cannot receive stale
      // Down/Enter keystrokes.
      if (!claimStopForResume(rec)) return 'stale';
      try {
        if (await driveMenu(mux, rec.pane, agent, a.text)) return 'progress';
        transitionStopEpisode(rec, 'stopped', {
          lastError: 'menu drive: wait option unavailable',
        }, { expect: ['resuming'] });
      } catch (err) {
        transitionStopEpisode(rec, 'stopped', {
          lastError: `menu drive: ${err.message}`,
        }, { expect: ['resuming'] });
      }
      return 'retry';
    }
    if (a.authorized) {
      // assessPane is asynchronous. Close the final human/provider-resume race
      // after assessment and immediately before the keystroke.
      if (finishIfAgentProgressed(rec, agent)) return 'already-resumed';
      if (!claimStopForResume(rec, agent.id === 'codex' ? resumeMessage : null)) return 'stale';
      await mux.sendText(rec.pane, resumeMessage);
      log(`${key}: sent continue via ${rec.mux} ${rec.paneOwner ?? '-'}:${rec.pane}`);
      notifyContext();
      return 'injected';
    }
    if (a.owned) return 'busy';
  }

  return reopenGuarded();
}

// onDelivered fires only when the resume message actually reached the agent
// (argv or typed) — not on ready-timeouts or a still-active limit banner.
// Which other record would revive the same conversation as this one.
//
// Every agent's no-session-id resume means the same thing: continue the newest
// session in this cwd (`claude -c`, `codex resume --last`, `qwen --continue`,
// and so on). One anonymous record revives that conversation; N of them revive
// N copies of it into the same repo — a weekly reset turned 23 accumulated
// records into roughly 8 parallel clones in production.
//
// So the rule is not "anonymous records may not reopen": Grok never has a
// session id at all, and blocking anonymity outright would disable it. The
// rule is that at most ONE anonymous record per agent+project may reopen. The
// newest wins, deterministically (key breaks a tie), so preview and dispatch
// always choose the same one.
export function supersedingAnonymousRecord(rec, state = readState()) {
  if (!rec || rec.sessionId) return null;
  const stamp = r => (r.bannerAt ?? r.detectedAt ?? 0);
  const rivals = Object.values(state.sessions || {}).filter(other =>
    other && other.key !== rec.key && !other.sessionId
    && other.agent === rec.agent && other.cwd === rec.cwd
    && ['stopped', 'resuming'].includes(other.status));
  return rivals.find(other =>
    stamp(other) > stamp(rec)
    || (stamp(other) === stamp(rec) && String(other.key) > String(rec.key))) || null;
}

async function reopen(rec, { mux, resolveMux, agent, resumeMessage, selfCmd, notifier = notify, onDelivered = () => {} }) {
  const key = rec.key;
  const cutoff = rec.bannerAt ?? rec.detectedAt;
  // Anonymous records cannot be told apart, so only one of them may revive.
  const superseded = supersedingAnonymousRecord(rec);
  if (superseded) {
    setStatus(key, 'failed', {
      lastError: `superseded by ${superseded.key} — same agent and project, and neither record`
        + ' knows its session id, so reviving both would clone the conversation',
      verifyRetries: 0,
    }, { expect: ['stopped', 'resuming'], expectCutoff: cutoff });
    log(`${key}: reopen skipped — superseded by ${superseded.key} (anonymous record for the same project)`);
    return 'skipped';
  }
  // A backend with no pane cannot be typed into, so the prompt has to ride in
  // argv instead. Adapters that always do that (codex, legacy kimi) ignore it.
  const resume = resolveResumeArgs(agent, rec, resumeMessage, mux);
  if (resume.refuse) {
    // Structural: the same launch would be refused the same way next tick.
    if (!transitionStopEpisode(rec, 'failed', {
      lastError: resume.refuse, verifyRetries: 0,
    }, { expect: ['stopped', 'resuming'] })) return 'stale';
    log(`${key}: reopen refused — ${resume.refuse}`);
    notifier('unsnooze can\'t resume this one ⚠️', `${rec.cwd}: ${resume.refuse}`, { context: ctxOf(rec), priority: 4 });
    return 'skipped';
  }
  const leaseId = createLeaseId();
  const target = await reviveTarget(mux, rec);
  const launchSpec = {
    file: selfCmd[0], args: [...selfCmd.slice(1), '_run', agent.id, ...withResumeExtraArgs(resume, agent.id)],
    env: reopenEnv(rec, leaseId, target),
  };
  // reviveTarget can await a multiplexer query. Recheck after it and claim the
  // exact episode immediately before opening a new pane.
  if (finishIfAgentProgressed(rec, agent)) return 'already-resumed';
  if (!claimStopForResume(rec)) return 'stale';
  let address;
  try {
    address = await mux.newWindow(target, rec.cwd || homedir(), launchSpec);
  } catch (err) {
    // Log it — a revival that cannot even spawn the multiplexer (e.g. tmux
    // ENOENT under launchd's bare PATH) otherwise fails 5 times in total
    // silence, with the only evidence buried in a soon-swept record.
    log(`${key}: new-window failed in session "${target}": ${err.message}`);
    setStatus(key, 'stopped', {
      attempts: (rec.attempts || 0) + 1,
      lastError: `new-window: ${err.message}`,
      verifyRetries: 0, resumeEpisodeAt: null,
    }, { expect: ['resuming'], expectCutoff: cutoff });
    return 'retry';
  }
  // Stamp the fresh pane as ours (best-effort; tmux only) so later close /
  // inject decisions can prove identity even after the agent process exits.
  // A backend may revive into a different session than we asked for — herdr
  // refuses to restart a stopped one and picks a free name instead. `session`
  // is that answer; it is not part of the pane address and must not reach state.
  // `?? {}` because every use of the address below this point was written
  // defensively (`address?.pane`) and a backend returning nothing must keep
  // degrading rather than throwing here.
  const { session: usedSession = target, ...address2 } = address ?? {};
  address = address2;
  const stamper = typeof mux.bind === 'function' ? mux.bind(address.paneOwner ?? usedSession) : mux;
  if (address?.pane && typeof stamper.stampPaneOwner === 'function') {
    try { await stamper.stampPaneOwner(address.pane, leaseId); } catch { /* legacy tmux */ }
  }
  // A headless revive is a detached pid with no launcher-side lease (the
  // launcher writes one only when it has a pane). Without one, `sessions` and
  // `reap` cannot prove the process is ours, and a stop recorded against it
  // could be revived a second time beside the running copy. The pid + birth
  // time is the proof; a recycled pid fails the birth check in leaseMatches.
  //
  // Only where the host can report a birth time (linux, darwin). leaseMatches
  // accepts a birth-less lease on pid liveness alone, and Windows recycles pids
  // quickly: a revive that exited would then read as still running, and its
  // stop would be held as 'busy' behind a stranger's process. Without a birth
  // time the revive stays unowned, exactly as before.
  if (mux.name === 'headless') {
    const pid = parsePidAddress(address?.pane);
    const pidBirth = pid === null ? null : processBirth(pid);
    if (pidBirth) {
      try {
        writeLease({
          leaseId, mux: 'headless', paneOwner: null, pane: address.pane,
          agent: agent.id, pid, pidBirth,
        });
      } catch (err) { log(`${key}: headless lease write failed: ${err.message}`); }
    }
  }
  // Persist the session the pane actually lives in, so future joins and attach
  // hints name something the user can really attach to.
  updateState(state => {
    const s = state.sessions[key];
    if (s?.status === 'resuming' && (s.bannerAt ?? s.detectedAt) === cutoff) {
      Object.assign(s, address, { leaseId, muxSession: usedSession });
    }
    return state;
  });
  const rebound = { ...rec, ...address, leaseId, muxSession: usedSession };
  mux = resolveMux(rebound);
  log(`${key}: re-opened via ${rec.mux} ${address.paneOwner ?? '-'}:${address.pane} in session ${usedSession}`);

  // The resume prompt traveled in argv (e.g. `codex resume <id> "msg"`) —
  // nothing to type into the TUI; verifyOne checks the outcome later.
  if (!resume.messageViaPane) { onDelivered(); return 'reopen'; }

  // Wait for the TUI to be ready (input prompt visible), then send the message.
  const outcome = await awaitReadyAndSend(mux, address.pane, agent, resumeMessage, { context: rebound });
  if (outcome === 'limit') {
    // Limit hadn't actually reset — the fresh session hit it immediately.
    return 'reopen';
  }
  if (outcome === 'sent') {
    log(`${key}: resume message sent to new pane ${address.pane}`);
    onDelivered();
    return 'reopen';
  }
  setStatus(key, 'stopped', {
    attempts: (rec.attempts || 0) + 1,
    lastError: 'ready timeout',
    verifyRetries: 0, resumeEpisodeAt: null,
  }, { expect: ['resuming'], expectCutoff: cutoff });
  return 'retry';
}

// The reopen ready-wait loop, extracted so other launch paths (e.g. a fresh
// session with no prior sessionId) can reuse the identical wait-then-type
// behavior. Pure move from reopen(): same 2s poll cadence, same
// capturePane-throws-continue, same limit/idle detection.
export async function awaitReadyAndSend(mux, pane, agent, message, {
  timeoutMs = READY_TIMEOUT_MS,
  context = null, limitAfterMs = Date.now(),
} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(2000);
    let text;
    try { text = await mux.capturePane(pane, CAPTURE_LINES); }
    catch { continue; }
    const d = context ? detectAgentLimit(text, PANE_SCAN_LINES, agent, context)
      : detectLimit(text, PANE_SCAN_LINES, agent.patterns);
    // Restoring a Code conversation restores its old failed turn too. Only
    // an error after opening the new pane can veto the initial wake prompt.
    if ((agent.menu && agent.menu.isPrompt(text, PANE_SCAN_LINES))
      || (d.hit && (d.bannerAt == null || d.bannerAt > limitAfterMs))) {
      return 'limit';
    }
    // The idle input box: a prompt glyph with no busy footer.
    if (!isBusy(text, agent.patterns.busyPatterns) && !agent.isBusy?.(text, context || {})
      && agent.patterns.idleRegex.test(text)) {
      await mux.sendText(pane, message);
      return 'sent';
    }
  }
  return 'timeout';
}

function recordVerifyRetry(rec, lastError) {
  const verifyRetries = (rec.verifyRetries || 0) + 1;
  let applied;
  if (verifyRetries >= MAX_VERIFY_RETRIES) {
    const attempts = (rec.attempts || 0) + 1;
    applied = transitionStopEpisode(rec, rec.pendingPrompt ? 'failed' : 'stopped', {
      attempts,
      // Same backoff (and same manual exemption) as routed retries.
      resetAt: rec.manual ? Date.now() : Date.now() + retryBackoffMs(attempts),
      lastError: rec.pendingPrompt ? `${lastError} — wake submission unconfirmed; inspect the Codex pane` : lastError,
      verifyRetries: 0, resumeEpisodeAt: null,
    }, { expect: ['resuming'] });
  } else {
    applied = transitionStopEpisode(rec, 'resuming', { lastError, verifyRetries },
      { expect: ['resuming'] });
  }
  if (!applied) releaseSupersededResume(rec.key);
  return applied ? 'retry' : 'stale';
}

function releaseSupersededResume(key) {
  const current = readState().sessions[key];
  if (!current || current.status !== 'resuming' || current.resumeEpisodeAt == null
    || stopEpisodeAt(current) === current.resumeEpisodeAt) return false;
  return transitionStopEpisode(current, 'stopped', {
    lastError: 'newer limit detected during resume', verifyRetries: 0,
    resumeEpisodeAt: null,
  }, { expect: ['resuming'] });
}

// Post-dispatch verification: did the limit banner come back?
export async function verifyOne(key, { resolveMux = resolveRecordMux } = {}) {
  const rec = readState().sessions[key];
  if (!rec || rec.status !== 'resuming') return;
  // A detection that lands after the action claim deliberately preserves the
  // in-flight status, but it advances bannerAt/detectedAt. Do not verify that
  // newer episode using an older pane action.
  if (releaseSupersededResume(key)) return 'stale';
  const agent = getAgent(rec.agent);
  if (!rec.pane) {
    return recordVerifyRetry(rec, 'verify: pane unavailable');
  }
  const mux = resolveMux(rec);
  let text;
  try { text = await mux.capturePane(rec.pane, CAPTURE_LINES); }
  catch (err) {
    return recordVerifyRetry(rec, `verify capture: ${err.message}`);
  }
  // A delayed TUI can process text and Enter as a single paste burst (#30).
  // Recover only our exact draft, never type it again or treat the banner
  // above it as a fresh refusal. Re-check the normal ownership/busy gates
  // and the stop episode immediately before every additional Enter.
  if (agent.id === 'codex' && pendingCodexPrompt(text, rec.pendingPrompt)) {
    const a = await assessPane(rec, agent, { mux });
    const current = readState().sessions[key];
    if (!current || current.status !== 'resuming' || !samePaneTarget(current, rec)
      || stopEpisodeAt(current) !== stopEpisodeAt(rec)) return 'stale';
    if (a.busy) return 'pending';
    if ((rec.submitRetries || 0) >= 3 || !a.authorized || typeof mux.sendKey !== 'function') {
      transitionStopEpisode(rec, 'failed', {
        lastError: 'wake prompt not submitted — inspect the Codex pane and press Enter to continue',
      }, { expect: ['resuming'] });
      return 'held';
    }
    if (!pendingCodexPrompt(a.text, rec.pendingPrompt)) return 'pending';
    if (!transitionStopEpisode(rec, 'resuming', { submitRetries: (rec.submitRetries || 0) + 1 },
      { expect: ['resuming'] })) return 'stale';
    try { await mux.sendKey(rec.pane, 'Enter'); }
    catch (err) { log(`${key}: submit retry failed: ${err.message}`); }
    return 'pending';
  }
  const d = detectAgentLimit(text, PANE_SCAN_LINES, agent, rec);
  // An old error in the wire is not a fresh rejection, and a hidden banner
  // is not success. Kimi must produce new model output or a new failed turn.
  if (agent.hasProgressAfter && agent.hasProgressAfter(rec, rec.lastAttemptAt) === false
    && !(d.hit && d.bannerAt > rec.lastAttemptAt)) {
    if (agent.isBusy?.(text, rec)) return 'pending';
    return recordVerifyRetry(rec, 'waiting for model output after wake');
  }
  if (d.hit || (agent.menu && agent.menu.isPrompt(text, PANE_SCAN_LINES))) {
    // Limit not actually reset — reschedule from the fresh banner.
    // Prefer a dated transcript entry when present so relative/absolute
    // offsets anchor to the banner's own time.
    let resetLine = d.hit ? d.resetLine : null;
    let bannerAt = d.bannerAt ?? null;
    const fromTx = agent.id === 'claude' ? latestRateLimitFromTranscript(rec.cwd, rec.sessionId, {
      claudeDir: rec.env?.CLAUDE_CONFIG_DIR,
    }) : null;
    if (fromTx) {
      resetLine = fromTx.resetLine ?? resetLine;
      bannerAt = fromTx.timestampMs;
    }
    const { at, source } = resetAtMs(parseResetTime(resetLine), {
      marginMs: RESET_MARGIN_MS,
      fallbackMs: PROBE_INTERVAL_MS,
      bannerAt,
    });
    const applied = transitionStopEpisode(rec, 'stopped', {
      attempts: (rec.attempts || 0) + 1, resetAt: at, resetSource: source,
      bannerAt: bannerAt ?? rec.bannerAt ?? null,
      lastError: 'limit still active at resume time', verifyRetries: 0,
      resumeEpisodeAt: null,
      ...(source === 'fallback' ? { probeCount: (rec.probeCount || 0) + 1 } : { probeCount: 0 }),
    }, { expect: ['resuming'] });
    if (!applied) {
      releaseSupersededResume(key);
      return 'stale';
    }
    log(`${key}: limit still active, rescheduled to ${new Date(at).toISOString()} (${source})`);
    return;
  }
  // A pane-less backend answers every capture with '', so "no banner" is not
  // evidence there. Headless records what became of the launcher it spawned;
  // a child that already died non-zero (`spawn codex ENOENT`, the Codex TUI's
  // "stdin is not a terminal") resumed nothing, and marking it resumed would
  // drop a retryable stop from the ledger and announce a wake that never
  // happened (#25). Exit 0 is fine — `claude --resume … "prompt"` runs to
  // completion and exits before the verify delay — and so is running on
  // past HEADLESS_SETTLE_MS. A revival that is still young stays in flight:
  // the loop verifies every resuming record each tick, and once it counts as
  // resumed nothing reads its exit again (the sweep drops the record when
  // the pid goes), so a death at 25s would have been announced as a wake.
  if (typeof mux.paneOutcome === 'function') {
    let outcome = null;
    try { outcome = await mux.paneOutcome(rec.pane); } catch { outcome = null; }
    if (outcome && outcome.exited === false
        && Date.now() - (rec.lastAttemptAt || 0) < HEADLESS_SETTLE_MS) {
      return 'pending';
    }
    if (outcome?.exited && outcome.code !== 0) {
      const attempts = (rec.attempts || 0) + 1;
      const how = outcome.code != null ? `exit ${outcome.code}`
        : outcome.signal ? `killed by ${outcome.signal}` : 'failed to start';
      const why = outcome.output || outcome.error || '';
      const lastError = `revive died before it could resume (${how}${why ? `: ${why}` : ''})`;
      // Some refusals are structural: the same launch fails the same way on
      // every attempt (Codex Desktop still holding the thread, #49). Retrying
      // them only burns the attempts and ends in a vague give-up, so stop now
      // and say what the user has to do.
      const refusal = (agent.reviveRefusals || []).find(r => r.pattern.test(why));
      if (refusal) {
        if (!transitionStopEpisode(rec, 'failed', {
          attempts, lastError: `${refusal.reason} (${how})`, verifyRetries: 0, resumeEpisodeAt: null,
        }, { expect: ['resuming'] })) {
          releaseSupersededResume(key);
          return 'stale';
        }
        log(`${key}: ${lastError} — not retrying: ${refusal.reason}`);
        notify('unsnooze can\'t resume this one ⚠️', `${rec.cwd}: ${refusal.reason}`, { context: ctxOf(rec), priority: 4 });
        return 'held';
      }
      const applied = transitionStopEpisode(rec, 'stopped', {
        attempts,
        // Same backoff (and same manual exemption) as every other retry.
        resetAt: rec.manual ? Date.now() : Date.now() + retryBackoffMs(attempts),
        lastError, verifyRetries: 0, resumeEpisodeAt: null,
      }, { expect: ['resuming'] });
      if (!applied) {
        releaseSupersededResume(key);
        return 'stale';
      }
      log(`${key}: ${lastError}`);
      return 'retry';
    }
  }
  if (!transitionStopEpisode(rec, 'resumed', {
    lastError: null, verifyRetries: 0, resumeEpisodeAt: null,
    bannerCleared: true,
  }, { expect: ['resuming'] })) {
    releaseSupersededResume(key);
    return 'stale';
  }
  const session = rec.muxSession || RESUME_SESSION_NAME;
  const hint = attachHint(rec.mux, session);
  log(`${key}: verified resumed in ${session}${hint ? ` — ${hint}` : ''}`);
  const fromGui = rec.origin && rec.origin !== 'cli';
  const where = hint ? ` in ${session} — attach: ${hint}` : '';
  notify('unsnoozed ✅', `${rec.cwd} is running again${where}${fromGui ? ` (was in ${rec.origin} — revived in ${rec.mux})` : ''}`, { context: ctxOf(rec) });
  return 'resumed';
}

export function routeDispatchOutcome(result, rec, deferCounts, { maxBusyDefers = MAX_BUSY_DEFERS, now = Date.now() } = {}) {
  if (result === 'busy') {
    const n = (deferCounts.get(rec.key) || 0) + 1;
    deferCounts.set(rec.key, n);
    if (n > maxBusyDefers) {
      // Busy is evidence that typing would be unsafe, not evidence that the
      // stopped episode completed. Drop the hot-loop delay after the cap but
      // leave the record stopped for the next normal poll.
      return { verify: false, waitBusy: false };
    }
    return { verify: false, waitBusy: true };
  }
  deferCounts.delete(rec.key);
  if (result === 'retry') {
    const attempts = (rec.attempts || 0) + 1;
    const episode = stopEpisodeAt(rec);
    updateState(state => {
      const current = state.sessions[rec.key];
      if (!current || !['stopped', 'resuming'].includes(current.status)) return state;
      if (stopEpisodeAt(current) !== episode) {
        // A fresh detection superseded this failed attempt. If ingest kept the
        // action marked in-flight, release it without charging the new stop.
        if (current.status === 'resuming') {
          Object.assign(current, { status: 'stopped', resumeEpisodeAt: null, verifyRetries: 0 });
        }
        return state;
      }
      Object.assign(current, {
        status: 'stopped', attempts,
        // Back off before the next attempt — a due record retried on every poll
        // tick exhausts MAX_RESUME_ATTEMPTS in minutes. Manual records are
        // exempt: `resume-now` promised an immediate wake, so a transient error
        // must not silently defer it.
        resetAt: rec.manual ? now : now + retryBackoffMs(attempts),
        lastError: current.lastError, verifyRetries: 0, resumeEpisodeAt: null,
      });
      return state;
    });
    return { verify: false, waitBusy: false };
  }
  if (result === 'progress') {
    setStatus(rec.key, 'stopped', {
      lastError: null, verifyRetries: 0, resumeEpisodeAt: null,
    }, { expect: ['resuming'] });
    return { verify: false, waitBusy: false };
  }
  if (result === 'already-resumed' || result === 'stale' || result === 'held' || result === 'probe') {
    return { verify: false, waitBusy: false };
  }
  return { verify: result === 'injected' || result === 'reopen', waitBusy: false };
}

// persistent: never exit on an empty ledger (daemon mode — `unsnooze daemon`,
// launchd/systemd). watcher: transcript watcher ticked every loop, so GUI
// sessions are detected without a hook or pane. signal: clean shutdown.
export async function runResumer({
  resolveMux = resolveRecordMux, pollInterval = POLL_INTERVAL_MS,
  persistent = false, watcher = null, signal = null, queueMux = null,
  spawner = spawnDetached, versionSkewed = hasVersionSkew, handoffBin = UNSNOOZE_BIN,
} = {}) {
  // A transient hook-spawned resumer may hold the lock right now; a daemon
  // outlives it, so wait for the lock instead of dying. The watcher MUST keep
  // ticking during the wait: it only records stops (its own state lock covers
  // that), and a stop left unread past the freshness window is lost for good.
  const tickWatcher = async () => {
    if (!watcher || !getConfig('guiWatch')) return;
    try { await watcher.tick(); } catch (err) { log(`watcher tick failed: ${err.message}`); }
  };
  let lockWaits = 0;
  while (!acquireSingleton()) {
    if (!persistent) { log('another resumer is running — exiting'); return 0; }
    if (signal?.aborted) return 0;
    await tickWatcher();
    lockWaits += 1;
    if (shouldLogLockWait(lockWaits)) log('another resumer holds the lock — daemon waiting');
    await sleep(pollInterval);
  }
  updateState(state => { state.resumerPid = process.pid; });
  // Stamp the build — a transient resumer waits out the whole reset and can
  // easily be older than the package on disk. See the monitor's start line.
  log(`resumer started (pid ${process.pid}${persistent ? ', persistent' : ''}, unsnooze ${PKG_VERSION})`);
  const deferCounts = new Map();

  try {
    for (;;) {
      if (signal?.aborted) { log('shutdown requested — resumer exiting'); return 0; }

      // Version-skew hand-off. A transient resumer is spawned at the stop and
      // waits out the whole reset — hours — so an `npm i -g` landing mid-wait
      // leaves the process that SENDS THE WAKE running deleted code. Nothing
      // supervises it, so it replaces itself. The daemon is exempt: launchd/
      // systemd own its restart and bin/unsnooze.js already aborts it on skew;
      // forking a rival from under a supervisor would just fight the unit.
      //
      // Release the singleton BEFORE the replacement starts. acquireSingleton
      // honors a live holder, so a child that starts while we still hold the
      // lock exits on sight and we would end up with no resumer at all.
      if (!persistent && versionSkewed()) {
        const handed = await restartOnVersionSkew({
          args: ['_resumer'], spawner, skewed: () => true, log, binPath: handoffBin,
          // Released only once the hand-off is actually going ahead — never
          // for one the pre-flight already ruled out.
          beforeSpawn: () => {
            releaseSingleton();
            updateState(state => { if (state.resumerPid === process.pid) state.resumerPid = null; });
          },
        });
        if (handed) return 0;
        // Hand-off refused or failed: take the lock back rather than keep
        // resuming unlocked, where a second resumer could dispatch the same
        // record. Idempotent when beforeSpawn never ran — we still hold it.
        acquireSingleton();
        updateState(state => { state.resumerPid = process.pid; });
      }

      await tickWatcher();

      // Pre-wall usage warnings (1.13) — after watcher so samples are fresh.
      try {
        await tickUsageWarnings();
      } catch (err) {
        log(`usage warn tick failed: ${err.message}`);
      }

      // Window priming (experimental) — not awaited: a prime is a model call
      // of up to minutes, and resumes must not queue behind it. tickPrime
      // claims the day before running, so later ticks cannot double-fire.
      import('./prime.js')
        .then(({ tickPrime }) => tickPrime())
        .catch(err => log(`prime tick failed: ${err.message}`));

      // Scheduled cleanup: age prune + pane-aware sweep + abandon stale stops.
      try {
        updateState(state => { prune(state); return state; });
        await sweepRecords({ resolveMux });
        await markStaleAbandoned({ resolveMux });
        await autoReapIfEnabled({ resolveMux });
      } catch (err) {
        log(`cleanup tick failed: ${err.message}`);
      }

      // Reconcile manual/provider retries before waiting/attempt-cap decisions.
      // dispatchOne repeats this immediately before acting to close the race.
      for (const rec of activeStopped()) {
        finishIfAgentProgressed(rec, getAgent(rec.agent));
      }

      const stopped = activeStopped();
      const resuming = Object.values(readState().sessions).filter(s => s.status === 'resuming');
      // Additive: a pending/launching prompt-queue entry keeps a transient
      // resumer alive the same way a stopped/resuming session record does —
      // this can only make the loop live LONGER, never exit earlier (the
      // original session-only condition is untouched, just AND-ed with this).
      const queuePending = readState().promptQueue.some(e => ['pending', 'launching'].includes(e.status));
      if (stopped.length === 0 && resuming.length === 0 && !queuePending && !persistent) {
        log('no pending sessions — resumer exiting');
        return 0;
      }

      const due = dueForDispatch().filter(s => (s.attempts || 0) < MAX_RESUME_ATTEMPTS);
      // Anything over the attempts cap is dead — mark failed so we can exit.
      for (const s of dueForDispatch()) {
        if ((s.attempts || 0) >= MAX_RESUME_ATTEMPTS) {
          // Keep the last attempt's reason: this is the state `unsnooze status`
          // shows after the "gave up" notification, and "exceeded" alone does
          // not say that every revival died with `spawn codex ENOENT` (#25).
          const applied = transitionStopEpisode(s, 'failed', {
            lastError: s.lastError
              ? `max resume attempts exceeded — last: ${s.lastError}`
              : 'max resume attempts exceeded',
            verifyRetries: 0,
            resumeEpisodeAt: null,
          }, { expect: ['stopped'] });
          if (!applied) continue;
          log(`${s.key}: giving up after ${s.attempts} attempts`);
          notify('unsnooze gave up ⚠️', `${s.cwd}: ${s.attempts} resume attempts failed — check \`unsnooze status\``, { context: ctxOf(s), priority: 4 });
        }
      }

      const dispatched = [];
      for (const rec of due) {
        const result = await dispatchOne(rec, { mux: resolveMux(rec), resolveMux });
        const routed = routeDispatchOutcome(result, rec, deferCounts);
        if (routed.waitBusy) await sleep(BUSY_DEFER_MS);
        if (routed.verify) dispatched.push(rec.key);
        if (!routed.verify) continue;
        if (due.indexOf(rec) < due.length - 1) await sleep(STAGGER_MS);
      }

      const verifying = [...new Set([...resuming.map(rec => rec.key), ...dispatched])];
      if (verifying.length > 0) {
        await sleep(VERIFY_DELAY_MS);
        for (const key of verifying) await verifyOne(key, { resolveMux });
      }

      // Prompt queue delivery — strictly AFTER session dispatch/verify above,
      // and in its own try/catch, so a queue bug can never skip or delay a
      // session resume. Lazy dynamic import: prompt-queue.js statically
      // imports awaitReadyAndSend/retryBackoffMs from this module, so a
      // static import here would cycle. `queueMux` lets callers (tests) pin
      // a fake multiplexer for the queue path; the default lets
      // tickPromptQueue resolve its own (only touched when work exists).
      try {
        const { tickPromptQueue } = await import('./prompt-queue.js');
        await tickPromptQueue(queueMux ? { mux: queueMux } : {});
      } catch (err) {
        log(`prompt queue tick failed: ${err.message}`);
      }

      await sleep(pollInterval);
    }
  } finally {
    releaseSingleton();
    updateState(state => { if (state.resumerPid === process.pid) state.resumerPid = null; });
  }
}

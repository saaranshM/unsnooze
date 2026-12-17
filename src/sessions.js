// Lookup helpers for Claude Code's transcript store (~/.claude/projects/).
// Used to backfill sessionId when detection came from pane scraping and the
// StopFailure hook didn't supply one, and to estimate a session's context
// size before waking it (contextGuard). Rate-limit banner reads live in
// watchers/claude.js (latestRateLimitFromTranscript).

import { readdirSync, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { CLAUDE_DIR } from './config.js';
import { pidAlive } from './spawn.js';
import { processBirth } from './lease.js';

// Claude Code maps a cwd to a project dir by replacing every '/' and '.' with '-'.
export function dashCwd(cwd) {
  return cwd.replace(/[/.]/g, '-');
}

export function projectDir(cwd) {
  return join(CLAUDE_DIR, 'projects', dashCwd(cwd));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;

// Newest transcript (by mtime) for a cwd = the session most recently active
// there. aroundTs (optional) requires the transcript to have been touched
// within 30 min of the detection time, to avoid grabbing an unrelated session.
export function latestSessionId(cwd, aroundTs = null) {
  let entries;
  try {
    entries = readdirSync(projectDir(cwd));
  } catch {
    return null;
  }
  let best = null;
  for (const name of entries) {
    if (!UUID_RE.test(name)) continue;
    let mtime;
    try { mtime = statSync(join(projectDir(cwd), name)).mtimeMs; } catch { continue; }
    if (aroundTs != null && Math.abs(mtime - aroundTs) > 30 * 60_000) continue;
    if (!best || mtime > best.mtime) best = { id: name.slice(0, -6), mtime };
  }
  return best ? best.id : null;
}

// sessionId lands here straight off a hook payload / transcript record and is
// used as a path component — the same untrusted-value-as-filename shape the
// statusline shim had, on the channel everyone has enabled. dashCwd already
// sanitizes the cwd half; a '/' or a '..' in the id half would walk this read
// out of the projects tree.
//
// Deliberately a filename-shape check rather than UUID_RE: that regex is the
// right gate for *discovering* transcripts (it reads Claude's own directory
// listing) but the wrong one here, where the id arrives from an agent whose
// naming we do not own. Requiring a uuid would silently turn off the context
// guard for any session named otherwise; requiring a safe component closes
// the traversal either way. '.' and '..' are harmless: the '.jsonl' suffix
// makes them ordinary filenames. Returns null for anything else, which every
// caller already reports as "no transcript".
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

// Claude's own registry of its running processes: one <pid>.json per process,
// naming the conversation it has open. A record can outlive its process.
const REGISTRY_DIR = join(CLAUDE_DIR, 'sessions');

// The registry of the Claude a record came from: a sandboxed or second
// install keeps its own (rec.env.CLAUDE_CONFIG_DIR), not this process's.
export function registryDir(claudeConfigDir = null) {
  return claudeConfigDir ? join(claudeConfigDir, 'sessions') : REGISTRY_DIR;
}

// Whether the live process at record.pid is the one the record was written
// by, as lease.js checks a lease: a recycled pid has a later start. Claude
// writes procStart as `ps -o lstart` in UTC on macOS; it is compared as a
// time when both sides read as one, exactly when both are raw counters
// (Linux starttime), and trusted when this host cannot tell (no procStart,
// no birth time, or forms that do not compare).
export function sameRegistryProcess(record, birthOf = processBirth) {
  if (record?.procStart == null) return true;
  const birth = birthOf(record.pid);
  if (birth == null) return true;
  const recorded = String(record.procStart).trim();
  const actual = String(birth).trim();
  if (recorded === actual) return true;
  const counters = [recorded, actual].filter(v => /^\d+$/.test(v)).length;
  if (counters === 2) return false;
  if (counters === 1) return true;
  const recordedAt = Date.parse(`${recorded} UTC`);
  const actualAt = Date.parse(actual);   // lstart is local time
  if (!Number.isFinite(recordedAt) || !Number.isFinite(actualAt)) return true;
  return Math.abs(recordedAt - actualAt) < 1000;
}

function registryRecords(sessionId, dir) {
  if (!sessionId) return [];
  let names;
  try { names = readdirSync(dir); } catch { return []; }
  const records = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let record;
    try { record = JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch { continue; }
    if (record?.sessionId === sessionId && Number.isInteger(record.pid)) records.push(record);
  }
  return records;
}

// The Claude Code processes drawing this conversation in a terminal. This is
// how a multiplexer that cannot see agent session ids itself (herdr-core) finds
// the terminal a conversation is open in. Only the terminal UI counts
// (entrypoint "cli", or no entrypoint from a Claude older than the field): a
// Claude driven by another program (`claude rc`, the SDK: "sdk-cli") has no
// screen to type into, and its terminal belongs to that program. Liveness is
// the caller's business.
export function claudeTerminalPids(sessionId, dir = REGISTRY_DIR) {
  return registryRecords(sessionId, dir)
    .filter(record => record.entrypoint === undefined || record.entrypoint === 'cli')
    .map(record => record.pid);
}

// Whether `claude rc` (Remote Control) is hosting this conversation. rc runs
// each session as a long-lived SDK child that it alone drives and that waits
// out a limit stop, so reopening the conversation elsewhere would make a second
// live copy of it. Such a child is the record with a bridgeSessionId that is
// not the terminal UI: a TUI with /remote-control switched on has a bridge id
// too, but it is still the terminal's to resume. `claude -p` and unsnooze's own
// headless revival are "sdk-cli" without a bridge, held by nothing once they stop.
// The pid must still be that process: a record left by a crashed rc names a
// pid the system may since have handed to something else.
export function heldByRemoteControl(sessionId, dir = REGISTRY_DIR, isAlive = pidAlive, birthOf = processBirth) {
  return registryRecords(sessionId, dir).some(record => record.bridgeSessionId
    && record.entrypoint !== undefined && record.entrypoint !== 'cli' && isAlive(record.pid)
    && sameRegistryProcess(record, birthOf));
}

export function transcriptPath(cwd, sessionId, { claudeDir = CLAUDE_DIR } = {}) {
  const id = String(sessionId ?? '');
  if (!SAFE_SESSION_ID_RE.test(id)) return null;
  return join(claudeDir, 'projects', dashCwd(cwd), `${id}.jsonl`);
}

export function claudeRecordEnv(env = process.env) {
  if (!env.CLAUDE_CONFIG_DIR) return null;
  return {
    CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR,
    ...(env.CLAUDE_SECURESTORAGE_CONFIG_DIR != null
      ? { CLAUDE_SECURESTORAGE_CONFIG_DIR: env.CLAUDE_SECURESTORAGE_CONFIG_DIR }
      : {}),
  };
}

export function approxTokens(n) {
  return n >= 1000 ? `~${Math.round(n / 1000)}k` : `~${n}`;
}

// Current context size of a session ≈ the last assistant entry's usage block:
// everything the API read on that turn (fresh + cached) plus what it wrote.
// Tail-read only — transcripts reach tens of MB — doubling the window until a
// usage entry appears or maxWindow is hit. null = unknown (missing file, no
// usage found); callers skip the guard, like workspaceFingerprint's null.
export function lastUsageTokens(path, {
  window = 256 * 1024,
  maxWindow = 4 * 1024 * 1024,
  afterMs = null,
} = {}) {
  let fd;
  try {
    const { size } = statSync(path);
    fd = openSync(path, 'r');
    for (;;) {
      const len = Math.min(window, size);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      let text = buf.toString('utf-8');
      if (len < size) text = text.slice(text.indexOf('\n') + 1);   // drop the partial first line
      const lines = text.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (entry.isSidechain === true) continue;   // subagent traffic doesn't ride the main context
        if (afterMs != null && entry.isApiErrorMessage === true && entry.error === 'rate_limit') {
          // The newest main-context outcome is another stop, so an older
          // successful turn cannot prove that the current episode resumed.
          return null;
        }
        if (afterMs != null && (entry.isApiErrorMessage === true
          || entry.type !== 'assistant' || entry.message?.role !== 'assistant')) continue;
        const u = entry.message?.usage;
        if (!u || typeof u !== 'object') continue;
        const sum = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0)
          + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0);
        if (sum <= 0) continue;   // zero-sum = synthetic/error entry, keep scanning
        if (afterMs == null) return sum;
        const at = entry.timestamp ? Date.parse(entry.timestamp) : NaN;
        if (Number.isFinite(at) && at > afterMs) return sum;
        // Lines are chronological. Once the newest timestamped main-context
        // usage is at/before the cutoff, no older entry can prove progress.
        if (Number.isFinite(at)) return null;
      }
      if (len >= size || window >= maxWindow) return null;
      window = Math.min(window * 2, maxWindow);
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Durable evidence that Claude's parent context received a non-error response
// after a recorded stop. Desktop records may live under an isolated
// CLAUDE_CONFIG_DIR rather than the global ~/.claude tree.
export function hasClaudeParentUsageAfter(rec, afterMs) {
  if (!rec?.cwd || !rec?.sessionId || !Number.isFinite(afterMs)) return false;
  const path = transcriptPath(rec.cwd, rec.sessionId, {
    claudeDir: rec.env?.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || CLAUDE_DIR,
  });
  return lastUsageTokens(path, { afterMs }) != null;
}

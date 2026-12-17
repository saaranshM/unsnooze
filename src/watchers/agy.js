// Antigravity CLI (agy) log watcher (#69). agy never writes a quota stop to
// history.jsonl or its conversation transcripts; the only durable record is
// the glog file every CLI process writes at
// ~/.gemini/antigravity-cli/log/cli-YYYYMMDD_HHMMSS.log:
//
//   I1201 21:57:12.101  1 manager.go:555] Initializing CLI store manager for workspace /path
//   I1201 21:57:15.002 77 server.go:..] Forwarding user message to conversation <uuid>
//   E1201 21:57:18.375826     793 errorreport.go:282] agent executor error: ...
//     transport error (ResourceExhausted, HTTP 429): Individual quota reached. ...
//     Resets in 3h32m38s.: RESOURCE_EXHAUSTED (code 429): Individual quota
//     reached. ... Resets in 3h32m38s.
//
// These are plain-text glog lines, not JSONL. The workspace and conversation
// id are logged before the error, usually in lines an earlier tick already
// consumed, so they are read back from the file itself.

import { openSync, readSync, closeSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { detectLimit, overloadMatch } from '../patterns.js';
import { patterns } from '../agents/agy.js';
import { PANE_SCAN_LINES } from '../config.js';

export const GLOG_FILE_RE = /^cli-(\d{4})(\d{2})(\d{2})_(\d{6})\.log$/;

// "E1201 21:57:18.375826     793 file.go:282] message"
const GLOG_LINE_RE = /^([IWEF])(\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s+\d+\s+[^\]]*\]\s?(.*)$/;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CONVERSATION_RE = new RegExp(
  `(?:(?:Created|Resuming|Streaming) conversation|Forwarding user message to conversation|cascade_id:)\\s*"?(${UUID})`, 'i');
const STORE_WORKSPACE_RE = /Initializing CLI store manager for workspace (.+?)\s*$/;
const BACKEND_WORKSPACE_RE = /Creating CLI server backend:.*?\bworkspaceDirs=\[([^\]]*)\]/;
// The 429 text repeats on one line after this marker; the last copy is the
// cleanest banner to hand to the reset parser.
const LAST_COPY_RE = /RESOURCE_EXHAUSTED(?:\s*\(code 429\))?:\s*/g;

// Context read-back bounds: the workspace is logged at startup (head of the
// file), the conversation id shortly before the error (just above it).
const HEAD_BYTES = 256 * 1024;
const BEFORE_BYTES = 1024 * 1024;

export function parseGlogLine(line) {
  const m = GLOG_LINE_RE.exec(line);
  if (!m) return null;
  const [, level, mo, dd, hh, mi, ss, frac, message] = m;
  return {
    level,
    month: Number(mo), day: Number(dd),
    hour: Number(hh), minute: Number(mi), second: Number(ss),
    ms: frac ? Math.floor(Number(`0.${frac}`) * 1000) : 0,
    message,
  };
}

// glog stamps carry no year and no zone: they are the machine's local time.
// The year comes from the file name (cli-YYYYMMDD_…, the process start), plus
// one when the line's month is earlier than the start month (the process ran
// across New Year). Falls back to the file's mtime year when the name has none.
export function glogTimestampMs(parsed, path, { mtimeMs } = {}) {
  if (!parsed) return null;
  const name = GLOG_FILE_RE.exec(basename(path || ''));
  let year, startMonth;
  if (name) { year = Number(name[1]); startMonth = Number(name[2]); }
  else if (Number.isFinite(mtimeMs)) { year = new Date(mtimeMs).getFullYear(); startMonth = parsed.month; }
  else return null;
  if (parsed.month < startMonth) year += 1;
  const t = new Date(year, parsed.month - 1, parsed.day, parsed.hour, parsed.minute, parsed.second, parsed.ms);
  // new Date() rolls an impossible "0231" into March; refuse it instead.
  if (t.getMonth() !== parsed.month - 1 || t.getDate() !== parsed.day) return null;
  return t.getTime();
}

// One glog line → quota hit or null. Only E-level lines count: the same text
// at I/W level is the CLI describing a retry, not the failed turn.
export function parseQuotaLine(line) {
  const g = parseGlogLine(line);
  if (!g || g.level !== 'E') return null;
  if (overloadMatch(g.message, patterns.overloadPatterns)) return null;   // 503 capacity: transient, not quota
  let text = g.message;
  let last = null;
  for (const m of text.matchAll(LAST_COPY_RE)) last = m;
  if (last && last.index + last[0].length < text.length) text = text.slice(last.index + last[0].length);
  const d = detectLimit(text, PANE_SCAN_LINES, patterns);
  if (!d.hit) return null;
  return { glog: g, limitType: d.limitType, resetLine: d.resetLine };
}

function workspaceOf(line) {
  const store = STORE_WORKSPACE_RE.exec(line);
  if (store) return store[1];
  const backend = BACKEND_WORKSPACE_RE.exec(line);
  return backend && backend[1].trim() ? backend[1].trim() : null;
}

function readSlice(fd, from, to) {
  const buf = Buffer.alloc(Math.max(0, to - from));
  let read = 0;
  while (read < buf.length) {
    const n = readSync(fd, buf, read, buf.length - read, from + read);
    if (n <= 0) break;
    read += n;
  }
  return buf.subarray(0, read).toString('utf-8');
}

// Lines of the file before `offset` (the start of the current batch): the
// head, where the workspace is, and the stretch just above the batch, where
// the conversation id is. Bounded for a long-running process's big log.
function linesBefore(path, offset) {
  if (!path || !(offset > 0)) return [];
  let fd;
  try {
    fd = openSync(path, 'r');
    if (offset <= HEAD_BYTES + BEFORE_BYTES) return readSlice(fd, 0, offset).split('\n');
    const head = readSlice(fd, 0, HEAD_BYTES).split('\n');
    head.pop();   // cut mid-line
    const near = readSlice(fd, offset - BEFORE_BYTES, offset).split('\n');
    near.shift();
    return [...head, ...near];
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Appended glog lines → at most one stop candidate: the newest quota error in
// the batch. errorreport.go logs each failure twice in a row, so a batch holds
// duplicates of one event; the newest governs, as for Codex rollouts.
export function parseGlogLines(lines, { path, offset = 0 } = {}) {
  let hitAt = -1;
  let hit = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    hit = parseQuotaLine(lines[i]);
    if (hit) { hitAt = i; break; }
  }
  if (!hit) return null;

  const before = linesBefore(path, offset);
  const all = [...before, ...lines];
  const at = before.length + hitAt;
  let cwd = null;
  let sessionId = null;
  for (let i = at; i >= 0 && (!cwd || !sessionId); i--) {
    cwd ||= workspaceOf(all[i]);
    sessionId ||= CONVERSATION_RE.exec(all[i])?.[1] || null;
  }
  // A brand-new conversation can be named only after its first turn fails.
  for (let i = at + 1; i < all.length && !sessionId; i++) {
    sessionId = CONVERSATION_RE.exec(all[i])?.[1] || null;
  }

  let mtimeMs;
  try { mtimeMs = statSync(path).mtimeMs; } catch { /* undatable beyond the line */ }
  const timestampMs = glogTimestampMs(hit.glog, path, { mtimeMs }) ?? (Number.isFinite(mtimeMs) ? mtimeMs : null);
  return {
    sessionId,
    cwd,
    limitType: hit.limitType,
    resetLine: hit.resetLine,
    timestampMs,
  };
}

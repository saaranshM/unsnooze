// Google Antigravity CLI adapter (`agy`) — EXPERIMENTAL.
//
// agy is the closed-source Go successor to Gemini CLI (which stopped serving
// individual accounts 2026-06-18). Limits: rolling ~5h "sprint" window plus a
// weekly cap, metered per model. The banner strings here come from Google
// forum reports, not source ("Model quota limit exceeded", "Refreshes in
// 6 days and 18 hours") — grok-bar experimental; improve via `unsnooze report`.
//
// 503 MODEL_CAPACITY_EXHAUSTED is provider capacity (transient), NOT a user
// quota — it takes the overload path.
//
// Deferred by design: the hooks.json channel (schema drifted between builds)
// and the loopback RetrieveUserQuotaSummary endpoint (authoritative per-meter
// resetTime) — the latter is the natural future resetProbe seam.
//
// No latestBannerAt: history.jsonl only records prompts, never banners, so its
// newest timestamp can predate the banner by hours. Anchoring a relative
// "Resets in 3h" to it fires the wake early. Countdowns anchor to scrape time.

import { openSync, readSync, closeSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const AGY_DIR = () => process.env.UNSNOOZE_AGY_DIR || join(homedir(), '.gemini', 'antigravity-cli');
const SESSION_RECENCY_MS = 5 * 60 * 60 * 1000;

const LIMIT_ANCHORS = [
  /Individual quota reached/i,
  /Model quota limit exceeded/i,
  /RESOURCE_EXHAUSTED/,
  /quota (?:limit )?exceeded/i,
];

export const patterns = {
  bannerWraps: true,
  limitPatterns: LIMIT_ANCHORS,
  // "Refreshes in 6 days and 18 hours" renders near the quota banner; anchors
  // double as reset lines for the API-key single-line renders.
  resetPatterns: [
    /Refreshes\s+in/i,
    /Resets\s+in/i,
    /\b(?:Resets|Refreshes)(?:\s+in)?\s*$/i,
    ...LIMIT_ANCHORS,
  ],
  weeklyPatterns: [
    /Refreshes\s+in\s+\d+\s+days?/i,
    /(?:Refreshes|Resets)\s+in\s+\d+(?:\.\d+)?\s*(?:days?|d)(?![a-z])/i,
  ],
  fiveHourPatterns: [
    /(?:Refreshes|Resets)\s+in\s+\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/i,
  ],
  busyPatterns: [
    /esc to interrupt/i,
    /attempt \d+\/\d+/i,
  ],
  idleRegex: /[›❯>]/,
  overloadPatterns: [/MODEL_CAPACITY_EXHAUSTED/i, /503.*(?:capacity|exhausted)/i],
  transientPatterns: [/MODEL_CAPACITY_EXHAUSTED/i],
  terminalPatterns: [/not logged into Antigravity/i],   // auth, not quota — notify only
};

// ~/.gemini/antigravity-cli/history.jsonl indexes all conversations. Schema is
// undocumented (and a SQLite migration is rumored) — parse the tail
// tolerantly. A workspace can have multiple live conversations, so when the
// caller supplies a detection time, use an id only if exactly one conversation
// appears in recent history. Otherwise the live pane can still be resumed in
// place; if it has disappeared, the adapter falls back to --continue.
function tailBytes(path, bytes = 64 * 1024) {
  let fd;
  try {
    const size = statSync(path).size;
    fd = openSync(path, 'r');
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    const n = readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf-8', 0, n);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function latestSessionId(cwd, aroundTs = null, agyDir = AGY_DIR()) {
  const text = tailBytes(join(agyDir, 'history.jsonl'));
  if (!text) return null;
  const lines = text.split('\n').filter(l => l.trim());
  const recentIds = new Set();
  let latestId = null;
  let hasTimestamp = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    if (!entry || typeof entry !== 'object') continue;
    if (!Object.values(entry).some(v => v === cwd)) continue;
    const id = entry.conversation_id ?? entry.conversationId ?? entry.id;
    if (typeof id !== 'string' || !id) continue;
    latestId ||= id;
    const timestamp = typeof entry.timestamp === 'number'
      ? entry.timestamp
      : typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
    if (Number.isFinite(timestamp)) {
      hasTimestamp = true;
      if (Number.isFinite(aroundTs) && Math.abs(aroundTs - timestamp) <= SESSION_RECENCY_MS) {
        recentIds.add(id);
      }
    }
  }
  if (!Number.isFinite(aroundTs) || !hasTimestamp) return latestId;
  return recentIds.size === 1 ? recentIds.values().next().value : null;
}

export default {
  id: 'agy',
  name: 'Antigravity CLI (Google)',
  bin: process.env.UNSNOOZE_AGY_BIN || 'agy',
  experimental: true,
  patterns,
  menu: null,
  // `agy --conversation=<id>` resumes (printed by agy itself on exit);
  // `--continue` reopens the most recent conversation (verified in agy --help).
  //
  // canType: false (headless — no pane to type into): the TUI's idle prompt
  // can never be scraped or typed into, so the prompt rides in argv through
  // print mode instead: `agy --conversation=<id> -p "<prompt>"` runs one turn
  // of that conversation non-interactively (#69). `-p` takes the prompt as its
  // value (a bare `-p` is rejected, verified against agy 1.5.x), and
  // resumeExtraArgs go before it so they stay flags.
  resumeArgs(sessionId, message, { canType = true } = {}) {
    const args = sessionId ? [`--conversation=${sessionId}`] : ['--continue'];
    if (canType) return { args, messageViaPane: true };
    if (!message) return { args, messageViaPane: false };
    return { args: [...args, '-p', message], messageViaPane: false, extraArgsAt: args.length };
  },
  // v1: every agent launches the bare TUI and gets the prompt typed once idle.
  launchArgs(message) { return { args: [], messageViaPane: true }; },
  latestSessionId,
  isForegroundCommand(cmd) {
    return cmd === 'agy' || cmd === 'antigravity' || cmd === 'node' || cmd === 'unsnooze';
  },
};

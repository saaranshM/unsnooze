// Kimi CLI adapter (MoonshotAI/kimi-cli, command `kimi`) — EXPERIMENTAL.
//
// Limits (researched 2026-07): rolling 5-hour window + weekly quota (7 days
// from subscription date); a concurrency throttle returns the SAME 429. The
// CLI retries 429/5xx three times within seconds, then stops with a red
// "LLM provider error: Error code: 429 - {...rate_limit_reached_error...}"
// line. The 429 body carries NO reset time → 5h fallback + verify loop.
// Known limitation: a weekly limit burns fallback attempts until the resumer
// gives up (a future resetProbe against GET api.kimi.com/coding/v1/usages
// would fix that).
//
// Kimi Code 2.x uses ~/.kimi-code, session_<uuid> ids and --session, unlike
// the Python CLI below. Its main-agent wire provides durable stop/progress
// evidence, even when the error scrolls behind the /usage panel.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { codeSession, codeDetection, hasCodeProgressAfter, readCodeState } from './kimi-code.js';

const KIMI_DIR = () => process.env.UNSNOOZE_KIMI_DIR || join(homedir(), '.kimi');

const LIMIT_ANCHORS = [
  /rate_limit_reached_error/i,
  /LLM provider error:.*429/i,
  /receiving too many requests at the moment/i,
  /^\s*(?:Error: \[provider\.api_error\]|[●•]?\s*Goal paused after provider API error:)\s*429\s+You['’]ve reached your (?:5[- ]hour|weekly|monthly) usage limit/i,
];

export const patterns = {
  limitPatterns: LIMIT_ANCHORS,
  // The 429 render is one line with no reset text — anchors double as reset
  // lines and time-parser falls back to the 5h default.
  resetPatterns: [...LIMIT_ANCHORS],
  weeklyPatterns: [/weekly usage limit/i],
  fiveHourPatterns: [/5[- ]hour usage limit/i],
  // Fast in-CLI retries ("Retrying after rate limit · attempt 2/3 · 1.2s")
  // resolve within seconds — never inject keys during them.
  busyPatterns: [
    /Retrying after rate limit/i,
    /attempt \d+\/\d+/i,
    /esc to interrupt/i,
  ],
  idleRegex: /[›❯>]/,
  overloadPatterns: [/LLM provider error:.*5\d\d/i, /Retrying after rate limit/i],
  transientPatterns: [/Retrying after rate limit/i],
  // 402: no reset exists — notify-only.
  terminalPatterns: [/Membership expired/i],
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Sessions live in ~/.kimi/sessions/<md5(cwd)>/<uuid>/.
function sessionsDirFor(cwd, kimiDir) {
  return join(kimiDir, 'sessions', createHash('md5').update(cwd).digest('hex'));
}

// sessionId comes from a hook payload and is used as a path component here.
// The result only picks `-r <id>` over `--continue` and the id travels as
// argv with no shell, so the exposure is an existence oracle rather than a
// traversal — but it is the same shape as transcriptPath's, and the same
// filename-shape gate closes it.
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function sessionExists(sessionId, kimiDir) {
  if (!SAFE_SESSION_ID_RE.test(String(sessionId ?? ''))) return false;
  let hashes;
  try { hashes = readdirSync(join(kimiDir, 'sessions')); } catch { return false; }
  return hashes.some(h => existsSync(join(kimiDir, 'sessions', h, sessionId)));
}

// ~/.kimi/kimi.json maps each workdir to its last-used session. The exact
// entry shape is undocumented — accept a bare id or any uuid-valued field.
function sessionFromKimiJson(cwd, kimiDir) {
  try {
    const meta = JSON.parse(readFileSync(join(kimiDir, 'kimi.json'), 'utf-8'));
    const entry = meta?.work_dirs?.[cwd];
    if (typeof entry === 'string' && UUID_RE.test(entry)) return entry;
    if (entry && typeof entry === 'object') {
      for (const v of Object.values(entry)) {
        if (typeof v === 'string' && UUID_RE.test(v)) return v;
      }
    }
  } catch { /* missing or unreadable — fall through */ }
  return null;
}

export function latestSessionId(cwd, aroundTs = null, kimiDir = KIMI_DIR()) {
  // An explicit legacy directory is authoritative for existing installs/tests.
  if ((!process.env.UNSNOOZE_KIMI_DIR || process.env.UNSNOOZE_KIMI_CODE_DIR) && arguments.length < 3) {
    const code = codeSession({ cwd });
    if (code) return code.id;
  }
  const fromMeta = sessionFromKimiJson(cwd, kimiDir);
  if (fromMeta) return fromMeta;

  const dir = sessionsDirFor(cwd, kimiDir);
  let entries;
  try { entries = readdirSync(dir); } catch { return null; }
  let best = null;
  for (const name of entries) {
    if (!UUID_RE.test(name)) continue;
    let mtime;
    try { mtime = statSync(join(dir, name)).mtimeMs; } catch { continue; }
    if (aroundTs != null && Math.abs(mtime - aroundTs) > 30 * 60_000) continue;
    if (!best || mtime > best.mtime) best = { id: name, mtime };
  }
  return best ? best.id : null;
}

export default {
  id: 'kimi',
  name: 'Kimi CLI',
  bin: process.env.UNSNOOZE_KIMI_BIN || 'kimi',
  experimental: true,
  patterns,
  detectLimit: codeDetection,
  hasProgressAfter: hasCodeProgressAfter,
  isBusy(_text, rec) { return readCodeState(rec)?.busy || false; },
  menu: null,
  // `kimi -r <id> -p "<msg>"` carries the prompt in argv. Guard: a missing id
  // makes kimi silently create a NEW session, so verify it exists on disk and
  // otherwise use --continue (kimi scopes that to the cwd itself).
  resumeArgs(sessionId, message, { canType = false, cwd } = {}) {
    const code = codeSession({ cwd, sessionId });
    if (code) {
      return {
        args: ['--session', code.id, ...(canType ? [] : ['--prompt', message])],
        messageViaPane: canType,
      };
    }
    // Never silently continue a different conversation for a missing Code id
    // (archived, deleted, or UNSNOOZE_KIMI_DIR set without
    // UNSNOOZE_KIMI_CODE_DIR). Refuse structurally rather than throw: the
    // resumer marks this one record failed and keeps going for every agent.
    if (sessionId?.startsWith('session_')) {
      return { refuse: `Kimi Code session ${sessionId} not found (archived or deleted?)`
        + ' — not continuing a different conversation; resume it by hand' };
    }
    const valid = sessionId && sessionExists(sessionId, KIMI_DIR());
    return {
      args: valid ? ['-r', sessionId, '-p', message] : ['--continue', '-p', message],
      messageViaPane: false,
    };
  },
  // v1: every agent launches the bare TUI and gets the prompt typed once idle.
  launchArgs(message) { return { args: [], messageViaPane: true }; },
  latestSessionId,
  isForegroundCommand(cmd) {
    // /i: macOS framework builds report "Python" (verified via tmux
    // pane_current_command against the real pipx install).
    return cmd === 'kimi' || cmd === 'node' || cmd === 'unsnooze' || /^python(\d(\.\d+)?)?$/i.test(cmd);
  },
};

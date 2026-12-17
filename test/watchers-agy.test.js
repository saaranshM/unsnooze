// Antigravity CLI (agy) glog watcher (#69): quota stops are only ever written
// to ~/.gemini/antigravity-cli/log/cli-YYYYMMDD_HHMMSS.log as plain-text glog
// E lines. Fixtures follow the real log reported in the issue.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIR = mkdtempSync(join(tmpdir(), 'unsnooze-agy-watch-test-'));
process.env.UNSNOOZE_STATE_DIR = join(DIR, 'state');
process.env.UNSNOOZE_NOTIFICATIONS = 'off';

const { parseGlogLines, parseQuotaLine, parseGlogLine, glogTimestampMs } = await import('../src/watchers/agy.js');
const { createWatcher, agySource, defaultSources } = await import('../src/watcher.js');
const { parseResetTime } = await import('../src/time-parser.js');

after(() => rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const CONV = '3c9a1f2e-5b6d-4e7f-8a9b-0c1d2e3f4a5b';
const WS = '/Users/dev/My Projects/app';
const QUOTA = 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h32m38s.';
const WAIT_MS = (3 * 3600 + 32 * 60 + 38) * 1000;

// glog stamp for a local Date: "MMDD HH:MM:SS.micros".
function stamp(d) {
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.375826`;
}
function fileName(d) {
  const p = n => String(n).padStart(2, '0');
  return `cli-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.log`;
}
const quotaLine = d =>
  `E${stamp(d)}     793 errorreport.go:282] agent executor error: generating and executing: transport error (ResourceExhausted, HTTP 429): ${QUOTA}: RESOURCE_EXHAUSTED (code 429): ${QUOTA}`;
const startup = d => [
  `I${stamp(d)}       1 server.go:313] Creating CLI server backend: product=antigravity workspaceDirs=[${WS}] appDataDir=/Users/dev/.gemini/antigravity-cli languageServer=true`,
  `I${stamp(d)}       1 manager.go:555] Initializing CLI store manager for workspace ${WS}`,
];
const forwarding = d => `I${stamp(d)}      77 server.go:2100] Forwarding user message to conversation ${CONV}`;

test('parses the issue\'s quota E line into a 5h stop with the exact countdown', () => {
  const hit = parseQuotaLine(quotaLine(new Date(2026, 11, 1, 21, 57, 18)));
  assert.ok(hit);
  assert.equal(hit.limitType, '5h');
  // The line repeats the banner; only the last copy is kept.
  assert.equal((hit.resetLine.match(/Individual quota reached/g) || []).length, 1);
  const p = parseResetTime(hit.resetLine);
  assert.equal(p.relative, true);
  assert.equal(p.waitMs, WAIT_MS);
});

test('non-error levels, auth errors and 503 capacity are not quota stops', () => {
  const d = new Date(2026, 11, 1, 21, 57, 18);
  assert.equal(parseQuotaLine(quotaLine(d).replace(/^E/, 'I')), null);
  assert.equal(parseQuotaLine(`E${stamp(d)}     101 errorreport.go:224] error getting token source: You are not logged into Antigravity.`), null);
  assert.equal(parseQuotaLine(`E${stamp(d)}     101 errorreport.go:282] agent executor error: MODEL_CAPACITY_EXHAUSTED (code 503): capacity exhausted, try again later`), null);
  assert.equal(parseQuotaLine('not a glog line at all'), null);
});

test('glog stamps are local time, dated from the file name (and across New Year)', () => {
  const g = parseGlogLine(quotaLine(new Date(2026, 11, 1, 21, 57, 18)));
  assert.equal(glogTimestampMs(g, '/x/cli-20261201_215712.log'),
    new Date(2026, 11, 1, 21, 57, 18, 375).getTime());
  const jan = parseGlogLine(quotaLine(new Date(2027, 0, 1, 0, 5, 0)));
  assert.equal(glogTimestampMs(jan, '/x/cli-20261231_235900.log'),
    new Date(2027, 0, 1, 0, 5, 0, 375).getTime());
  // No dated name: the file mtime supplies the year.
  assert.equal(glogTimestampMs(g, '/x/custom.log', { mtimeMs: new Date(2026, 11, 2).getTime() }),
    new Date(2026, 11, 1, 21, 57, 18, 375).getTime());
});

test('duplicate error lines in one batch yield one candidate with workspace and conversation', () => {
  const d = new Date(2026, 11, 1, 21, 57, 18);
  const lines = [...startup(d), forwarding(d), quotaLine(d), quotaLine(d)];
  const hit = parseGlogLines(lines, { path: join(DIR, 'nonexistent', 'cli-20261201_215712.log') });
  assert.equal(hit.sessionId, CONV);
  assert.equal(hit.cwd, WS);
  assert.equal(hit.limitType, '5h');
  assert.equal(hit.timestampMs, new Date(2026, 11, 1, 21, 57, 18, 375).getTime());
});

test('workspace falls back to the backend workspaceDirs line', () => {
  const d = new Date(2026, 11, 1, 21, 57, 18);
  const hit = parseGlogLines([startup(d)[0], `I${stamp(d)} 5 x.go:1] cascade_id:${CONV}`, quotaLine(d)],
    { path: '/nope/cli-20261201_215712.log' });
  assert.equal(hit.cwd, WS);
  assert.equal(hit.sessionId, CONV);
});

function newSetup(name) {
  const root = join(DIR, name, 'log');
  mkdirSync(root, { recursive: true });
  const stops = [];
  const watcher = createWatcher({
    sources: [agySource({ roots: [root] })],
    offsetsPath: join(DIR, name, 'offsets.json'),
    onStop: rec => stops.push(rec),
  });
  return { root, stops, watcher };
}

test('watcher reads context logged in earlier ticks and emits one stop per error event', async () => {
  process.env.UNSNOOZE_AGENT_AGY = 'true';
  const { root, stops, watcher } = newSetup('w1');
  await watcher.tick();   // cold start: no files yet

  const now = new Date();
  const file = join(root, fileName(new Date(now.getTime() - 60_000)));
  writeFileSync(file, [...startup(now), forwarding(now)].join('\n') + '\n');
  await watcher.tick();
  assert.equal(stops.length, 0, 'no quota error yet');

  appendFileSync(file, quotaLine(now) + '\n' + quotaLine(now) + '\n');
  await watcher.tick();
  assert.equal(stops.length, 1, 'the doubled log line is one stop');
  const [s] = stops;
  assert.equal(s.agent, 'agy');
  assert.equal(s.sessionId, CONV);
  assert.equal(s.cwd, WS);
  assert.equal(s.limitType, '5h');
  assert.equal(s.origin, 'cli');
  assert.equal(s.resetAt, null);
  assert.equal(parseResetTime(s.resetLine).waitMs, WAIT_MS);
  assert.ok(Math.abs(s.timestampMs - now.getTime()) < 1000);

  await watcher.tick();
  assert.equal(stops.length, 1, 'no growth, no new stop');
});

test('stale glog errors are dropped by the freshness window', async () => {
  process.env.UNSNOOZE_AGENT_AGY = 'true';
  const { root, stops, watcher } = newSetup('w2');
  await watcher.tick();
  const old = new Date(Date.now() - 6 * 3_600_000);
  writeFileSync(join(root, fileName(old)), [...startup(old), forwarding(old), quotaLine(old)].join('\n') + '\n');
  await watcher.tick();
  assert.equal(stops.length, 0);
});

test('the agy source is registered and gated on agents.agy', async () => {
  assert.ok(defaultSources().some(s => s.agent === 'agy'));
  process.env.UNSNOOZE_AGENT_AGY = 'false';
  const { root, stops, watcher } = newSetup('w3');
  await watcher.tick();
  const now = new Date();
  writeFileSync(join(root, fileName(now)), [...startup(now), forwarding(now), quotaLine(now)].join('\n') + '\n');
  await watcher.tick();
  assert.equal(stops.length, 0, 'disabled agent: its logs are not read');
  delete process.env.UNSNOOZE_AGENT_AGY;
});

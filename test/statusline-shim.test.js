// The generated statusLine shim turns Claude Code's session_id into a
// filename. Before 1.17.0 it used the value verbatim, so a session_id
// containing a '/' walked the drop file out of ~/.claude/unsnooze.
//
// The traversal cases fail against the pre-fix shim. The well-formed-id case
// does NOT — it passed before too — and is kept deliberately: it is the only
// thing that would catch a gate tightened so far it rejects real session ids.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, rmSync, existsSync, readdirSync, readFileSync, mkdirSync,
  writeFileSync, chmodSync, statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const DIR = mkdtempSync(join(tmpdir(), 'unsnooze-shim-'));
process.env.UNSNOOZE_STATE_DIR = join(DIR, 'state');

const {
  writeStatuslineShimScript, installStatuslineShim, uninstallStatuslineShim,
} = await import('../src/usage.js');

after(() => rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

// The shim always drops into ~/.claude/unsnooze, so point HOME at a scratch
// dir and read the result from there.
function runShim(payload) {
  const home = mkdtempSync(join(DIR, 'home-'));
  const shim = writeStatuslineShimScript(join(DIR, 'shimdir'));
  const out = execFileSync(process.execPath, [shim], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, UNSNOOZE_STATUSLINE_ORIG: '' },
  });
  return { home, out, dropDir: join(home, '.claude', 'unsnooze') };
}

test('a well-formed session id still gets its own drop file', () => {
  const { dropDir } = runShim({
    session_id: 'ab12cd34-5678-90ef-ab12-cd3456789012',
    rate_limits: { five_hour: { used_percentage: 42 } },
  });
  const files = readdirSync(dropDir);
  assert.deepEqual(files, ['usage-ab12cd34-5678-90ef-ab12-cd3456789012.json']);
  const drop = JSON.parse(readFileSync(join(dropDir, files[0]), 'utf-8'));
  assert.equal(drop.rate_limits.five_hour.used_percentage, 42);
});

test('a traversing session id cannot escape the drop directory', () => {
  const { home, dropDir, out } = runShim({
    session_id: 'x/../../../../PWNED',
    rate_limits: { five_hour: { used_percentage: 7 } },
  });
  assert.ok(!existsSync(join(home, 'PWNED.json')), 'must not write outside ~/.claude/unsnooze');
  assert.ok(!existsSync(join(home, '..', 'PWNED.json')));
  assert.deepEqual(readdirSync(dropDir), ['usage-unknown.json'],
    'an id that is not filename-shaped falls back to "unknown"');
  assert.equal(out.trim(), 'unsnooze 7%', 'the statusline itself still renders');
});

test('an absolute session id cannot pick its own path', () => {
  const { dropDir } = runShim({ session_id: '/etc/unsnooze-pwned', rate_limits: {} });
  assert.deepEqual(readdirSync(dropDir), ['usage-unknown.json']);
});

test('a non-string session id does not crash the shim', () => {
  const { dropDir, out } = runShim({ session_id: { nested: true }, rate_limits: {} });
  assert.deepEqual(readdirSync(dropDir), ['usage-unknown.json']);
  assert.equal(out.trim(), 'unsnooze ?', 'no five_hour data renders as "?", not a crash');
});

test('the shim repairs a drop directory left world-readable by an older install', () => {
  // mkdir's mode is ignored for a directory that already exists, so every
  // pre-1.17.0 install kept 0755/0644 forever — the same gap the state dir
  // got a repair for, one directory over.
  if (process.platform === 'win32') return;
  const home = mkdtempSync(join(DIR, 'legacyhome-'));
  const dropDir = join(home, '.claude', 'unsnooze');
  mkdirSync(dropDir, { recursive: true });
  writeFileSync(join(dropDir, 'usage-old.json'), '{}');
  chmodSync(join(dropDir, 'usage-old.json'), 0o644);
  chmodSync(dropDir, 0o755);

  const shim = writeStatuslineShimScript(join(DIR, 'shimdir'));
  execFileSync(process.execPath, [shim], {
    input: JSON.stringify({ session_id: 'ab12cd34-5678-90ef-ab12-cd3456789012', rate_limits: {} }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, UNSNOOZE_STATUSLINE_ORIG: '' },
  });
  const mode = p => statSync(p).mode & 0o777;
  assert.equal(mode(dropDir), 0o700, 'the drop directory is narrowed on the next run');
  assert.equal(mode(join(dropDir, 'usage-ab12cd34-5678-90ef-ab12-cd3456789012.json')), 0o600);
});

// --- wrapping an existing statusLine command ---

function setup(statusLine) {
  const home = mkdtempSync(join(DIR, 'chain-'));
  const paths = { settingsPath: join(home, 'settings.json'), shimDir: join(home, 'shim') };
  writeFileSync(paths.settingsPath, JSON.stringify({ statusLine }));
  const read = () => JSON.parse(readFileSync(paths.settingsPath, 'utf8')).statusLine;
  const run = () => execFileSync('sh', ['-c', read().command], {
    input: '{"model":"Opus"}',
    encoding: 'utf8',
    env: { ...process.env, HOME: home },
  });
  return { home, paths, read, run };
}

const COMMANDS = [
  'input=$(cat); echo "got $input"',
  "x=1; echo '$x' \"$x\" `echo y` it\\'s",
  'printf "%s\\n" "a\\\\b" \'c\\d\'\necho "$HOME" # done',
];

test('a chained command behaves as it did before', { skip: process.platform === 'win32' }, () => {
  for (const command of COMMANDS) {
    const { paths, read, run } = setup({ type: 'command', command });
    const before = run();
    installStatuslineShim(paths);
    assert.equal(run(), before);
    assert.equal(installStatuslineShim(paths).already, true);
    assert.equal(run(), before);
    uninstallStatuslineShim(paths);
    assert.deepEqual(read(), { type: 'command', command });
  }
});

test('uninstall restores every statusLine setting', () => {
  const statusLine = { type: 'command', command: 'echo hi', padding: 0, refreshInterval: 5 };
  const { paths, read } = setup(statusLine);
  installStatuslineShim(paths);
  assert.equal(read().refreshInterval, 5);
  uninstallStatuslineShim(paths);
  assert.deepEqual(read(), statusLine);
});

test('uninstall leaves a statusLine without a command alone', () => {
  const { paths, read } = setup({ type: 'static', text: 'mine' });
  assert.equal(uninstallStatuslineShim(paths).removed, false);
  assert.deepEqual(read(), { type: 'static', text: 'mine' });
});

// What 1.22.1 and earlier wrote, on every platform.
function oldInstall(command) {
  const ctx = setup({ type: 'command', command: 'placeholder' });
  const script = writeStatuslineShimScript(ctx.paths.shimDir);
  writeFileSync(join(ctx.paths.shimDir, 'statusline-original.json'), JSON.stringify({ command }));
  const wrapped = `UNSNOOZE_STATUSLINE_ORIG=${JSON.stringify(command)} node ${JSON.stringify(script)}`;
  writeFileSync(ctx.paths.settingsPath, JSON.stringify({
    statusLine: { type: 'command', command: wrapped, padding: 1 },
  }));
  return { ...ctx, wrapped };
}

test('installing again repairs a command an earlier version wrapped', () => {
  const { paths, read } = oldInstall(COMMANDS[0]);
  assert.equal(installStatuslineShim({ ...paths, platform: 'linux' }).already, false);
  assert.match(read().command, /^UNSNOOZE_STATUSLINE_ORIG='input=\$\(cat\)/);
  assert.equal(read().padding, 1);
  uninstallStatuslineShim(paths);
  assert.deepEqual(read(), { type: 'command', command: COMMANDS[0], padding: 1 });
});

test('installing again leaves an edited wrapper, and Windows, as they are', () => {
  const edited = oldInstall(COMMANDS[0]);
  const settings = { statusLine: { type: 'command', command: `${edited.wrapped} --mine` } };
  writeFileSync(edited.paths.settingsPath, JSON.stringify(settings));
  assert.equal(installStatuslineShim({ ...edited.paths, platform: 'linux' }).already, true);
  assert.deepEqual(edited.read(), settings.statusLine);

  const windows = oldInstall(COMMANDS[0]);
  assert.equal(installStatuslineShim({ ...windows.paths, platform: 'win32' }).already, true);
  assert.equal(windows.read().command, windows.wrapped);
});

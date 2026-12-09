#!/usr/bin/env node
// Live verification of the herdr-core backend against a real `hc` (>= 0.1.23).
//
// This drives src/multiplexers/hc.js — the module that ships — rather than the
// hc CLI directly: the unit suite fakes the spawner, so it can only prove we
// emit the arguments we meant to emit, not what herdr-core does with them.
//
// Safe to run on a machine with real Herdr tabs: it starts its own herdr-core
// server (HC_SESSION unique to this process), points the Claude session
// registry at a temporary directory, scrubs every ambient HC_*/UNSNOOZE_*
// variable, and stops the server and deletes its state when done.
//
//   node scripts/e2e-hc.mjs [--keep]
//
// Not run by CI (CI has no herdr-core). Run it before releasing an hc change.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const KEEP = process.argv.includes('--keep');
// Short on purpose: the server's socket lives under a directory of this name,
// and a unix socket path is capped at ~104 bytes.
const SERVER = `use2e${process.pid}`;
const CLAUDE_DIR = mkdtempSync(join(tmpdir(), 'unsnooze-e2e-hc-'));

// Before the backend is imported: the registry path is read at import time.
process.env.UNSNOOZE_CLAUDE_DIR = CLAUDE_DIR;
const ENV = { ...process.env };
for (const key of Object.keys(ENV)) {
  if (key.startsWith('HC_') || key.startsWith('UNSNOOZE')) delete ENV[key];
}
ENV.HC_SESSION = SERVER;

const { createHc } = await import('../src/multiplexers/hc.js');
const mux = createHc({ env: ENV });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hc = async (...args) => (await execFileAsync('hc', args, { env: ENV })).stdout;

let failures = 0;
const pass = msg => console.log(`  ok   ${msg}`);
const fail = (msg, detail) => { failures += 1; console.log(`  FAIL ${msg}${detail ? `\n       ${detail}` : ''}`); };
const check = (cond, msg, detail) => (cond ? pass(msg) : fail(msg, detail));
const section = msg => console.log(`\n${msg}`);

async function waitForScreen(pane, needle, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const text = await mux.capturePane(pane).catch(() => '');
    if (text.includes(needle)) return text;
  }
  return mux.capturePane(pane).catch(err => `<${err.message}>`);
}

const created = [];
try {
  section('setup');
  check(mux.available(), 'hc answers --version as herdr-core');

  section('newWindow: a detached terminal that carries the launch env');
  const win = await mux.newWindow('unsnooze-resumed', tmpdir(), {
    file: '/bin/sh',
    args: ['-c', 'echo "env=$UNSNOOZE_LEASE_ID/$UNSNOOZE_MUX sock=$HC_TERMINAL_SOCKET"; exec /bin/cat'],
    env: { UNSNOOZE_LEASE_ID: 'lease-e2e', UNSNOOZE_MUX: 'hc', DROPPED: undefined },
  });
  created.push(win.pane);
  check(win.session === win.pane && win.paneOwner === null, 'address names the terminal as its session',
    JSON.stringify(win));
  const screen = await waitForScreen(win.pane, 'env=');
  check(screen.includes('env=lease-e2e/hc '), 'launch env reaches the program', screen.trim().split('\n')[0]);
  check(await mux.paneAlive(win.pane), 'paneAlive: a running terminal is alive');
  // The shell exec's into cat just after printing; wait for herdr-core to see it.
  let cmd = null;
  for (const end = Date.now() + 3000; Date.now() < end && cmd !== 'cat'; await sleep(100)) {
    cmd = await mux.paneCurrentCommand(win.pane);
  }
  check(cmd === 'cat', 'paneCurrentCommand: argv[0] of the foreground program', String(cmd));

  section('ownership stamp');
  check(await mux.stampPaneOwner(win.pane, 'lease-e2e'), 'stamp written');
  check(await mux.paneOwnerStamp(win.pane) === 'lease-e2e', 'stamp reads back');

  section('typing');
  await mux.sendText(win.pane, '--looks-like-a-flag\nsecond line');
  const typed = await waitForScreen(win.pane, 'second line');
  check(typed.includes('--looks-like-a-flag') && typed.includes('second line'),
    'sendText types a dash-leading, multi-line message and submits it', typed.trim().split('\n').slice(-2).join(' | '));
  await mux.sendText(win.pane, 'x');
  await mux.sendKey(win.pane, 'Enter');
  check((await waitForScreen(win.pane, 'x\nx')).includes('x'), 'sendKey presses Enter');

  section('findSessionPanes: conversation → terminal, through the process tree');
  // A shell that stays the parent (the trailing `:` stops it exec'ing), the way
  // the unsnooze launcher sits between a tab's shell and claude.
  const holder = await mux.newWindow('x', tmpdir(), { file: '/bin/sh', args: ['-c', 'sleep 60; :'] });
  const bystander = await mux.newWindow('x', tmpdir(), { file: '/bin/sh', args: ['-c', 'sleep 60; :'] });
  created.push(holder.pane, bystander.pane);
  await sleep(500);
  const shellPid = JSON.parse(await hc('get', holder.pane, '--json')).pid;
  const { stdout: kids } = await execFileAsync('pgrep', ['-P', String(shellPid), 'sleep']);
  const agentPid = Number(kids.trim().split('\n')[0]);
  mkdirSync(join(CLAUDE_DIR, 'sessions'), { recursive: true });
  writeFileSync(join(CLAUDE_DIR, 'sessions', `${agentPid}.json`),
    JSON.stringify({ pid: agentPid, sessionId: 'sess-tui', entrypoint: 'cli' }));
  writeFileSync(join(CLAUDE_DIR, 'sessions', `${agentPid + 100000}.json`),
    JSON.stringify({ pid: agentPid, sessionId: 'sess-sdk', entrypoint: 'sdk-cli' }));
  const hits = await mux.findSessionPanes('sess-tui', { agent: 'claude' });
  check(hits.length === 1 && hits[0].pane === holder.pane,
    'finds only the terminal whose shell is the agent\'s ancestor', JSON.stringify(hits));
  check((await mux.findSessionPanes('sess-sdk')).length === 0, 'an SDK-driven Claude is never matched to a terminal');
  check((await mux.findSessionPanes('sess-tui', { agent: 'codex' })).length === 0, 'other agents are not looked up');

  section('bind: the socket a terminal is told (HC_TERMINAL_SOCKET) selects the server');
  // What the hook and launcher record as the pane owner.
  const socket = screen.match(/sock=(\S+)/)?.[1];
  if (!socket) {
    fail('terminal reports HC_TERMINAL_SOCKET', screen.trim().split('\n')[0]);
  } else {
    const unrouted = { ...ENV };
    delete unrouted.HC_SESSION;   // only the bound socket can reach this server now
    check(!(await createHc({ env: unrouted }).paneOwnerStamp(win.pane)),
      'unbound, the default server does not know this terminal\'s stamp');
    const bound = createHc({ env: unrouted }).bind(socket);
    check(await bound.paneOwnerStamp(win.pane) === 'lease-e2e', 'a bound backend reaches the terminal on its server');
  }

  section('closePane');
  await mux.closePane(win.pane);
  await sleep(300);
  check(!(await mux.paneAlive(win.pane)), 'a closed terminal is gone');
} catch (err) {
  fail('unexpected error', err.stack || String(err));
} finally {
  if (KEEP) {
    console.log(`\n--keep: server ${SERVER} left running (HC_SESSION=${SERVER} hc ls)`);
  } else {
    await hc('server', 'stop').catch(() => {});
    const stateHome = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
    rmSync(join(stateHome, 'herdr-core', SERVER), { recursive: true, force: true });
    rmSync(CLAUDE_DIR, { recursive: true, force: true });
  }
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);

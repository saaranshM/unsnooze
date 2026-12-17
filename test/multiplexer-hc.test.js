import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createHc, parseProcessTable, SessionCreateError } from '../src/multiplexers/hc.js';

const SOCKET = '/Users/me/.local/state/herdr-core/default/default.sock';

// Records every hc invocation; `respond(args)` supplies stdout (async calls) or
// a spawnSync-shaped result (sync calls), or throws to simulate a failed exit.
function fakeSpawner(respond = () => '') {
  const calls = [];
  const spawner = (file, args, options = {}) => {
    calls.push({ file, args, options });
    return respond(args, options);
  };
  spawner.calls = calls;
  return spawner;
}

const terminal = (over = {}) => JSON.stringify({
  address: 't1f', state: 'live', pid: 700, labels: {}, status: null,
  foreground: { argv: ['claude'], name: '2.1.340', pid: 701 },
  ...over,
});


// herdr-core is POSIX-only: on win32 hc reports itself unavailable and these
// paths use POSIX separators.
const POSIX_ONLY = process.platform === 'win32' ? 'herdr-core is POSIX-only' : false;
test('hc is available only when `hc --version` answers as herdr-core\'s hc', { skip: POSIX_ONLY }, () => {
  let out = { status: 0, stdout: 'hc 0.1.23\n' };
  const spawner = fakeSpawner(() => out);
  const hc = createHc({ spawner, env: {} });
  assert.equal(hc.available(), true);
  assert.deepEqual(spawner.calls[0].args, ['--version']);
  assert.equal(spawner.calls[0].options.sync, true);

  out = { status: 0, stdout: 'some-other-hc 2.0\n' };
  assert.equal(hc.available(), false, 'a different program named hc is not herdr-core');
  out = { status: 1, stdout: '' };
  assert.equal(hc.available(), false);
  const throwing = createHc({ spawner: () => { throw new Error('ENOENT'); }, env: {} });
  assert.equal(throwing.available(), false);
});

test('hc inside() and currentPaneId come from the herdr-core terminal, managed pane first', () => {
  assert.equal(createHc({ env: {} }).inside(), false);
  assert.equal(createHc({ env: {} }).currentPaneId(), null);
  const ambient = createHc({ env: { HC_TERMINAL_ID: 't1f' } });
  assert.equal(ambient.inside(), true);
  assert.equal(ambient.currentPaneId(), 't1f');
  const managed = createHc({ env: { HC_TERMINAL_ID: 't1f', UNSNOOZE_MUX: 'hc', UNSNOOZE_PANE: 't2a' } });
  assert.equal(managed.currentPaneId(), 't2a');
  const otherMux = createHc({ env: { HC_TERMINAL_ID: 't1f', UNSNOOZE_MUX: 'tmux', UNSNOOZE_PANE: '%3' } });
  assert.equal(otherMux.currentPaneId(), 't1f');
});

test('hc calls never run as the calling terminal, and a bound socket selects the server', async () => {
  const spawner = fakeSpawner(() => 'screen');
  const env = { HC_TERMINAL_ID: 't1f', HC_SCOPE: 'scope', HC_SOCKET: '/ambient.sock', HC_SESSION: 'work', KEEP: '1' };
  const hc = createHc({ spawner, env });

  await hc.capturePane('t1f');
  const unbound = spawner.calls.at(-1).options.env;
  assert.equal(unbound.HC_TERMINAL_ID, undefined, 'a call from a terminal would make it the parent');
  assert.equal(unbound.HC_SCOPE, undefined);
  assert.equal(unbound.HC_SOCKET, '/ambient.sock', 'unbound keeps the user\'s own routing');
  assert.equal(unbound.HC_SESSION, 'work');
  assert.equal(unbound.KEEP, '1');

  await hc.bind(SOCKET).capturePane('t1f');
  const bound = spawner.calls.at(-1).options.env;
  assert.equal(bound.HC_SOCKET, SOCKET);
  assert.equal(bound.HC_SESSION, undefined, 'the socket alone decides the server');
  assert.equal(hc.bind(SOCKET).owner, SOCKET);
});

test('hc bind ignores owners that are not socket paths (tmux-style session names)', () => {
  const hc = createHc({ env: {} });
  assert.equal(hc.bind('unsnooze-resumed').owner, null);
  assert.equal(hc.bind(null).owner, null);
  assert.equal(hc.bind('').owner, null);
});

test('hc capturePane reads the live screen; captureScrollback adds history', async () => {
  const spawner = fakeSpawner(() => 'text');
  const hc = createHc({ spawner, env: {} });
  assert.equal(await hc.capturePane('t1f', 200), 'text');
  assert.deepEqual(spawner.calls.at(-1).args, ['read', 't1f']);
  assert.equal(spawner.calls.at(-1).file, 'hc');
  await hc.capturePaneVisible('t1f');
  assert.deepEqual(spawner.calls.at(-1).args, ['read', 't1f']);
  await hc.captureScrollback('t1f', 150);
  assert.deepEqual(spawner.calls.at(-1).args, ['read', 't1f', '--lines', '150']);
});

test('hc sendText pastes and submits in one `hc send`, text guarded by --', async () => {
  const spawner = fakeSpawner(() => '{}');
  const hc = createHc({ spawner, env: {} }).bind(SOCKET);
  await hc.sendText('t1f', '--continue\nsecond line');
  assert.equal(spawner.calls.length, 1, 'hc send presses Enter itself — a second Enter would submit twice');
  assert.deepEqual(spawner.calls[0].args, ['send', 't1f', '--', '--continue\nsecond line']);
});

test('hc sendKey maps unsnooze key names to hc key names', async () => {
  const spawner = fakeSpawner(() => '{}');
  const hc = createHc({ spawner, env: {} }).bind(SOCKET);
  for (const key of ['Enter', 'Up', 'Down', 'Escape']) await hc.sendKey('t1f', key);
  assert.deepEqual(spawner.calls.map(c => c.args), [
    ['keys', 't1f', 'enter'], ['keys', 't1f', 'up'], ['keys', 't1f', 'down'], ['keys', 't1f', 'esc'],
  ]);
});

test('hc never types without knowing which server owns the terminal', async () => {
  // Addresses are per server: hc's default routing could reach another
  // server's t1f. herdr.js refuses pane operations without a session the same way.
  const spawner = fakeSpawner(() => '{}');
  const hc = createHc({ spawner, env: { HC_SOCKET: SOCKET } });
  await assert.rejects(hc.sendText('t1f', 'Continue.'), /requires a server socket owner/);
  await assert.rejects(hc.sendKey('t1f', 'Enter'), /requires a server socket owner/);
  assert.equal(spawner.calls.length, 0);
});

test('hc is never available on Windows', () => {
  const spawner = fakeSpawner(() => ({ status: 0, stdout: 'hc 0.1.23\n' }));
  assert.equal(createHc({ spawner, env: {}, platform: 'win32' }).available(), false);
  assert.equal(spawner.calls.length, 0);
});

test('hc paneAlive is a live terminal; finished or missing is gone', async () => {
  let reply = terminal();
  const hc = createHc({ spawner: fakeSpawner(() => {
    if (reply instanceof Error) throw reply;
    return reply;
  }), env: {} });
  assert.equal(await hc.paneAlive('t1f'), true);
  reply = terminal({ state: 'finished' });
  assert.equal(await hc.paneAlive('t1f'), false);
  reply = new Error('exit 3: not_found');
  assert.equal(await hc.paneAlive('t1f'), false);
});

test('hc paneCurrentCommand names the foreground program, not claude\'s version title', async () => {
  let reply = terminal({ foreground: { argv: ['/Users/me/.local/bin/claude', '--resume'], name: '2.1.339', pid: 9 } });
  const spawner = fakeSpawner(() => reply);
  const hc = createHc({ spawner, env: {} });
  assert.equal(await hc.paneCurrentCommand('t1f'), 'claude');
  assert.deepEqual(spawner.calls.at(-1).args, ['get', 't1f', '--json']);
  reply = terminal({ foreground: { argv: [], name: 'zsh', pid: 9 } });
  assert.equal(await hc.paneCurrentCommand('t1f'), 'zsh');
  reply = terminal({ foreground: null });
  assert.equal(await hc.paneCurrentCommand('t1f'), null);
});

test('hc ownership stamp round-trips through a terminal label', async () => {
  let reply = '{}';
  const spawner = fakeSpawner(() => {
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const hc = createHc({ spawner, env: {} });
  assert.equal(await hc.stampPaneOwner('t1f', 'lease-1'), true);
  assert.deepEqual(spawner.calls.at(-1).args, ['label', 't1f', 'unsnooze.owner=lease-1']);
  reply = terminal({ labels: { 'unsnooze.owner': 'lease-1', other: 'x' } });
  assert.equal(await hc.paneOwnerStamp('t1f'), 'lease-1');
  reply = terminal({ labels: {} });
  assert.equal(await hc.paneOwnerStamp('t1f'), null);
  reply = new Error('exit 3');
  assert.equal(await hc.stampPaneOwner('t1f', 'lease-1'), false);
  assert.equal(await hc.paneOwnerStamp('t1f'), null);
});

test('hc newWindow starts a detached terminal with the launch env as argv, never parented', async () => {
  const spawner = fakeSpawner(() => JSON.stringify({ address: 't2a', state: 'live' }));
  const hc = createHc({ spawner, env: { HC_TERMINAL_ID: 't1f' } }).bind(SOCKET);
  const address = await hc.newWindow('unsnooze-resumed', '/repo', {
    file: '/opt/node', args: ['/u/unsnooze.js', '_run', 'claude', '--resume', 'id', 'Continue.\nMore.'],
    env: { UNSNOOZE_MUX: 'hc', UNSNOOZE_LEASE_ID: 'L1', SKIPPED: undefined },
  });
  // `session` is what attach hints name: the terminal itself, since
  // herdr-core has no session to attach to (`hc attach t2a`).
  assert.deepEqual(address, { pane: 't2a', paneOwner: SOCKET, session: 't2a' });
  assert.deepEqual(spawner.calls[0].args, [
    'run', '--bg', '--json', '--no-parent', '--cwd', '/repo', '--',
    '/usr/bin/env', 'UNSNOOZE_MUX=hc', 'UNSNOOZE_LEASE_ID=L1',
    '/opt/node', '/u/unsnooze.js', '_run', 'claude', '--resume', 'id', 'Continue.\nMore.',
  ]);
});

test('hc newWindow without launch env runs the program directly', async () => {
  const spawner = fakeSpawner(() => JSON.stringify({ address: 't2b' }));
  const hc = createHc({ spawner, env: {}, socketExists: () => false });
  assert.deepEqual(await hc.newWindow('s', '/repo', { file: '/bin/x', args: ['a'] }),
    { pane: 't2b', paneOwner: null, session: 't2b' });
  assert.deepEqual(spawner.calls[0].args.slice(-3), ['--', '/bin/x', 'a']);
});

test('hc newWindow rejects output with no terminal address', async () => {
  const noAddress = createHc({ spawner: fakeSpawner(() => '{"state":"live"}'), env: {} });
  await assert.rejects(noAddress.newWindow('s', '/r', { file: '/bin/x', args: [] }), /no terminal address/);
  const garbage = createHc({ spawner: fakeSpawner(() => 'not json'), env: {} });
  await assert.rejects(garbage.newWindow('s', '/r', { file: '/bin/x', args: [] }), /unexpected hc run output/);
});

test('hc sessionForPane names the terminal, the unit `hc attach` takes', async () => {
  assert.equal(await createHc({ env: {} }).sessionForPane('t1f'), 't1f');
});

test('hc launchWrapped refuses: there is no herdr-core session to wrap into from outside', () => {
  assert.throws(() => createHc({ env: {} }).launchWrapped({}), SessionCreateError);
});

test('hc closePane ends the program, then removes the finished terminal best-effort', async () => {
  const spawner = fakeSpawner(args => {
    if (args[0] === 'rm') throw new Error('still running');
    return '{}';
  });
  await createHc({ spawner, env: {} }).closePane('t2a');
  assert.deepEqual(spawner.calls.map(c => c.args), [['kill', 't2a'], ['rm', 't2a']]);
});

// --- finding the terminal that holds a conversation ---

function finderFixture({
  terminals, details, pids = [901], parents, failGet = null, failLs = null, env = { HC_SOCKET: SOCKET },
  socketExists = () => false, version = 'hc 0.1.23\n', platform = 'darwin',
}) {
  const spawner = fakeSpawner(args => {
    if (args[0] === '--version') return { status: 0, stdout: version };
    if (args[0] === 'ls') {
      if (failLs) throw failLs;
      return JSON.stringify({ terminals });
    }
    if (args[0] === 'get') {
      if (args[1] === failGet) throw new Error('exit 1: core busy');
      return JSON.stringify(details[args[1]]);
    }
    throw new Error(`unexpected hc ${args.join(' ')}`);
  });
  const hc = createHc({
    spawner, env, socketExists, platform,
    sessionPids: () => pids,
    processParents: async () => new Map(parents),
  });
  return { hc, spawner };
}

test('hc findSessionPanes finds the terminal whose shell is an ancestor of the claude process', async () => {
  const { hc } = finderFixture({
    terminals: [
      { address: 't1c', state: 'live' },
      { address: 't1k', state: 'live' },
      { address: 't9', state: 'finished' },
      { address: 'hermes/t3', state: 'live' },
    ],
    details: {
      t1c: { address: 't1c', pid: 500, status: null, labels: {} },
      t1k: { address: 't1k', pid: 600, status: { state: 'done', app: 'claude-code' }, labels: { 'unsnooze.owner': 'L9' } },
    },
    // claude 901 → unsnooze launcher 900 → zsh 600 (t1k's shell) → holder 10 → launchd 1
    parents: [[901, 900], [900, 600], [600, 10], [10, 1], [500, 10]],
  });
  assert.deepEqual(await hc.findSessionPanes('sess-1', { agent: 'claude' }), [
    { pane: 't1k', paneOwner: SOCKET, status: 'done', stamp: 'L9' },
  ]);
});

test('hc findSessionPanes reports the server it actually queried', { skip: POSIX_ONLY }, async () => {
  const fixture = over => finderFixture({
    terminals: [{ address: 't1f', state: 'live' }],
    details: { t1f: { address: 't1f', pid: 901, labels: {} } },
    parents: [[901, 10]],
    ...over,
  });
  // A bound backend: its socket.
  const bound = fixture({ env: {} });
  assert.equal((await bound.hc.bind('/bound.sock').findSessionPanes('s'))[0].paneOwner, '/bound.sock');
  // Unbound, hc's default routing: HC_SESSION's server under XDG_STATE_HOME,
  // when that socket exists.
  const seen = [];
  const routed = fixture({
    env: { HC_SESSION: 'work', XDG_STATE_HOME: '/state' },
    socketExists: path => { seen.push(path); return true; },
  });
  assert.equal((await routed.hc.findSessionPanes('s'))[0].paneOwner, '/state/herdr-core/work/work.sock');
  // Nothing that names a server: no owner, and the resumer will not type there.
  const unknown = fixture({ env: { XDG_STATE_HOME: '/state' } });
  assert.equal((await unknown.hc.findSessionPanes('s'))[0].paneOwner, null);
});

test('hc findSessionPanes with no reachable herdr-core finds nothing rather than failing', async () => {
  const base = { terminals: [], details: {}, parents: [[901, 10]] };
  // Installed, but no server running (or its socket unreachable).
  const noServer = finderFixture({ ...base, failLs: new Error('exit 1: no server at default.sock') });
  assert.deepEqual(await noServer.hc.findSessionPanes('sess-1'), []);
  // Not herdr-core's hc: never asked to list anything.
  const other = finderFixture({ ...base, version: 'other-hc 2\n' });
  assert.deepEqual(await other.hc.findSessionPanes('sess-1'), []);
  assert.deepEqual(other.spawner.calls.map(c => c.args[0]), ['--version']);
  const windows = finderFixture({ ...base, platform: 'win32' });
  assert.deepEqual(await windows.hc.findSessionPanes('sess-1'), []);
  assert.equal(windows.spawner.calls.length, 0);
});

test('hc findSessionPanes reads the registry of the record\'s own Claude config dir', { skip: POSIX_ONLY }, async () => {
  const dirs = [];
  const hc = createHc({
    spawner: fakeSpawner(), env: {},
    sessionPids: (id, dir) => { dirs.push(dir); return []; },
  });
  await hc.findSessionPanes('s', { claudeDir: '/sandbox/.claude' });
  await hc.findSessionPanes('s');
  assert.equal(dirs[0], '/sandbox/.claude/sessions');
  assert.notEqual(dirs[1], dirs[0], 'without one, the default registry');
});

test('hc findSessionPanes reports claude-code working as working', async () => {
  const { hc } = finderFixture({
    terminals: [{ address: 't1f', state: 'live' }],
    details: { t1f: { address: 't1f', pid: 901, status: { state: 'working' }, labels: {} } },
    parents: [[901, 10]],
  });
  const [hit] = await hc.findSessionPanes('sess-1');
  assert.equal(hit.status, 'working');
});

test('hc findSessionPanes answers nothing for other agents or unknown conversations, without asking hc', async () => {
  const { hc, spawner } = finderFixture({ terminals: [], details: {}, parents: [] });
  assert.deepEqual(await hc.findSessionPanes('sess-1', { agent: 'codex' }), []);
  assert.deepEqual(await hc.findSessionPanes(null), []);
  const empty = finderFixture({ terminals: [], details: {}, pids: [], parents: [] });
  assert.deepEqual(await empty.hc.findSessionPanes('sess-1'), []);
  assert.equal(spawner.calls.length + empty.spawner.calls.length, 0);
});

test('hc findSessionPanes throws when a terminal cannot be read — a partial answer is not "none"', async () => {
  const { hc } = finderFixture({
    terminals: [{ address: 't1', state: 'live' }, { address: 't2', state: 'live' }],
    details: { t2: { address: 't2', pid: 77, labels: {} } },
    parents: [[901, 10]],
    failGet: 't1',
  });
  await assert.rejects(hc.findSessionPanes('sess-1'), /core busy/);
});

test('hc findSessionPanes survives a cycle in the process table', async () => {
  const { hc } = finderFixture({
    terminals: [{ address: 't1', state: 'live' }],
    details: { t1: { address: 't1', pid: 5, labels: {} } },
    parents: [[901, 902], [902, 901]],
  });
  assert.deepEqual(await hc.findSessionPanes('sess-1'), []);
});

test('parseProcessTable reads `ps -o pid=,ppid=` output', () => {
  const table = parseProcessTable('    1     0\n  600    10\n  901   900\ngarbage\n');
  assert.equal(table.get(600), 10);
  assert.equal(table.get(901), 900);
  assert.equal(table.get(1), 0);
  assert.equal(table.size, 3);
});

// --- is the agent really in the terminal HC_TERMINAL_ID names? ---

test('hc runsProcess: the terminal\'s program must be an ancestor of the process', { skip: POSIX_ONLY }, () => {
  // claude 901 → launcher 900 → zsh 600 (t1f's shell)
  const parents = new Map([[901, 900], [900, 600], [600, 10], [10, 1], [950, 10]]);
  let reply = { status: 0, stdout: terminal({ pid: 600 }) };
  const spawner = fakeSpawner(() => reply);
  const hc = createHc({ spawner, env: {}, processParentsSync: () => parents }).bind(SOCKET);
  assert.equal(hc.runsProcess('t1f', 901), true);
  assert.deepEqual(spawner.calls.at(-1).args, ['get', 't1f', '--json']);
  assert.equal(spawner.calls.at(-1).options.env.HC_SOCKET, SOCKET, 'asks the tab\'s own server');
  // `code .` from the tab: VS Code is not under the tab's shell any more.
  assert.equal(hc.runsProcess('t1f', 950), false);
  reply = { status: 1, stdout: '' };
  assert.equal(hc.runsProcess('t1f', 901), false, 'a terminal this server does not know');
  reply = { status: 0, stdout: 'garbage' };
  assert.equal(hc.runsProcess('t1f', 901), false);
  const failingPs = createHc({ spawner, env: {}, processParentsSync: () => { throw new Error('ps'); } });
  reply = { status: 0, stdout: terminal({ pid: 600 }) };
  assert.equal(failingPs.runsProcess('t1f', 901), false);
  assert.equal(createHc({ spawner, env: {}, platform: 'win32' }).runsProcess('t1f', 901), false);
  assert.equal(hc.runsProcess(null, 901), false);
});

test('hc paneHoldsSession: false only when the conversation runs and not in this terminal', { skip: POSIX_ONLY }, async () => {
  const make = ({ pids = [901], parents, pid = 600, failGet = false }) => createHc({
    spawner: fakeSpawner(() => { if (failGet) throw new Error('exit 1'); return terminal({ pid }); }),
    env: {}, sessionPids: () => pids, processParents: async () => new Map(parents),
  });
  const tree = [[901, 900], [900, 600], [600, 10], [777, 10]];
  assert.equal(await make({ parents: tree }).paneHoldsSession('t1f', 's'), true);
  assert.equal(await make({ parents: tree, pids: [777] }).paneHoldsSession('t1f', 's'), false,
    'the conversation is open somewhere else; this tab\'s claude is another one');
  assert.equal(await make({ parents: tree, pids: [] }).paneHoldsSession('t1f', 's'), null, 'registry knows nothing');
  assert.equal(await make({ parents: tree, pids: [4242] }).paneHoldsSession('t1f', 's'), null, 'its process has exited');
  assert.equal(await make({ parents: tree, failGet: true }).paneHoldsSession('t1f', 's'), null);
  assert.equal(await make({ parents: tree }).paneHoldsSession('t1f', null), null);
});

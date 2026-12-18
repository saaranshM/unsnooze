import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTmux as createAnyTmux, tmuxPaneFromEnv } from '../src/multiplexers/tmux.js';
import { createZellij, SessionCreateError } from '../src/multiplexers/zellij.js';
import { createCmux } from '../src/multiplexers/cmux.js';
import { createMultiplexerFactory } from '../src/multiplexer.js';
import { AgentDispatchedError } from '../src/multiplexers/session-name.js';
import { DEFAULTS, getConfig, setConfigValue } from '../src/settings.js';
import { MUX_NAMES } from '../src/config.js';

// Real tmux semantics on every host (native Windows would select psmux's).
const createTmux = opts => createAnyTmux({ platform: 'linux', ...opts });

const originalEnv = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

function fakeSpawner(respond = () => '') {
  const calls = [];
  const spawner = (file, args, options = {}) => {
    calls.push({ file, args, options });
    return respond(file, args, options);
  };
  spawner.calls = calls;
  return spawner;
}

function fakeBackend(name, { installed = true } = {}) {
  return {
    name,
    available: () => installed,
    inside: () => false,
    bind(owner) { return { ...this, owner }; },
  };
}

test('factory resolution order is explicit, setting, environment, only installed, tmux-first', () => {
  const tmux = fakeBackend('tmux');
  const zellij = fakeBackend('zellij');
  const herdr = fakeBackend('herdr');

  let setting = 'zellij';
  let env = { HERDR_ENV: '1', ZELLIJ: '0', TMUX: '/tmp/tmux' };
  let factory = createMultiplexerFactory({ backends: { tmux, zellij, herdr }, getSetting: () => setting, env });
  assert.equal(factory.getMultiplexer('tmux').name, 'tmux');
  assert.equal(factory.getMultiplexer('herdr').name, 'herdr');
  assert.equal(factory.getMultiplexer().name, 'zellij');

  setting = 'auto';
  assert.equal(factory.getMultiplexer().name, 'herdr');
  env = { TMUX: '/tmp/tmux' };
  factory = createMultiplexerFactory({ backends: { tmux, zellij, herdr }, getSetting: () => setting, env });
  assert.equal(factory.getMultiplexer().name, 'tmux');

  env = {};
  factory = createMultiplexerFactory({
    backends: {
      tmux: fakeBackend('tmux', { installed: false }),
      zellij: fakeBackend('zellij', { installed: false }),
      herdr,
    },
    getSetting: () => 'auto',
    env,
  });
  assert.equal(factory.getMultiplexer().name, 'herdr');

  factory = createMultiplexerFactory({
    backends: {
      tmux: fakeBackend('tmux', { installed: false }),
      zellij,
      herdr: fakeBackend('herdr', { installed: false }),
    },
    getSetting: () => 'auto',
    env,
  });
  assert.equal(factory.getMultiplexer().name, 'zellij');

  factory = createMultiplexerFactory({
    backends: { tmux, zellij, herdr }, getSetting: () => 'auto', env,
  });
  assert.equal(factory.getMultiplexer().name, 'tmux');
});

test('multiplexer setting is registered and enum-validated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'unsnooze-mux-setting-'));
  process.env.UNSNOOZE_STATE_DIR = dir;
  try {
    assert.equal(DEFAULTS.multiplexer, 'auto');
    assert.equal(getConfig('multiplexer'), 'auto');
    assert.equal(setConfigValue('multiplexer', 'zellij'), 'zellij');
    assert.equal(getConfig('multiplexer'), 'zellij');
    assert.equal(setConfigValue('multiplexer', 'herdr'), 'herdr');
    assert.equal(getConfig('multiplexer'), 'herdr');
    assert.equal(setConfigValue('multiplexer', 'cmux'), 'cmux');
    assert.equal(getConfig('multiplexer'), 'cmux');
    assert.throws(() => setConfigValue('multiplexer', 'screen'), /one of/i);
    // The enum tracks MUX_NAMES: a backend registered in config.js is settable
    // without touching settings.js, which is what keeps backend PRs conflict-free.
    for (const name of MUX_NAMES) {
      assert.equal(setConfigValue('multiplexer', name), name, `${name} must be a settable multiplexer`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('zellij owner-bound capture uses exact pane args and scrubs inherited ZELLIJ env', async () => {
  const env = { PATH: '/bin', KEEP: 'yes', ZELLIJ: '0', ZELLIJ_SESSION_NAME: 'wrong', ZELLIJ_PANE_ID: '9' };
  const spawner = fakeSpawner(() => 'screen text');
  const mux = createZellij({ spawner, env }).bind('OWNER');

  assert.equal(await mux.capturePane('7'), 'screen text');
  // --full includes scrollback: a limit banner that scrolled between polls
  // was previously invisible on zellij (viewport-only dump-screen).
  assert.deepEqual(spawner.calls[0].args,
    ['-s', 'OWNER', 'action', 'dump-screen', '--full', '--pane-id', '7']);
  assert.equal(spawner.calls[0].options.env.PATH, '/bin');
  assert.equal(spawner.calls[0].options.env.KEEP, 'yes');
  assert.equal(Object.keys(spawner.calls[0].options.env).some(key => key.startsWith('ZELLIJ')), false);
});

test('zellij Escape falls back to raw write byte', async () => {
  const spawner = fakeSpawner(() => '');
  const mux = createZellij({ spawner, env: {} }).bind('main');

  await mux.sendKey('3', 'Escape');
  assert.deepEqual(spawner.calls[0].args,
    ['-s', 'main', 'action', 'write', '--pane-id', '3', '27']);
});

test('zellij uses supported named keys and falls back to raw bytes when rejected', async () => {
  const spawner = fakeSpawner((_file, args) => {
    if (args.includes('send-keys')) throw new Error('unsupported key');
    return '';
  });
  const mux = createZellij({ spawner, env: {} }).bind('main');

  await mux.sendKey('3', 'Down');
  assert.deepEqual(spawner.calls[0].args,
    ['-s', 'main', 'action', 'send-keys', '--pane-id', '3', 'Down']);
  assert.deepEqual(spawner.calls[1].args,
    ['-s', 'main', 'action', 'write', '--pane-id', '3', '27', '91', '66']);
});

test('currentPaneId prefers matching unsnooze context without crossing backend boundaries', () => {
  const tmuxEnv = {
    TMUX_PANE: '%ambient', ZELLIJ_PANE_ID: '8',
    UNSNOOZE_MUX: 'tmux', UNSNOOZE_PANE: '%managed',
  };
  assert.equal(createTmux({ spawner: fakeSpawner(), env: tmuxEnv }).currentPaneId(), '%managed');
  assert.equal(createZellij({ spawner: fakeSpawner(), env: tmuxEnv }).currentPaneId(), '8');

  const zellijEnv = { ...tmuxEnv, UNSNOOZE_MUX: 'zellij', UNSNOOZE_PANE: '4' };
  assert.equal(createTmux({ spawner: fakeSpawner(), env: zellijEnv }).currentPaneId(), '%ambient');
  assert.equal(createZellij({ spawner: fakeSpawner(), env: zellijEnv }).currentPaneId(), '4');
});

test('zellij paneAlive requires an exact live terminal JSON entry', async () => {
  const panes = [
    { id: 1, is_plugin: false, exited: false },
    { id: 10, is_plugin: false, exited: false },
    { id: 2, is_plugin: true, exited: false },
    { id: 3, is_plugin: false, exited: true },
  ];
  const mux = createZellij({ spawner: fakeSpawner(() => JSON.stringify(panes)), env: {} }).bind('main');

  assert.equal(await mux.paneAlive('1'), true);
  assert.equal(await mux.paneAlive('2'), false);
  assert.equal(await mux.paneAlive('3'), false);
  assert.equal(await mux.paneAlive('0'), false);
});

test('zellij paneCurrentCommand returns basename of the executable token, ignoring args', async () => {
  const cases = [
    ['/opt/bin/claude', 'claude'],
    ['claude --resume abc123', 'claude'],           // real reopen command carries args
    ["node -e const fs=require('fs')", 'node'],      // wrapped/stub launch carries args
    ['/usr/bin/node agent.js --resume x', 'node'],   // full path + args
    ['/snap/yazi/907/yazi', 'yazi'],
  ];
  for (const [pane_command, expected] of cases) {
    const panes = [{ id: 4, is_plugin: false, exited: false, pane_command }];
    const mux = createZellij({ spawner: fakeSpawner(() => JSON.stringify(panes)), env: {} }).bind('main');
    assert.equal(await mux.paneCurrentCommand('4'), expected, `for pane_command="${pane_command}"`);
  }
});

test('zellij newWindow encodes env in argv and parses terminal id with its new owner', async () => {
  const spawner = fakeSpawner((_file, args) => {
    if (args[0] === 'list-sessions') return 'other\nrevival\n';
    if (args.includes('run')) return 'terminal_42\n';
    return '';
  });
  const mux = createZellij({ spawner, env: { ZELLIJ_SESSION_NAME: 'stale', PATH: '/bin' } }).bind('original');

  const created = await mux.newWindow('revival', '/tmp/project', {
    file: '/usr/bin/node', args: ['agent.js', '--resume', 'abc'], env: { LEASE: 'xyz', EMPTY: '' },
  });

  assert.deepEqual(created, { pane: '42', paneOwner: 'revival' });
  const run = spawner.calls.find(call => call.args.includes('run'));
  assert.deepEqual(run.args, [
    '-s', 'revival', 'run', '--close-on-exit', '--cwd', '/tmp/project', '--',
    '/usr/bin/env', 'LEASE=xyz', 'EMPTY=', '/usr/bin/node', 'agent.js', '--resume', 'abc',
  ]);
  assert.equal(Object.keys(run.options.env).some(key => key.startsWith('ZELLIJ')), false);
});

test('zellij creates a missing session before opening its new pane', async () => {
  const spawner = fakeSpawner((_file, args) => {
    if (args[0] === 'list-sessions') return 'main\n';
    if (args[0] === 'attach') return '';
    if (args.includes('list-panes')) return JSON.stringify([{ id: 3, is_plugin: false, exited: false }]);
    if (args.includes('run')) return 'terminal_8\n';
    if (args.includes('close-pane')) return '';
    return '';
  });
  const mux = createZellij({ spawner, env: {} }).bind('main');

  assert.deepEqual(await mux.newWindow('revival', '/tmp', { file: 'claude', args: [], env: {} }),
    { pane: '8', paneOwner: 'revival' });
  assert.deepEqual(spawner.calls[1].args, ['attach', '-b', '-c', 'revival']);
});

test('owner binding is isolated across sequential resolutions with the same pane id', async () => {
  const spawner = fakeSpawner(() => '');
  const zellij = createZellij({ spawner, env: {} });
  const factory = createMultiplexerFactory({
    backends: { tmux: fakeBackend('tmux'), zellij }, getSetting: () => 'auto', env: {},
  });

  await factory.getMultiplexer('zellij', { owner: 'one' }).capturePane('1');
  await factory.getMultiplexer('zellij', { owner: 'two' }).capturePane('1');
  assert.equal(spawner.calls[0].args[1], 'one');
  assert.equal(spawner.calls[1].args[1], 'two');
});

test('tmux backend accepts structured launches and returns paneOwner null', async () => {
  const spawner = fakeSpawner((_file, args) => {
    if (args[0] === 'has-session') throw new Error('missing');
    if (args[0] === 'new-session') return '%9\n';
    return '';
  });
  const mux = createTmux({ spawner, env: {} });

  // tmux pane ids are server-global — paneOwner must stay null so leases match.
  assert.deepEqual(await mux.newWindow('revival', '/tmp', {
    file: 'node', args: ['agent.js'], env: { TOKEN: 'value' },
  }), { pane: '%9', paneOwner: null });
  assert.deepEqual(spawner.calls[1].args, [
    'new-session', '-d', '-s', 'revival', '-c', '/tmp', '-P', '-F', '#{pane_id}',
    '-e', 'TOKEN=value', 'node', 'agent.js',
  ]);
  assert.equal(typeof mux.launchWrapped, 'function');
});

// psmux (tmux on native Windows) runs new-window's command through pwsh/cmd,
// so `C:\Program Files\nodejs\node.exe` died at the space and every Claude
// revival ended in "ready timeout". Only `new-session ... -- argv` is raw.
test('psmux revives into its own session with raw argv and a session-qualified pane', async () => {
  const spawner = fakeSpawner((_file, args) => {
    if (args[0] === 'has-session') return { status: args[2] === 'unsnooze-resumed' ? 0 : 1 };
    if (args[0] === 'new-session') return 'unsnooze-resumed-2:%1\r\n';
    return '';
  });
  const mux = createAnyTmux({ spawner, env: {}, platform: 'win32' });
  const node = 'C:\\Program Files\\nodejs\\node.exe';
  assert.deepEqual(await mux.newWindow('unsnooze-resumed', 'C:\\work', {
    file: node, args: ['unsnooze.js', '_run', 'codex', 'resume', 'id', 'Continue where you left off.'],
    env: { TOKEN: 'v', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
  }), { pane: 'unsnooze-resumed-2:%1', paneOwner: null, session: 'unsnooze-resumed-2' });
  assert.deepEqual(spawner.calls.at(-1).args, [
    'new-session', '-d', '-s', 'unsnooze-resumed-2', '-c', 'C:\\work', '-P', '-F', '#{session_name}:#{pane_id}',
    '-e', 'TOKEN=v', '--', node, 'unsnooze.js', '_run', 'codex', 'resume', 'id', 'Continue where you left off.',
  ]);

  const wrapped = fakeSpawner((_file, args) => ({ status: args[0] === 'has-session' ? 1 : 0 }));
  createAnyTmux({ spawner: wrapped, env: {}, platform: 'win32' }).launchWrapped({ file: node, args: ['a b'], env: {} });
  assert.deepEqual(wrapped.calls.at(-1).args, ['new-session', '-s', 'unsnooze', '--', node, 'a b']);
});

// psmux answers a target pane that is gone with some OTHER pane: send-keys
// exits 0 and types into it. Nothing may reach the pane unless it echoes back.
test('psmux never types into or reads a pane that is gone', async () => {
  const spawner = fakeSpawner((_file, [cmd]) => cmd === 'list-panes' ? 'mine|@4|%3|2468\r\n' : '');
  const mux = createAnyTmux({ spawner, env: {}, platform: 'win32' });
  await assert.rejects(mux.sendText('mine:%9', 'Continue'), /can't find pane: mine:%9/);
  await assert.rejects(mux.capturePane('mine:%9'), /can't find pane/);
  await assert.rejects(mux.closePane('mine:%9'), /can't find pane/);
  await assert.rejects(mux.sendKey('%3', 'Enter'), /can't find pane/);
  assert.ok(spawner.calls.every(c => c.args[0] === 'list-panes'));
});

test('psmux resolves persisted pane ids in any window and uses the verified target for every operation', async () => {
  const identity = 'mine|@4|%3|2468';
  const target = 'mine:@4.%3';
  const spawner = fakeSpawner((_file, [cmd, , spec, ...args]) => {
    if (cmd === 'list-panes') return `other|@1|%3|3333\r\nmine|@1|%1|1234\r\n${identity}\r\n`;
    assert.equal(spec, target);
    if (cmd === 'display-message' && args.at(-1) === '#{pane_current_command}') return 'codex\r\n';
    if (cmd === 'display-message' && args.at(-1) === '#{pane_tty}') return '';
    if (cmd === 'display-message' && args.at(-1) === '#{@unsnooze_owner}') return 'lease\r\n';
    if (cmd === 'display-message') return `${identity}\r\n`;
    if (cmd === 'capture-pane') return 'from pane 3';
    return '';
  });
  const mux = createAnyTmux({ spawner, env: {}, platform: 'win32' });
  assert.equal(await mux.paneAlive('mine:%3'), true);
  assert.equal(await mux.sessionForPane('mine:%3'), 'mine');
  assert.equal(await mux.paneCurrentCommand('mine:%3'), 'codex');
  assert.equal(await mux.paneTty('mine:%3'), null);
  assert.equal(await mux.capturePane('mine:%3'), 'from pane 3');
  assert.equal(await mux.capturePaneVisible('mine:%3'), 'from pane 3');
  assert.equal(await mux.stampPaneOwner('mine:%3', 'lease'), true);
  assert.equal(await mux.paneOwnerStamp('mine:%3'), 'lease');
  await mux.sendText('mine:%3', 'Continue');
  assert.deepEqual(spawner.calls.filter(c => c.args[0] === 'send-keys').map(c => c.args), [
    ['send-keys', '-t', target, '-l', 'Continue'], ['send-keys', '-t', target, 'Enter'],
  ]);
  await mux.closePane('mine:%3');
  assert.deepEqual(spawner.calls.at(-1).args, ['kill-pane', '-t', target]);
});

test('psmux rejects an echoed pane with the wrong PID or the pseudo-pane %0', async () => {
  for (const response of ['mine|@4|%3|9898', 'mine|@4|%0|', 'other|@4|%3|2468', 'mine|@1|%3|2468']) {
    const spawner = fakeSpawner((_file, [cmd]) => cmd === 'list-panes' ? 'mine|@4|%3|2468\n' : `${response}\n`);
    const mux = createAnyTmux({ spawner, env: {}, platform: 'win32' });
    assert.equal(await mux.paneAlive('mine:%3'), false);
    await assert.rejects(mux.sendKey('mine:%3', 'Enter'), /can't find pane/);
    assert.ok(spawner.calls.every(c => ['list-panes', 'display-message'].includes(c.args[0])));
  }
});

test('psmux refuses to submit text after the pane is replaced during the delay', async () => {
  let pid = 2468;
  const spawner = fakeSpawner((_file, [cmd]) => {
    if (cmd === 'send-keys') pid = 9898;
    return `mine|@4|%3|${pid}\n`;
  });
  const mux = createAnyTmux({ spawner, env: {}, platform: 'win32' });
  await assert.rejects(mux.sendText('mine:%3', 'Continue'), /can't find pane/);
  assert.deepEqual(spawner.calls.filter(c => c.args[0] === 'send-keys').map(c => c.args), [
    ['send-keys', '-t', 'mine:@4.%3', '-l', 'Continue'],
  ]);
});

test('a pane inside psmux names its session, since every session starts at %1', () => {
  assert.equal(tmuxPaneFromEnv({ TMUX_PANE: '%1', PSMUX_SESSION: 'unsnooze-2' }), 'unsnooze-2:%1');
  assert.equal(tmuxPaneFromEnv({ TMUX_PANE: '%7' }), '%7');
  assert.equal(tmuxPaneFromEnv({}), null);
  assert.equal(createAnyTmux({ spawner: fakeSpawner(), env: { TMUX_PANE: '%1', PSMUX_SESSION: 's' } }).currentPaneId(), 's:%1');
});

test('launchWrapped names the session, preserves structured argv/env, and returns exit status', () => {
  const tmuxSpawner = fakeSpawner(() => ({ status: 23 }));
  const tmux = createTmux({
    spawner: tmuxSpawner,
    env: { PATH: '/bin', UNSNOOZE_SESSION_NAME: 'wrapped' },
  });
  assert.equal(tmux.launchWrapped({ file: 'node', args: ['agent.js'], env: { TOKEN: 'x' } }), 23);
  // calls[0] is the has-session probe that keeps the name free of collisions.
  // Live discovery (sessionForPane) supersedes env injection — do not inject
  // UNSNOOZE_SESSION_NAME into the child (would leak into spawned daemons).
  assert.deepEqual(tmuxSpawner.calls.at(-1).args,
    ['new-session', '-s', 'wrapped', '-e', 'TOKEN=x', 'node', 'agent.js']);

  let layoutPath;
  let layoutText;
  const createdNames = [];
  const inspectingSpawner = fakeSpawner((_file, args) => {
    if (args[0] === '--session') {
      layoutPath = args[3];
      layoutText = readFileSync(layoutPath, 'utf8');
      return { status: 17, stderr: Buffer.alloc(0) };
    }
    return { status: 0, stdout: '', stderr: Buffer.alloc(0) };
  });
  const inspectingZellij = createZellij({
    spawner: inspectingSpawner,
    env: { PATH: '/bin', ZELLIJ_SESSION_NAME: 'stale', UNSNOOZE_SESSION_NAME: 'wrapped' },
  });
  assert.equal(inspectingZellij.launchWrapped({
    file: 'node', args: ['agent.js'], env: { TOKEN: 'x' },
    onSessionCreated: name => createdNames.push(name),
  }), 17);
  const launch = inspectingSpawner.calls.findLast(call => call.args[0] === '--session');
  assert.deepEqual(launch.args.slice(0, 3), ['--session', 'wrapped', '--new-session-with-layout']);
  assert.match(layoutText, /pane command="\/usr\/bin\/env" close_on_exit=true/);
  assert.match(layoutText, /args "TOKEN=x" "node" "agent\.js"/);
  assert.doesNotMatch(layoutText, /UNSNOOZE_SESSION_NAME/);
  assert.equal(existsSync(layoutPath), false);
  assert.deepEqual(createdNames, []);
  assert.equal(Object.keys(launch.options.env).some(key => key.startsWith('ZELLIJ')), false);
});

test('launchWrapped sidesteps a taken session name instead of dying on a duplicate', () => {
  // tmux/zellij both refuse a session name that is already live ("duplicate
  // session: unsnooze"), so a second concurrent `unsnooze <agent>` must land in
  // its own session rather than colliding with the first one.
  const tmuxSpawner = fakeSpawner((_file, args) => {
    if (args[0] === 'has-session') {
      return { status: args[2] === 'unsnooze' || args[2] === 'unsnooze-2' ? 0 : 1 };
    }
    return { status: 0 };
  });
  const tmux = createTmux({ spawner: tmuxSpawner, env: { PATH: '/bin' } });

  assert.equal(tmux.launchWrapped({ file: 'node', args: ['agent.js'], env: {} }), 0);
  const tmuxLaunch = tmuxSpawner.calls.at(-1).args;
  assert.deepEqual(tmuxLaunch.slice(0, 3), ['new-session', '-s', 'unsnooze-3']);
  assert.equal(tmuxLaunch.some(a => String(a).startsWith('UNSNOOZE_SESSION_NAME=')), false);

  const zellijSpawner = fakeSpawner((_file, args, options) => {
    if (args[0] === 'list-sessions') {
      return options.sync ? { status: 0, stdout: 'unsnooze\nother\n' } : 'unsnooze\nother\n';
    }
    return { status: 0, stderr: Buffer.alloc(0) };
  });
  const zellij = createZellij({ spawner: zellijSpawner, env: { PATH: '/bin' } });

  assert.equal(zellij.launchWrapped({ file: 'node', args: ['agent.js'], env: {} }), 0);
  const zellijLaunch = zellijSpawner.calls.findLast(call => call.args[0] === '--session').args;
  assert.deepEqual(zellijLaunch.slice(0, 3), ['--session', 'unsnooze-2', '--new-session-with-layout']);
});

test('launchWrapped does not retry an ambiguous Zellij failure with a live session', () => {
  let sessionListCalls = 0;
  const spawner = fakeSpawner((_file, args, options) => {
    if (args[0] === 'list-sessions') {
      sessionListCalls += 1;
      const stdout = sessionListCalls === 1
        ? 'unsnooze\n'
        : sessionListCalls === 2
          ? 'unsnooze\nunsnooze-2\n'
          : 'unsnooze\nunsnooze-2\nunsnooze-3\n';
      return options.sync ? { status: 0, stdout } : stdout;
    }
    if (args[1] === 'unsnooze-2') {
      // Zellij prints its duplicate-name error to the inherited stdout, so it
      // is not available in spawnSync's captured stderr.
      return { status: 1, stderr: Buffer.alloc(0) };
    }
    return { status: 0, stderr: Buffer.alloc(0) };
  });
  const createdNames = [];
  const mux = createZellij({ spawner, env: { PATH: '/bin' } });

  assert.throws(() => mux.launchWrapped({
    file: 'node', args: ['agent.js'], env: {},
    onSessionCreated: name => createdNames.push(name),
  }), err => err instanceof AgentDispatchedError
    && err.session === null
    && /may already be running/.test(err.message));

  const launches = spawner.calls.filter(call => call.args[0] === '--session');
  assert.equal(launches.length, 1);
  assert.equal(launches[0].args[1], 'unsnooze-2');
  assert.deepEqual(createdNames, []);
});

test('launchWrapped retries only when Zellij explicitly reports a name collision', () => {
  let sessionListCalls = 0;
  const spawner = fakeSpawner((_file, args, options) => {
    if (args[0] === 'list-sessions') {
      sessionListCalls += 1;
      const stdout = sessionListCalls === 1
        ? 'unsnooze\n'
        : 'unsnooze\nunsnooze-2\nunsnooze-3\n';
      return options.sync ? { status: 0, stdout } : stdout;
    }
    if (args[1] === 'unsnooze-2') {
      return {
        status: 1,
        stderr: Buffer.from('Session with name unsnooze-2 already exists.'),
      };
    }
    return { status: 0, stderr: Buffer.alloc(0) };
  });
  const createdNames = [];
  const mux = createZellij({ spawner, env: { PATH: '/bin' } });

  assert.equal(mux.launchWrapped({
    file: 'node', args: ['agent.js'], env: {},
    onSessionCreated: name => createdNames.push(name),
  }), 0);

  const launches = spawner.calls.filter(call => call.args[0] === '--session');
  assert.equal(launches.length, 2);
  assert.equal(launches[0].args[1], 'unsnooze-2');
  assert.equal(launches[1].args[1], 'unsnooze-3');
  assert.deepEqual(createdNames, ['unsnooze-3']);
});

test('launchWrapped does not record a Zellij session when its layout is rejected', () => {
  const spawner = fakeSpawner((_file, args) => (
    args[0] === 'list-sessions'
      ? { status: 0, stdout: '' }
      : { status: 1, stderr: Buffer.from('Failed to parse Zellij configuration') }
  ));
  const createdNames = [];
  const mux = createZellij({ spawner, env: { PATH: '/bin' } });

  assert.throws(() => mux.launchWrapped({
    file: 'node', args: ['agent.js'], env: {},
    onSessionCreated: name => createdNames.push(name),
  }), SessionCreateError);
  assert.deepEqual(createdNames, []);
});

test('launchWrapped does not record a Zellij session that already closed', () => {
  const spawner = fakeSpawner((_file, args) => (
    args[0] === 'list-sessions'
      ? { status: 0, stdout: '' }
      : { status: 0, stderr: Buffer.alloc(0) }
  ));
  const createdNames = [];
  const mux = createZellij({ spawner, env: { PATH: '/bin' } });

  assert.equal(mux.launchWrapped({
    file: 'node', args: ['agent.js'], env: {},
    onSessionCreated: name => createdNames.push(name),
  }), 0);
  assert.deepEqual(createdNames, []);
});

test('launchWrapped keeps the base name when nothing holds it', () => {
  const spawner = fakeSpawner((_file, args) => (
    args[0] === 'has-session' ? { status: 1 } : { status: 0 }
  ));
  createTmux({ spawner, env: { PATH: '/bin' } }).launchWrapped({ file: 'node', args: [], env: {} });
  assert.deepEqual(spawner.calls.at(-1).args.slice(0, 3), ['new-session', '-s', 'unsnooze']);
});

test('tmux sessionForPane reads #{session_name} and treats blank/error as null', async () => {
  const spawner = fakeSpawner(() => 'main\n');
  const mux = createTmux({ spawner, env: {} });
  assert.equal(await mux.sessionForPane('%1'), 'main');
  assert.deepEqual(spawner.calls[0].args,
    ['display-message', '-t', '%1', '-p', '#{session_name}']);
  assert.equal(await createTmux({ spawner: fakeSpawner(() => '\n'), env: {} }).sessionForPane('%1'), null);
  assert.equal(await createTmux({
    spawner: fakeSpawner(() => { throw new Error('gone'); }), env: {},
  }).sessionForPane('%1'), null);
});

test('zellij sessionForPane returns the bound owner (or ambient env)', async () => {
  const z = createZellij({ spawner: fakeSpawner(() => ''), env: { ZELLIJ_SESSION_NAME: 'ambient' } });
  assert.equal(await z.sessionForPane('1'), 'ambient');
  assert.equal(await z.bind('owned').sessionForPane('1'), 'owned');
});

test('zellij newWindow adds --close-on-exit and closes the default shell pane', async () => {
  let panesListed = 0;
  const spawner = fakeSpawner((_file, args) => {
    if (args[0] === 'list-sessions') return 'main\n';
    if (args[0] === 'attach') return '';
    if (args.includes('list-panes')) {
      panesListed += 1;
      // Default shell pane created by attach -b -c
      return JSON.stringify([{ id: 1, is_plugin: false, exited: false, pane_command: 'zsh' }]);
    }
    if (args.includes('run')) return 'terminal_9\n';
    if (args.includes('close-pane')) return '';
    return '';
  });
  const mux = createZellij({ spawner, env: {} }).bind('main');
  const created = await mux.newWindow('revival', '/tmp', { file: 'claude', args: [], env: {} });
  assert.deepEqual(created, { pane: '9', paneOwner: 'revival' });
  const run = spawner.calls.find(c => c.args.includes('run'));
  assert.ok(run.args.includes('--close-on-exit'));
  const close = spawner.calls.find(c => c.args.includes('close-pane'));
  assert.ok(close, 'default shell pane must be closed after agent pane is added');
  assert.ok(close.args.includes('terminal_1'));
  assert.ok(panesListed >= 1);
});

test('launchWrapped maps Ctrl-C termination to the conventional exit status', () => {
  const spawner = fakeSpawner(() => ({ status: null, signal: 'SIGINT' }));
  assert.equal(createTmux({ spawner, env: {} }).launchWrapped({ file: 'claude', args: [], env: {} }), 130);
});

test('backend probes retain their public surfaces', () => {
  const tmuxSpawner = fakeSpawner(() => ({ status: 0 }));
  const zellijSpawner = fakeSpawner(() => ({ status: 0 }));
  assert.equal(createTmux({ spawner: tmuxSpawner, env: { TMUX: '/tmp/tmux' } }).available(), true);
  assert.equal(createTmux({ spawner: tmuxSpawner, env: { TMUX: '/tmp/tmux' } }).inside(), true);
  assert.equal(createZellij({ spawner: zellijSpawner, env: { ZELLIJ: '0' } }).available(), true);
  assert.equal(createZellij({ spawner: zellijSpawner, env: { ZELLIJ: '0' } }).inside(), true);
});

test('tmux paneAlive requires the target to echo its pane id back (3.7b exits 0 for missing panes)', async () => {
  // tmux 3.7b prints a blank line and exits 0 for a nonexistent -t target, so
  // the exit code alone is not evidence of liveness.
  const blank = createTmux({ spawner: fakeSpawner(() => '\n'), env: {} });
  assert.equal(await blank.paneAlive('%999'), false);
  const real = createTmux({ spawner: fakeSpawner(() => '%42\n'), env: {} });
  assert.equal(await real.paneAlive('%42'), true);
  const erroring = createTmux({ spawner: fakeSpawner(() => { throw new Error('no server'); }), env: {} });
  assert.equal(await erroring.paneAlive('%1'), false);
});

test('tmux clientTtys parses list-clients rows and returns [] on error or detach', async () => {
  const spawner = fakeSpawner(() => '/dev/ttys001\txterm-256color\n/dev/ttys002\tscreen-256color\n');
  const mux = createTmux({ spawner, env: {} });
  assert.deepEqual(await mux.clientTtys('%1'), [
    { tty: '/dev/ttys001', termname: 'xterm-256color' },
    { tty: '/dev/ttys002', termname: 'screen-256color' },
  ]);
  assert.deepEqual(spawner.calls[0].args,
    ['list-clients', '-t', '%1', '-F', '#{client_tty}\t#{client_termname}']);

  // Tty-only row (no tab / empty termname) still yields a client entry.
  const ttyOnly = createTmux({ spawner: fakeSpawner(() => '/dev/ttys009\n'), env: {} });
  assert.deepEqual(await ttyOnly.clientTtys('%1'), [
    { tty: '/dev/ttys009', termname: '' },
  ]);

  const empty = createTmux({ spawner: fakeSpawner(() => ''), env: {} });
  assert.deepEqual(await empty.clientTtys('%1'), []);

  const erroring = createTmux({
    spawner: fakeSpawner(() => { throw new Error('no clients'); }),
    env: {},
  });
  assert.deepEqual(await erroring.clientTtys('%1'), []);
});

test('tmux paneTty returns the path or null on empty/error', async () => {
  const spawner = fakeSpawner(() => '/dev/ttys003\n');
  const mux = createTmux({ spawner, env: {} });
  assert.equal(await mux.paneTty('%7'), '/dev/ttys003');
  assert.deepEqual(spawner.calls[0].args,
    ['display-message', '-t', '%7', '-p', '#{pane_tty}']);

  const blank = createTmux({ spawner: fakeSpawner(() => '\n'), env: {} });
  assert.equal(await blank.paneTty('%7'), null);

  const erroring = createTmux({
    spawner: fakeSpawner(() => { throw new Error('no server'); }),
    env: {},
  });
  assert.equal(await erroring.paneTty('%7'), null);
});

test('tmux globalEnv filters names, skips -REMOVED, and returns {} on error', async () => {
  const envOut = [
    'DISPLAY=:0',
    'SSH_AUTH_SOCK=/tmp/agent.sock',
    'TERM -REMOVED',
    'COLORTERM=truecolor',
    'GONE -REMOVED',
    'FOO=bar=baz',
  ].join('\n') + '\n';
  const spawner = fakeSpawner(() => envOut);
  const mux = createTmux({ spawner, env: {} });
  assert.deepEqual(await mux.globalEnv(['DISPLAY', 'TERM', 'COLORTERM', 'MISSING', 'FOO']), {
    DISPLAY: ':0',
    COLORTERM: 'truecolor',
    FOO: 'bar=baz',
  });
  assert.deepEqual(spawner.calls[0].args, ['show-environment', '-g']);

  // Empty name list is a no-op — no show-environment spawn.
  const idle = fakeSpawner(() => 'SHOULD_NOT_RUN=1\n');
  assert.deepEqual(await createTmux({ spawner: idle, env: {} }).globalEnv(), {});
  assert.deepEqual(await createTmux({ spawner: idle, env: {} }).globalEnv([]), {});
  assert.equal(idle.calls.length, 0);

  const erroring = createTmux({
    spawner: fakeSpawner(() => { throw new Error('no server'); }),
    env: {},
  });
  assert.deepEqual(await erroring.globalEnv(['DISPLAY']), {});
});

test('zellij backend does not expose tmux tty discovery methods', () => {
  const mux = createZellij({ spawner: fakeSpawner(), env: {} });
  assert.equal(typeof mux.clientTtys, 'undefined');
  assert.equal(typeof mux.paneTty, 'undefined');
  assert.equal(typeof mux.globalEnv, 'undefined');
});

// --- F5: launchWrapped must distinguish "tmux could not start the session"
// (degrade to an unwatched agent) from "the session ran and ended" (return
// the status). A silent non-zero return bricks `claude` with no explanation.

test('launchWrapped throws SessionCreateError on tmux-level session failures', () => {
  for (const message of [
    'duplicate session: unsnooze',
    'open terminal failed: not a terminal',
    'error connecting to /private/tmp/tmux-501/default (No such file or directory)',
  ]) {
    const spawner = fakeSpawner((_file, args) => {
      if (args[0] === 'has-session') return { status: 1 };
      return { status: 1, stderr: `${message}\n` };
    });
    const tmux = createTmux({ spawner, env: { PATH: '/bin' } });
    assert.throws(
      () => tmux.launchWrapped({ file: 'node', args: ['agent.js'], env: {} }),
      err => err.name === 'SessionCreateError' && err.message.includes(message.slice(0, 20)),
      `"${message}" must raise SessionCreateError`,
    );
  }
});

test('launchWrapped handles Buffer stderr from spawnSync the same way', () => {
  const spawner = fakeSpawner((_file, args) => {
    if (args[0] === 'has-session') return { status: 1 };
    return { status: 1, stderr: Buffer.from('duplicate session: unsnooze\n') };
  });
  const tmux = createTmux({ spawner, env: { PATH: '/bin' } });
  assert.throws(() => tmux.launchWrapped({ file: 'node', args: [], env: {} }),
    err => err.name === 'SessionCreateError');
});

test('launchWrapped still returns a plain non-zero status without a tmux error signature', () => {
  const spawner = fakeSpawner((_file, args) => {
    if (args[0] === 'has-session') return { status: 1 };
    return { status: 1, stderr: 'deprecation notice: something benign\n' };
  });
  const tmux = createTmux({ spawner, env: { PATH: '/bin' } });
  assert.equal(tmux.launchWrapped({ file: 'node', args: [], env: {} }), 1);
});

test('launchWrapped treats the broader pre-start failure family as SessionCreateError', () => {
  for (const message of [
    'sessions should be nested with care, unset $TMUX to force',
    'create session failed: unknown reason',
    'not a terminal',
    'fatal: could not open socket',
    "couldn't create socket dir: Permission denied",
  ]) {
    const spawner = fakeSpawner((_file, args) => {
      if (args[0] === 'has-session') return { status: 1 };
      return { status: 1, stderr: `${message}\n` };
    });
    const tmux = createTmux({ spawner, env: { PATH: '/bin' } });
    assert.throws(() => tmux.launchWrapped({ file: 'node', args: [], env: {} }),
      err => err.name === 'SessionCreateError', `"${message}" must degrade, not die`);
  }
});

test('zellij capturePane falls back to viewport when --full is unsupported (pre-0.35)', async () => {
  const spawner = fakeSpawner((_file, args) => {
    if (args.includes('--full')) throw new Error('error: unexpected argument --full');
    return 'viewport text';
  });
  const mux = createZellij({ spawner, env: {} }).bind('main');
  assert.equal(await mux.capturePane('3'), 'viewport text', 'first call degrades in place');
  await mux.capturePane('3');
  const fullAttempts = spawner.calls.filter(c => c.args.includes('--full')).length;
  assert.equal(fullAttempts, 1, 'unsupported --full is remembered, not retried every tick');
});

test('cmux backend probes, inside(), and currentPaneId prefer the managed unsnooze pane', () => {
  const spawner = fakeSpawner(() => ({ status: 0 }));
  const env = { CMUX_SOCKET_PATH: '/tmp/cmux.sock', CMUX_SURFACE_ID: 'surface:1' };
  const mux = createCmux({ spawner, env });
  assert.equal(mux.available(), true);
  assert.deepEqual(spawner.calls[0].args, ['--version']);
  assert.equal(mux.inside(), true);
  assert.equal(mux.currentPaneId(), 'surface:1');

  const managed = createCmux({
    spawner: fakeSpawner(),
    env: { ...env, UNSNOOZE_MUX: 'cmux', UNSNOOZE_PANE: 'surface:managed' },
  });
  assert.equal(managed.currentPaneId(), 'surface:managed');

  assert.equal(createCmux({ spawner: fakeSpawner(), env: {} }).inside(), false);
});

test('cmux capturePane requests scrollback with a line limit; capturePaneVisible does not', async () => {
  const spawner = fakeSpawner(() => 'screen text');
  const mux = createCmux({ spawner, env: {} });
  assert.equal(await mux.capturePane('surface:7', 50), 'screen text');
  assert.deepEqual(spawner.calls[0].args,
    ['read-screen', '--surface', 'surface:7', '--scrollback', '--lines', '50']);
  assert.equal(await mux.capturePaneVisible('surface:7'), 'screen text');
  assert.deepEqual(spawner.calls[1].args, ['read-screen', '--surface', 'surface:7']);
});

test('cmux sendText types the literal text then presses enter as a separate call', async () => {
  const spawner = fakeSpawner(() => '');
  const mux = createCmux({ spawner, env: {} });
  await mux.sendText('surface:1', 'hello');
  assert.deepEqual(spawner.calls[0].args, ['send', '--surface', 'surface:1', '--', 'hello']);
  assert.deepEqual(spawner.calls[1].args, ['send-key', '--surface', 'surface:1', 'enter']);
});

test('cmux sendKey maps unsnooze\'s capitalized key names to cmux\'s lowercase vocabulary', async () => {
  const spawner = fakeSpawner(() => '');
  const mux = createCmux({ spawner, env: {} });
  await mux.sendKey('surface:1', 'Down');
  assert.deepEqual(spawner.calls[0].args, ['send-key', '--surface', 'surface:1', 'down']);
  await mux.sendKey('surface:1', 'Up');
  assert.deepEqual(spawner.calls[1].args, ['send-key', '--surface', 'surface:1', 'up']);
  await mux.sendKey('surface:1', 'Enter');
  assert.deepEqual(spawner.calls[2].args, ['send-key', '--surface', 'surface:1', 'enter']);
});

test('cmux paneAlive trusts read-screen\'s exit status — cmux errors explicitly instead of tmux\'s blank-success quirk', async () => {
  const alive = createCmux({ spawner: fakeSpawner(() => ''), env: {} });
  assert.equal(await alive.paneAlive('surface:1'), true);

  const dead = createCmux({
    spawner: fakeSpawner(() => { throw new Error('not_found: Surface not found for the given surface_id'); }),
    env: {},
  });
  assert.equal(await dead.paneAlive('surface:1'), false);
});

test('cmux newWindow creates a workspace, shell-quotes argv for keystroke typing, and returns the created surface ref', async () => {
  const spawner = fakeSpawner((_file, args) => {
    if (args.includes('create')) return JSON.stringify({ workspace_ref: 'workspace:3', surface_ref: 'surface:9' });
    return '';
  });
  const mux = createCmux({ spawner, env: {} });

  const created = await mux.newWindow('revival', '/tmp/project', {
    file: '/usr/bin/node', args: ['agent.js', '--resume', "abc's session"], env: { LEASE: 'xyz', EMPTY: '' },
  });

  assert.deepEqual(created, { pane: 'surface:9', paneOwner: null });
  assert.deepEqual(spawner.calls[0].args, [
    '--json', 'workspace', 'create', '--name', 'revival', '--cwd', '/tmp/project',
    '--command', "'/usr/bin/node' 'agent.js' '--resume' 'abc'\\''s session'",
    '--env', 'LEASE=xyz', '--env', 'EMPTY=',
  ]);
});

test('cmux newWindow carries an untypeable argument as environment, not keystrokes', async () => {
  // `--command` is typed into the workspace's shell, so a newline in it submits
  // half a command and the remainder runs as its own command. Quoting cannot
  // prevent that — the value has to travel out of band.
  const spawner = fakeSpawner((_file, args) => {
    if (args.includes('create')) return JSON.stringify({ surface_ref: 'surface:9' });
    return '';
  });
  const mux = createCmux({ spawner, env: {} });
  const message = 'Continue where you left off.\n\nFocus on the failing test first.';

  await mux.newWindow('revival', '/tmp', {
    file: 'node', args: ['_run', 'codex', 'resume', '01J', message], env: { LEASE: 'xyz' },
  });

  const args = spawner.calls[0].args;
  const command = args[args.indexOf('--command') + 1];
  assert.doesNotMatch(command, /\n/, 'nothing with a newline in it may be typed');
  assert.equal(command, `'node' '_run' 'codex' 'resume' '01J' "$UNSNOOZE_ARGV_5"`);
  assert.ok(args.includes(`UNSNOOZE_ARGV_5=${message}`),
    'the message rides in the workspace environment, where cmux passes it as real argv');
  assert.ok(args.includes('LEASE=xyz'), 'and the caller\'s own environment still goes through');
});

test('cmux newWindow throws when workspace create returns no surface reference', async () => {
  const spawner = fakeSpawner(() => JSON.stringify({ workspace_ref: 'workspace:3' }));
  const mux = createCmux({ spawner, env: {} });
  await assert.rejects(
    () => mux.newWindow('revival', '/tmp', { file: 'claude', args: [], env: {} }),
    /no surface/,
  );
});

test('cmux newWindow throws on unparseable workspace create output', async () => {
  const spawner = fakeSpawner(() => 'not json');
  const mux = createCmux({ spawner, env: {} });
  await assert.rejects(
    () => mux.newWindow('revival', '/tmp', { file: 'claude', args: [], env: {} }),
    /unexpected cmux workspace create output/,
  );
});

test('cmux launchWrapped always throws SessionCreateError — there is no attach-from-outside path', () => {
  const mux = createCmux({ spawner: fakeSpawner(), env: {} });
  assert.throws(
    () => mux.launchWrapped({ file: 'node', args: [], env: {} }),
    err => err.name === 'SessionCreateError',
  );
});

test('cmux closePane targets close-surface', async () => {
  const spawner = fakeSpawner(() => '');
  const mux = createCmux({ spawner, env: {} });
  await mux.closePane('surface:1');
  assert.deepEqual(spawner.calls[0].args, ['close-surface', '--surface', 'surface:1']);
});

test('cmux bind is inert — surface ids are global handles, not scoped to an owning session', () => {
  const mux = createCmux({ spawner: fakeSpawner(), env: {} });
  assert.equal(mux.bind('anything'), mux);
});

test('factory prefers ambient tmux/zellij over cmux, but resolves cmux when only its socket env is set', () => {
  const tmux = fakeBackend('tmux');
  const zellij = fakeBackend('zellij');
  const cmux = fakeBackend('cmux');
  const backends = { tmux, zellij, cmux };

  let env = { TMUX: '/tmp/tmux', CMUX_SOCKET_PATH: '/tmp/cmux.sock' };
  let factory = createMultiplexerFactory({ backends, getSetting: () => 'auto', env });
  assert.equal(factory.getMultiplexer().name, 'tmux');

  env = { ZELLIJ: '0', CMUX_SOCKET_PATH: '/tmp/cmux.sock' };
  factory = createMultiplexerFactory({ backends, getSetting: () => 'auto', env });
  assert.equal(factory.getMultiplexer().name, 'zellij');

  env = { CMUX_SOCKET_PATH: '/tmp/cmux.sock' };
  factory = createMultiplexerFactory({ backends, getSetting: () => 'auto', env });
  assert.equal(factory.getMultiplexer().name, 'cmux');

  factory = createMultiplexerFactory({ backends, getSetting: () => 'cmux', env: {} });
  assert.equal(factory.getMultiplexer().name, 'cmux');
});

// #55: `unsnooze sessions` shows whether anyone is looking at a session. The
// attached-client count rides on the one list-sessions call already made.
test('tmux listSessions reports the attached-client count in the same call', async () => {
  const spawner = fakeSpawner(() => 'unsnooze\t0\nunsnooze-2\t2\nmain\t1\n');
  const rows = await createTmux({ spawner, env: {} }).listSessions();
  assert.deepEqual(rows, [
    { name: 'unsnooze', exited: false, attached: 0 },
    { name: 'unsnooze-2', exited: false, attached: 2 },
    { name: 'main', exited: false, attached: 1 },
  ]);
  assert.equal(spawner.calls.length, 1, 'no extra round-trips per session');
  assert.deepEqual(spawner.calls[0].args, ['list-sessions', '-F', '#{session_name}\t#{session_attached}']);
});

test('psmux listSessions parses CRLF rows, and a blank count reads as unknown, not zero', async () => {
  const spawner = fakeSpawner(() => 'unsnooze\t1\r\nunsnooze-2\t\r\nold\r\n');
  const rows = await createAnyTmux({ spawner, env: {}, platform: 'win32' }).listSessions();
  assert.deepEqual(rows, [
    { name: 'unsnooze', exited: false, attached: 1 },
    { name: 'unsnooze-2', exited: false, attached: null },
    { name: 'old', exited: false, attached: null },
  ]);
});

test('tmux listSessions is empty when no server is running', async () => {
  const spawner = fakeSpawner(() => { throw new Error('no server running'); });
  assert.deepEqual(await createTmux({ spawner, env: {} }).listSessions(), []);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { hookContext } from '../src/hook.js';
import { resolvePaneOwner } from '../src/launcher.js';
import { createMultiplexerFactory } from '../src/multiplexer.js';
import { attachHint } from '../src/multiplexers/session-name.js';
import { MUX_NAMES } from '../src/config.js';
import { attachHintRemote } from '../src/fleet.js';

const SOCKET = '/Users/me/.local/state/herdr-core/default/default.sock';

function fakeBackend(name, { installed = true } = {}) {
  return { name, available: () => installed, inside: () => false, bind() { return this; } };
}

const allBackends = (installed = {}) => Object.fromEntries(
  ['tmux', 'zellij', 'herdr', 'hc', 'cmux', 'headless']
    .map(name => [name, fakeBackend(name, { installed: installed[name] ?? false })]));

const resolve = (env, { setting = 'auto', installed } = {}) => createMultiplexerFactory({
  backends: allBackends(installed), getSetting: () => setting, env,
}).getMultiplexer().name;

test('hc is a registered multiplexer', () => {
  assert.ok(MUX_NAMES.includes('hc'));
});

test('factory resolves hc from a herdr-core terminal', () => {
  assert.equal(resolve({ HC_TERMINAL_ID: 't1f' }), 'hc');
  assert.equal(resolve({}, { setting: 'hc' }), 'hc');
});

test('a multiplexer started inside a herdr-core tab wins over the tab', () => {
  // tmux, zellij and herdr panes started from a tab inherit HC_TERMINAL_ID; the
  // inner multiplexer is the one holding the agent's pane.
  assert.equal(resolve({ HC_TERMINAL_ID: 't1c', TMUX: '/tmp/tmux-501/default,1,0' }), 'tmux');
  assert.equal(resolve({ HC_TERMINAL_ID: 't1c', ZELLIJ: '0' }), 'zellij');
  assert.equal(resolve({ HC_TERMINAL_ID: 't1c', HERDR_ENV: '1' }), 'herdr');
});

test('an installed hc is never the wrap target outside a herdr-core tab', () => {
  // hc cannot wrap a plain shell (launchWrapped refuses), so being installed
  // does not make it the default the way tmux/zellij/herdr do.
  assert.equal(resolve({}, { installed: { hc: true, headless: true } }), 'headless');
  assert.equal(resolve({}, { installed: { hc: true, tmux: true } }), 'tmux');
});

test('hook records a herdr-core tab: its address and its server socket', () => {
  assert.deepEqual(hookContext({ HC_TERMINAL_ID: 't1f', HC_TERMINAL_SOCKET: SOCKET }, {}), {
    muxName: 'hc', pane: 't1f', paneOwner: SOCKET,
  });
  assert.deepEqual(hookContext({ HC_TERMINAL_ID: 't1f' }, {}), {
    muxName: 'hc', pane: 't1f', paneOwner: null,
  });
});

test('hook prefers the managed hc address over the ambient tab', () => {
  assert.deepEqual(hookContext({
    UNSNOOZE_MUX: 'hc', UNSNOOZE_PANE: 't2a', UNSNOOZE_PANE_OWNER: SOCKET,
    HC_TERMINAL_ID: 'ambient', HC_TERMINAL_SOCKET: '/other.sock',
  }, {}), { muxName: 'hc', pane: 't2a', paneOwner: SOCKET });
});

test('hook in a tmux pane inside a herdr-core tab records the tmux pane', () => {
  assert.deepEqual(hookContext({
    HC_TERMINAL_ID: 't1c', HC_TERMINAL_SOCKET: SOCKET, TMUX: '/tmp/tmux-501/default,1,0', TMUX_PANE: '%5',
  }, {}), { muxName: 'tmux', pane: '%5', paneOwner: null });
});

test('launcher resolves the hc pane owner to the tab\'s server socket', () => {
  assert.equal(resolvePaneOwner('hc', { HC_TERMINAL_SOCKET: SOCKET }), SOCKET);
  assert.equal(resolvePaneOwner('hc', {
    UNSNOOZE_MUX: 'hc', UNSNOOZE_PANE_OWNER: '/managed.sock', HC_TERMINAL_SOCKET: SOCKET,
  }), '/managed.sock');
  assert.equal(resolvePaneOwner('hc', { UNSNOOZE_MUX: 'hc', UNSNOOZE_PANE_OWNER: '' }), null);
  assert.equal(resolvePaneOwner('hc', {}), null);
});

test('attach hint for hc names the terminal', () => {
  assert.equal(attachHint('hc', 't2a'), 'hc attach t2a');
  assert.equal(attachHint('hc', null), null);
});

test('remote attach hint for hc attaches to the terminal over ssh', () => {
  assert.equal(attachHintRemote('gpu', 'hc', 't2a'), "ssh -t gpu 'hc attach t2a'");
});

test('hook records no pane for a Claude that is not the terminal\'s own UI', () => {
  // `claude rc` runs sessions as SDK children in its own terminal: the tab is
  // rc's screen, and typing a wake message there would drive rc, not them.
  assert.deepEqual(hookContext({
    HC_TERMINAL_ID: 't1j', HC_TERMINAL_SOCKET: SOCKET, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli',
  }, {}), { muxName: 'hc', pane: null, paneOwner: null });
  assert.equal(hookContext({ TMUX: '/tmp/t,1,0', TMUX_PANE: '%3', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, {}).pane, null);
  assert.equal(hookContext({ HC_TERMINAL_ID: 't1f', CLAUDE_CODE_ENTRYPOINT: 'cli' }, {}).pane, 't1f');
});

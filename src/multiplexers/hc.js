// herdr-core (https://herdr.dev), driven through its `hc` command line.
//
// herdr-core is the terminal server behind the Herdr app: every tab is a
// terminal it keeps alive, addressed `t7`, `t1f`, ... and each one exports
// HC_TERMINAL_ID to the programs it runs. This is a different program from the
// `herdr` multiplexer (multiplexers/herdr.js): different binary, different
// addresses, no sessions or workspaces. Verified against hc 0.1.23.
//
// Like a herdr pane, a herdr-core tab outlives the agent: when claude exits the
// user's shell is still there. Ownership (stamp/lease) and the foreground
// command are what the resumer checks before typing, as everywhere else.

import { execFile as execFileCb, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

import { SessionCreateError } from './session-name.js';
import { claudeTerminalPids, registryDir } from '../sessions.js';

const execFileAsync = promisify(execFileCb);

function defaultSpawner(file, args, { sync = false, ...options } = {}) {
  if (sync) return spawnSync(file, args, options);
  return execFileAsync(file, args, options).then(({ stdout }) => stdout);
}

export { SessionCreateError };

// unsnooze only ever presses these (menu driving and a submit); hc takes
// lowercase key names.
const KEY_NAMES = { Enter: 'enter', Up: 'up', Down: 'down', Escape: 'esc' };

const OWNER_LABEL = 'unsnooze.owner';

// Variables that make an hc call act AS the terminal it was issued from: with
// them, `hc run` parents the new terminal to the caller (and ends it when the
// caller's program ends). unsnooze's calls are never on a terminal's behalf.
const CALLER_VARS = ['HC_TERMINAL_ID', 'HC_SCOPE'];

// pid → ppid, from `ps -A -o pid=,ppid=`.
export function parseProcessTable(stdout) {
  const table = new Map();
  for (const line of String(stdout).split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (match) table.set(Number(match[1]), Number(match[2]));
  }
  return table;
}

async function readProcessParents() {
  const { stdout } = await execFileAsync('ps', ['-A', '-o', 'pid=,ppid=']);
  return parseProcessTable(stdout);
}

function readProcessParentsSync() {
  const result = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error('unsnooze: ps failed');
  return parseProcessTable(result.stdout);
}

// The process and every ancestor of it, stopping at init and at any cycle.
function lineage(pid, parents) {
  const seen = new Set();
  for (let at = pid; at > 1 && !seen.has(at); at = parents.get(at)) seen.add(at);
  return seen;
}

function parseJson(stdout, what) {
  try {
    return JSON.parse(String(stdout));
  } catch {
    throw new Error(`unsnooze: unexpected hc ${what} output: ${String(stdout).slice(0, 200)}`);
  }
}

export function createHc({
  spawner = defaultSpawner,
  env = process.env,
  sessionPids = claudeTerminalPids,
  processParents = readProcessParents,
  processParentsSync = readProcessParentsSync,
  platform = process.platform,
  socketExists = existsSync,
} = {}) {
  // The socket hc's default routing reaches when no owner is bound: HC_SOCKET,
  // else the server HC_SESSION names (default "default") at
  // $XDG_STATE_HOME/herdr-core/<name>/<name>.sock — the layout of hc 0.1.23.
  // Only an existing socket counts: a guess that names nothing leaves the
  // pane ownerless, and an ownerless pane is never typed into.
  const defaultSocket = () => {
    if (env.HC_SOCKET) return isAbsolute(env.HC_SOCKET) ? env.HC_SOCKET : null;
    const name = env.HC_SESSION || 'default';
    const stateHome = env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
    const path = join(stateHome, 'herdr-core', name, `${name}.sock`);
    try { return socketExists(path) ? path : null; } catch { return null; }
  };

  const build = owner => {
    // The owner is the herdr-core server's socket (the terminal's
    // HC_TERMINAL_SOCKET). Addresses are per-server, so a bound backend talks
    // to exactly that server; unbound, hc's own default routing applies.
    const childEnv = () => {
      const next = { ...env };
      for (const key of CALLER_VARS) delete next[key];
      if (owner) {
        next.HC_SOCKET = owner;
        delete next.HC_SESSION;
      }
      return next;
    };
    const run = (...args) => spawner('hc', args, { env: childEnv() });
    // Typing reaches a terminal by address, and addresses are per server: as
    // herdr.js does without a session, refuse rather than let hc's default
    // routing pick a server that may hold a different t1f.
    const typed = (...args) => {
      if (!owner) throw new Error('unsnooze: hc pane operation requires a server socket owner');
      return run(...args);
    };
    // The server a call with no bound owner actually reached.
    const serverSocket = () => owner || defaultSocket();
    const getTerminal = async address => parseJson(await run('get', address, '--json'), 'get');

    const backend = {
      name: 'hc',
      owner,

      available() {
        // Its pane finder reads the process tree with ps(1) and revivals go
        // through env(1); neither exists on Windows.
        if (platform === 'win32') return false;
        try {
          const result = spawner('hc', ['--version'], { sync: true, encoding: 'utf8', env: childEnv() });
          return result?.status === 0 && /^hc \d+\.\d+/.test(String(result.stdout));
        } catch {
          return false;
        }
      },

      inside() { return !!env.HC_TERMINAL_ID; },

      currentPaneId() {
        if (env.UNSNOOZE_MUX === 'hc' && env.UNSNOOZE_PANE) return env.UNSNOOZE_PANE;
        return env.HC_TERMINAL_ID || null;
      },

      // Whether this terminal's own program (the tab's shell, or what `hc run`
      // started) is `pid` or an ancestor of it. HC_TERMINAL_ID is inherited by
      // everything a tab starts — `code .`, a terminal app opened from it — so
      // the variable alone does not mean the agent runs in that tab. Anything
      // unreadable is "no". Synchronous: the launcher decides before it
      // starts the agent.
      runsProcess(pane, pid) {
        if (!pane || platform === 'win32') return false;
        try {
          const result = spawner('hc', ['get', String(pane), '--json'], { sync: true, encoding: 'utf8', env: childEnv() });
          if (result?.status !== 0) return false;
          const info = parseJson(result.stdout, 'get');
          return Number.isInteger(info?.pid) && lineage(pid, processParentsSync()).has(info.pid);
        } catch {
          return false;
        }
      },

      // Before typing into a recorded terminal: false when Claude's registry
      // shows this conversation running and none of its processes is in this
      // terminal (the stop was misattributed, and whatever claude the tab runs
      // is another conversation); null when there is nothing to compare.
      async paneHoldsSession(pane, sessionId, { claudeDir = null } = {}) {
        if (!sessionId || platform === 'win32') return null;
        const pids = sessionPids(sessionId, registryDir(claudeDir));
        if (pids.length === 0) return null;
        try {
          const parents = await processParents();
          const live = pids.filter(pid => parents.has(pid));
          if (live.length === 0) return null;
          const info = await getTerminal(String(pane));
          if (!Number.isInteger(info?.pid)) return null;
          return live.some(pid => lineage(pid, parents).has(info.pid));
        } catch {
          return null;
        }
      },

      // The live screen. Every decision reads only its last few rows (banner,
      // busy footer, prompt), so history is not fetched on the hot path.
      async capturePane(pane, lines = 200) {
        void lines;
        return run('read', String(pane));
      },

      async capturePaneVisible(pane) {
        return run('read', String(pane));
      },

      // History, for `unsnooze report`.
      async captureScrollback(pane, lines = 200) {
        return run('read', String(pane), '--lines', String(lines));
      },

      // `hc send` pastes the text and presses Enter itself (after any draft the
      // user is still typing), so there is no separate submit. `--` keeps a
      // message that starts with a dash from being read as an option.
      async sendText(pane, text) {
        await typed('send', String(pane), '--', text);
      },

      async sendKey(pane, key) {
        await typed('keys', String(pane), KEY_NAMES[key] || String(key).toLowerCase());
      },

      // The unit a user attaches to (`hc attach <address>`), recorded as the
      // stop's session so attach hints name something real.
      async sessionForPane(pane) {
        return String(pane);
      },

      async paneAlive(pane) {
        try {
          return (await getTerminal(String(pane)))?.state === 'live';
        } catch {
          return false;
        }
      },

      // argv[0], not `name`: Claude Code retitles its process to its version
      // ("2.1.340"), which would never read as the agent.
      async paneCurrentCommand(pane) {
        try {
          const foreground = (await getTerminal(String(pane)))?.foreground;
          if (!foreground) return null;
          if (Array.isArray(foreground.argv) && foreground.argv[0]) return basename(foreground.argv[0]);
          return foreground.name ? basename(foreground.name) : null;
        } catch {
          return null;
        }
      },

      // Pane identity, the contract tmux gets from `@unsnooze_owner`: a label
      // on the terminal, read back through `hc get`.
      async stampPaneOwner(pane, leaseId) {
        try {
          await run('label', String(pane), `${OWNER_LABEL}=${leaseId}`);
          return true;
        } catch {
          return false;
        }
      },

      async paneOwnerStamp(pane) {
        try {
          return (await getTerminal(String(pane)))?.labels?.[OWNER_LABEL] || null;
        } catch {
          return null;
        }
      },

      // Every live terminal on this server whose shell is an ancestor of a
      // Claude process holding this conversation. herdr-core does not know
      // agent session ids, but Claude records its pid per session, and the
      // process tree joins the two — through the unsnooze launcher too, which
      // sits between the tab's shell and claude. A claude in a tmux attached
      // from a tab is the tmux server's child, not the tab's, and is not
      // reported: that pane belongs to tmux.
      //
      // Asked about every pane-less stop on the machine, so the cheap check
      // (any Claude terminal at all?) comes first and hc is not run without
      // one. No herdr-core (not installed, no server running, unreachable) is
      // "no terminal holds it"; only a partial read of a live server throws.
      async findSessionPanes(sessionId, { agent = null, claudeDir = null } = {}) {
        if (!sessionId || (agent && agent !== 'claude')) return [];
        const pids = sessionPids(sessionId, registryDir(claudeDir));
        if (pids.length === 0) return [];
        if (!backend.available()) return [];
        let lsOut;
        try { lsOut = await run('ls', '--json'); } catch { return []; }
        const paneOwner = serverSocket();
        const listed = parseJson(lsOut, 'ls');
        const terminals = (Array.isArray(listed?.terminals) ? listed.terminals : [])
          .filter(row => row?.state === 'live' && row.address && !String(row.address).includes('/'));
        if (terminals.length === 0) return [];
        const parents = await processParents();
        const holders = new Set(pids.flatMap(pid => [...lineage(pid, parents)]));
        const found = [];
        let failure = null;
        for (const row of terminals) {
          let info;
          try { info = await getTerminal(String(row.address)); } catch (err) { failure ??= err; continue; }
          if (!holders.has(info?.pid)) continue;
          found.push({
            pane: String(row.address),
            paneOwner,
            status: info.status?.state ?? null,
            stamp: info.labels?.[OWNER_LABEL] ?? null,
          });
        }
        // An unreadable terminal may hold the conversation: a partial answer
        // must not read as "no other pane".
        if (failure) throw failure;
        return found;
      },

      // A new terminal on the server, detached from whoever asked (a revival
      // issued from inside a tab must not die with that tab's program). hc
      // runs argv directly, so nothing is shell-quoted; it does not pass the
      // caller's environment, so the launch env rides in front through env(1).
      async newWindow(sessionName, cwd, launchSpec) {
        void sessionName;   // herdr-core has no sessions to join
        const assignments = Object.entries(launchSpec?.env || {})
          .filter(([, value]) => value !== undefined)
          .map(([key, value]) => `${key}=${value}`);
        const argv = [launchSpec.file, ...(launchSpec.args || [])];
        const out = await run('run', '--bg', '--json', '--no-parent', '--cwd', cwd, '--',
          ...(assignments.length ? ['/usr/bin/env', ...assignments] : []), ...argv);
        const created = parseJson(out, 'run');
        if (!created?.address) throw new Error('unsnooze: hc run returned no terminal address');
        const pane = String(created.address);
        // `session` is what status and attach hints name: herdr-core has no
        // session, so it is the terminal itself (`hc attach t2a`).
        return { pane, paneOwner: serverSocket(), session: pane };
      },

      // A herdr-core terminal is started from the Herdr app (or `hc run`), not
      // wrapped around a plain shell and attached to the way a tmux session is.
      launchWrapped() {
        throw new SessionCreateError(
          'herdr-core terminals cannot be started from outside herdr-core — open a Herdr tab and run the command there');
      },

      async closePane(pane) {
        await run('kill', String(pane));
        try { await run('rm', String(pane)); } catch { /* not finished yet; hc ls hides it either way */ }
      },

      // Only a socket path selects a server. Callers that bind every backend
      // to a session name (reopen falls back to one) get hc's default routing.
      bind(nextOwner) {
        return build(typeof nextOwner === 'string' && isAbsolute(nextOwner) ? nextOwner : null);
      },
    };
    return backend;
  };

  return build(null);
}

const hc = createHc();

export const available = (...args) => hc.available(...args);
export const inside = (...args) => hc.inside(...args);
export const currentPaneId = (...args) => hc.currentPaneId(...args);
export const launchWrapped = (...args) => hc.launchWrapped(...args);

export default hc;

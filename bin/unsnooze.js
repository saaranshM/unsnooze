#!/usr/bin/env node
// unsnooze — subcommand router; anything unrecognized is treated as claude
// args and passed through the launcher (back-compat with the zsh wrapper).

import { spawnSync } from 'node:child_process';

const [, , cmd, ...rest] = process.argv;

// --- upgrade-window fail-safe -----------------------------------------------
// During `npm install -g` the package dir is briefly half-written: bin/ can
// exist while src/ is missing, so the zsh wrapper's file guard passes but the
// dynamic imports below throw ERR_MODULE_NOT_FOUND. That window once produced
// an instantly-dying wrapped tmux session for every `claude` (and 12,989
// launchd daemon crash-loops). Rules: agent-launch paths degrade to the plain
// CLI; background paths (hook/monitor/resumer/daemon) exit 0 quietly. Only
// module LOAD failures are caught — a runtime error after the module loaded
// must not re-run an agent that may already have run.

// Mirrors each adapter's bin resolution without importing src/. Codex loses
// its PATH walk here — plain `codex` is the correct degraded answer.
const AGENT_FALLBACK_BINS = {
  claude: () => process.env.UNSNOOZE_CLAUDE_BIN || 'claude',
  codex: () => process.env.UNSNOOZE_CODEX_BIN || 'codex',
  grok: () => process.env.UNSNOOZE_GROK_BIN || 'grok',
  qwen: () => process.env.UNSNOOZE_QWEN_BIN || 'qwen',
  kimi: () => process.env.UNSNOOZE_KIMI_BIN || 'kimi',
  opencode: () => process.env.UNSNOOZE_OPENCODE_BIN || 'opencode',
  agy: () => process.env.UNSNOOZE_AGY_BIN || 'agy',
  cursor: () => process.env.UNSNOOZE_CURSOR_BIN || 'cursor-agent',
};

async function safeImport(specifier) {
  try {
    return await import(specifier);
  } catch {
    return null;   // missing/half-written module — caller picks the degraded path
  }
}

function runAgentFallback(agentId, args) {
  const bin = (AGENT_FALLBACK_BINS[agentId] || AGENT_FALLBACK_BINS.claude)();
  process.stderr.write('unsnooze: install incomplete (upgrade in progress?) — running without limit-watch.\n');
  const r = spawnSync(bin, args, {
    stdio: 'inherit',
    env: { ...process.env, UNSNOOZE_ACTIVE: '1' },
  });
  return r.status ?? 1;
}

// Only human-facing commands may print update notices — never the wrapper
// passthrough, hooks, or daemons (their output lands in agent panes/logs).
const USER_FACING = new Set(['status', 'resume-now', 'cancel', 'message', 'config', 'logs', 'report', 'sessions', 'reap', 'doctor', 'preview', 'usage', 'dashboard', 'hosts', 'fleet', 'prompt', 'design', 'help', '-h', '--help', '--help-unsnooze']);

// Every named subcommand; anything else (or no args) is an agent launch.
const NAMED_COMMANDS = new Set([
  ...USER_FACING, 'setup', 'install', 'uninstall', 'update', 'daemon',
  '_hook-stopfailure', '_monitor', '_run', '_resumer', '_update-check', '_remote', '_askpass',
]);
const isLaunchPath = cmd === '_run' || cmd === undefined || !NAMED_COMMANDS.has(cmd);
const launchArgs = cmd === '_run' ? rest.slice(1) : (cmd === undefined ? [] : [cmd, ...rest]);

// Post-session update notice (update-notifier pattern): wrapper-only users
// never run `unsnooze status`, so the moment the agent exits — screen
// restored, user at their prompt — is where a notice reliably reaches them.
// Outer process only: inside any multiplexer our stderr is a pane that may be
// about to close (wrapped sessions die with the agent); the outer wrapper
// prints on the real terminal after tmux/zellij hands the screen back.
async function maybeLaunchExitNotice(args) {
  try {
    if (process.env.TMUX || process.env.ZELLIJ || process.env.UNSNOOZE_ACTIVE === '1') return;
    if (!process.stderr.isTTY) return;                            // pipes, CI, scripts
    if (args.some(a => a === '-p' || a === '--print' || a === '-h' || a === '--help' || a === '-v' || a === '-V' || a === '--version')) return;  // non-interactive runs
    const mod = await safeImport('../src/update-check.js');
    if (!mod) return;
    const notice = mod.launchExitNotice();
    if (notice) process.stderr.write(`\n${notice}\n`);
    // Keep the cache fresh for users who only ever launch agents — without
    // this, no daemon and no user-facing command means no check ever runs.
    if (mod.isCacheStale()) {
      const spawnMod = await safeImport('../src/spawn.js');
      spawnMod?.spawnDetached(['_update-check']);
    }
  } catch { /* notices must never break the launch path */ }
}

async function maybeUpdateNotices() {
  try {
    const { whatsNewNotice, updateNotice, isCacheStale } = await import('../src/update-check.js');
    const whatsNew = whatsNewNotice();
    if (whatsNew) console.error(`\n${whatsNew}`);
    const notice = updateNotice();
    if (notice) console.error(`\n${notice}`);
    if (isCacheStale()) {
      const { spawnDetached } = await import('../src/spawn.js');
      spawnDetached(['_update-check']);
    }
  } catch { /* update UX must never break a command */ }
}

async function main() {
  switch (cmd) {
    case 'status': {
      const { cmdStatus } = await import('../src/cli.js');
      return cmdStatus(rest);
    }
    case 'resume-now': {
      const { cmdResumeNow } = await import('../src/cli.js');
      return cmdResumeNow(rest[0]);
    }
    case 'cancel': {
      const { cmdCancel } = await import('../src/cli.js');
      return cmdCancel(rest[0]);
    }
    case 'logs': {
      const { cmdLogs } = await import('../src/cli.js');
      return cmdLogs(rest.includes('-f'));
    }
    case 'setup': {
      const { runWizard } = await import('../src/wizard.js');
      return runWizard();
    }
    case 'report': {
      const { cmdReport } = await import('../src/report.js');
      return cmdReport(rest);
    }
    case 'message': {
      const { cmdMessage } = await import('../src/cli.js');
      return cmdMessage(rest);
    }
    case 'config': {
      const { cmdConfig } = await import('../src/cli.js');
      return cmdConfig(rest);
    }
    case 'sessions': {
      const { cmdSessions } = await import('../src/cli.js');
      return cmdSessions();
    }
    case 'reap': {
      const { cmdReap } = await import('../src/cli.js');
      return cmdReap(rest);
    }
    case 'doctor': {
      const { cmdDoctor } = await import('../src/doctor.js');
      return cmdDoctor(rest);
    }
    case 'design': {
      const { cmdDesign } = await import('../src/design.js');
      return cmdDesign(rest);
    }
    case 'preview': {
      const { cmdPreview } = await import('../src/cli.js');
      return cmdPreview(rest);
    }
    case 'dashboard': {
      const { cmdDashboard } = await import('../src/dashboard/run.js');
      return cmdDashboard(rest);
    }
    case 'usage': {
      const { cmdUsage } = await import('../src/usage.js');
      return cmdUsage(rest);
    }
    case 'prime': {
      const { cmdPrime } = await import('../src/prime.js');
      return cmdPrime(rest);
    }
    case 'hosts': {
      const { cmdHosts } = await import('../src/fleet.js');
      return cmdHosts(rest);
    }
    case 'fleet': {
      const { cmdFleet } = await import('../src/fleet.js');
      return cmdFleet(rest);
    }
    case 'prompt': {
      const { cmdPrompt } = await import('../src/prompt.js');
      return cmdPrompt(rest);
    }
    case 'install': {
      const { cmdInstall } = await import('../src/install.js');
      return cmdInstall(rest);
    }
    case 'uninstall': {
      const { cmdUninstall } = await import('../src/install.js');
      return cmdUninstall(rest);
    }
    case '_hook-stopfailure': {
      const mod = await safeImport('../src/hook.js');
      if (!mod) return 0;   // never fail (or pollute) an agent turn
      return mod.runHook(rest);
    }
    case '_monitor': {
      if (!rest[0] || !rest[2]) { console.error('unsnooze _monitor: mux owner pane required'); return 2; }
      const mod = await safeImport('../src/monitor.js');
      if (!mod) return 0;   // detached — nothing useful to report
      return mod.runMonitor(rest[0], rest[1], rest[2], rest[3], rest[4]);
    }
    case '_run': {
      if (!rest[0]) { console.error('unsnooze _run: agent id required'); return 2; }
      const mod = await safeImport('../src/launcher.js');
      if (!mod) return runAgentFallback(rest[0], rest.slice(1));
      return mod.runLauncher(rest.slice(1), rest[0]);
    }
    case '_resumer': {
      const mod = await safeImport('../src/resumer.js');
      if (!mod) return 0;
      return mod.runResumer();
    }
    case '_remote': {
      const mod = await safeImport('../src/remote.js');
      if (!mod) return 1;
      return mod.cmdRemote(rest);
    }
    case '_askpass': {
      const mod = await safeImport('../src/askpass.js');
      if (!mod) return 1;
      return mod.cmdAskpass(rest);
    }
    case 'update': {
      const { runSelfUpdate } = await import('../src/update-check.js');
      return runSelfUpdate();
    }
    case '_update-check': {
      const mod = await safeImport('../src/update-check.js');
      if (!mod) return 0;
      return mod.runUpdateCheck();
    }
    case 'daemon': {
      // Persistent resumer + transcript watcher: detects and revives limit
      // stops from GUI surfaces (VS Code extension, desktop apps) where no
      // shell wrapper or multiplexer pane exists. Run via launchd/systemd, on
      // demand on native Windows (spawn.js ensureDaemon), or from a shell.
      // Exit 0 on load failure: with launchd KeepAlive a crash here means an
      // instant-respawn crash-loop for the whole upgrade window.
      const resumerMod = await safeImport('../src/resumer.js');
      const watcherMod = await safeImport('../src/watcher.js');
      const spawnMod = await safeImport('../src/spawn.js');
      if (!resumerMod || !watcherMod || !spawnMod) return 0;
      // Started by hand from a herdr-core tab: that tab is not where the
      // stops this daemon finds belong (spawn.js TERMINAL_ENV).
      spawnMod.forgetTerminalEnv?.();
      const { runResumer } = resumerMod;
      const { createWatcher } = watcherMod;
      const controller = new AbortController();
      process.on('SIGTERM', () => controller.abort());
      process.on('SIGINT', () => controller.abort());
      // Native Windows has no launchd/systemd to keep this a single instance,
      // and the wrappers and the hook can both start one at once. Claim the
      // pidfile before doing anything else: a daemon that finds a live one
      // already running exits here, and one that later finds itself replaced
      // stands down. --on-demand (how ensureDaemon starts it) also ties the
      // daemon to its marker, so uninstall ends it rather than sign-out.
      const onDemand = rest.includes('--on-demand');
      let releaseDaemon = null;
      if (process.platform === 'win32') {
        const wanted = onDemand ? () => spawnMod.onDemandWanted() : () => true;
        if (!wanted()) return 0;   // uninstalled between the start and now
        releaseDaemon = spawnMod.claimDaemon({ onLost: () => controller.abort(), wanted });
        if (!releaseDaemon) {
          // Reaches a terminal only when a user ran `unsnooze daemon` by hand;
          // an on-demand start has nowhere to print.
          const pid = spawnMod.runningDaemonPid();
          console.error(`unsnooze: the daemon is already running${pid ? ` (pid ${pid})` : ''} — not starting another`);
          return 0;
        }
      }
      // From the claim on, every way out gives it back.
      try {
        // Self-heal pre-1.12 autostart units: they lack PATH, so this daemon
        // cannot find tmux and every revival dies. Healing rewrites the unit
        // and reloads it — which intentionally kills THIS process; the
        // supervisor restarts us under the fixed unit. One-time: healed units
        // pass the check forever after.
        const installMod = await safeImport('../src/install.js');
        if (installMod?.healDaemonAutostart) {
          try {
            const healed = installMod.healDaemonAutostart();
            if (healed) {
              const lm = await safeImport('../src/logger.js');
              lm?.log('daemon', `autostart unit lacked PATH — regenerated ${healed}, reloading (self-heal)`);
            }
          } catch { /* heal is best-effort — a broken unit must not block the daemon */ }
        }
        // daemon.log is launchd/systemd-captured stdout+stderr. launchd holds
        // an open fd on it for our whole lifetime, so rotation must be
        // copy-truncate: renaming would leave launchd appending to the renamed
        // inode forever, with no fresh daemon.log until the next respawn.
        const loggerMod = await safeImport('../src/logger.js');
        const configMod = await safeImport('../src/config.js');
        if (loggerMod && configMod) {
          const { join } = await import('node:path');
          loggerMod.copyTruncateIfLarge(join(configMod.STATE_DIR, 'daemon.log'));
        }
        // Version-skew guard: when npm swaps the package underneath us, exit
        // cleanly so launchd/systemd restart the daemon on the fresh code.
        // Interval stays at 15 minutes on purpose — a tighter loop raises the
        // odds of restarting INTO a half-installed package, which is the
        // crash-loop the unit throttles exist to survive.
        // Exiting is only safe under a supervisor. `unsnooze daemon` run from a
        // shell has nothing to restart it, so there it warns and keeps watching
        // rather than ending GUI watching silently.
        const updMod = await safeImport('../src/update-check.js');
        const notifyMod = await safeImport('../src/notify.js');
        if (updMod?.hasVersionSkew) {
          let warnedSkew = false;
          setInterval(() => {
            const action = updMod.daemonSkewAction({
              skewed: updMod.hasVersionSkew(),
              // Unknown means assume supervised: that is how the daemon is
              // installed for all but a handful of users, and it preserves the
              // long-standing behavior when install.js could not be loaded.
              supervised: installMod?.isSupervised ? installMod.isSupervised() : true,
              alreadyWarned: warnedSkew,
            });
            if (action === 'restart') controller.abort();
            else if (action === 'warn') {
              warnedSkew = true;
              const msg = 'package was upgraded on disk but this daemon is not supervised — '
                + 'still running the old code; '
                + (onDemand ? 'run `unsnooze install --daemon` to restart it' : 'restart it to pick up the new version');
              loggerMod?.log('daemon', msg);
              notifyMod?.notify('unsnooze needs a restart', msg, { priority: 4 });
            }
          }, 15 * 60_000).unref();
        }
        // Daily update check from the daemon: GUI-only users never run CLI
        // commands, so this is what gets them the "new version" desktop toast.
        const { spawnDetached } = spawnMod;
        spawnDetached(['_update-check']);
        setInterval(() => spawnDetached(['_update-check']), 24 * 3_600_000).unref();
        return await runResumer({ persistent: true, watcher: createWatcher(), signal: controller.signal });
      } finally {
        releaseDaemon?.();
      }
    }
    case 'help':
    case '-h':
    case '--help':
    case '--help-unsnooze': {
      console.log(`unsnooze — wakes every limit-stopped AI coding session when the limit resets

Usage:
  unsnooze [claude args...]        run claude under limit-watch (default)
  unsnooze _run <agent> [args...]  run a specific agent CLI under limit-watch
  unsnooze status                  list tracked sessions + reset countdowns
  unsnooze resume-now [id|--all]   resume stopped session(s) immediately
  unsnooze cancel [id|--all]       stop tracking session(s)
  unsnooze message <id|--all> <t>  set a per-session wake message (--clear to reset)
  unsnooze sessions                list unsnooze-owned mux sessions, panes +
                                   attached clients (DETACHED = no client)
  unsnooze reap [--dry-run|--yes]  close terminal-record panes / empty sessions
                                   (default: dry-run; pass --yes to apply)
  unsnooze doctor [--fix]          check install health; find (and with --fix
                                   retire) leftovers of the old
                                   claude-session-guard install
  unsnooze preview [id]            dry-run: what WOULD happen right now, and
                                   why — nothing is typed or opened (exit 2
                                   when a wake is actionable, else 0)
  unsnooze dashboard [tab]         live TUI (status|usage|sessions|doctor|logs|fleet|prompts) — q to quit,
                                   mouse: click/wheel (m toggles)
  unsnooze hosts [add|rm|list]     register ssh hosts for the fleet view
                                   add <name> <dest> [--auth key|password]
                                     [--source prompt|env|keychain|command]
                                     [--env VAR] [--service s --account a]
                                     [--cmd '<command>']
  unsnooze hosts test <name>       pre-flight a host: resolves its credential
                                   and probes reachability (secret never shown)
  unsnooze fleet [--json]          all hosts' sessions (hosts add <name> first)
  unsnooze prompt add [text...]    queue a prompt to start a NEW session in a
                                   project when the limit resets ([--agent id]
                                   [--project path] [--at time|--now])
  unsnooze prompt list [--json]    list queued prompts
  unsnooze prompt remove <id>      cancel a queued prompt
  unsnooze prompt clear            cancel all pending queued prompts
  unsnooze usage [--json]          account burn rate & time-to-limit forecast
                                   (--install-statusline for exact Claude %,
                                    --uninstall-statusline to remove it)
  unsnooze prime [now [agent]]     window priming (experimental): start the 5-hour
                                   window early — set a time with primeAt.claude
  unsnooze design [setup]          Claude Design from the terminal: check whether
                                   the claude-design MCP server is registered and
                                   signed in, or register it with setup
  unsnooze logs [-f]               show (or follow) the unsnooze log
  unsnooze update                  update unsnooze itself to the latest version
  unsnooze daemon                  persistent watcher for GUI sessions (VS Code
                                   extension, desktop apps) — no live pane needed
                                   to detect; revival opens in your multiplexer,
                                   or headless where there is none
  unsnooze config [list|get|set]   view or change settings (toggles, global +
                                   per-agent resume messages, notifyChannel
                                   auto|native|osc|bell, updateCheck)
  unsnooze setup                   interactive setup wizard (agents + toggles)
  unsnooze install [--yes]         wire up shell wrappers + hooks (non-interactive)
                                   (--fishrc <path> overrides the fish config)
  unsnooze uninstall [--purge]     remove wrappers + hooks (and state with --purge)
                                   (--fishrc <path> overrides the fish config)
  unsnooze report [agent] [pane]   capture a pane to report an undetected banner
  unsnooze help                    show this help (also -h / --help)`);
      return 0;
    }
    default: {
      // Everything else (including no args, --resume, -c, plain prompts) is a
      // claude invocation — back-compat for the plain wrapper.
      const args = cmd === undefined ? [] : [cmd, ...rest];
      const mod = await safeImport('../src/launcher.js');
      if (!mod) return runAgentFallback('claude', args);
      return mod.runLauncher(args, 'claude');
    }
  }
}

main().then(async code => {
  if (USER_FACING.has(cmd)) await maybeUpdateNotices();
  else if (isLaunchPath) await maybeLaunchExitNotice(launchArgs);
  process.exitCode = typeof code === 'number' ? code : 0;
}).catch(err => { console.error(`unsnooze: ${err.stack || err}`); process.exitCode = 1; });

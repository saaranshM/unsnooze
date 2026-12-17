import Stars from '../../components/Stars.jsx';
import SiteNav from '../../components/SiteNav.jsx';
import SubFooter from '../../components/SubFooter.jsx';
import DocsNav, { DocsPager } from '../../components/DocsNav.jsx';
import { Shell, C } from '../../components/DocsKit.jsx';
import { JsonLd, breadcrumbs } from '../../lib/jsonld.js';
import DocsHashRedirect from './DocsHashRedirect.jsx';

export const metadata = {
  title: "Install unsnooze — setup, shell wrapper, and daily use",
  description:
    "Install unsnooze with npm and run the setup wizard: shell wrappers for claude and codex, the Claude StopFailure hook, the optional daemon, and what day-to-day use looks like once a session hits its usage limit.",
  alternates: { canonical: '/docs/' },
  openGraph: {
    title: "unsnooze docs — install and setup",
    description: "npm install, the setup wizard, and what changes day to day.",
    url: '/docs/',
  },
};

export default function DocsPage() {
  return (
    <div className="subpage">
      <Stars dim />
      <JsonLd data={breadcrumbs([['unsnooze', '/'], ['Docs', '/docs/']])} />
      <DocsHashRedirect />
      <SiteNav page="docs" />
      <main className="wrap subpage-main" id="main">
        <header className="sub-hero">
          <p className="eyebrow">documentation</p>
          <h1 className="sub-title">Install and setup</h1>
          <p className="section-lede">
            Everything below is drawn from the shipped CLI — command output, defaults, and
            behavior as implemented. For the threat model, read{' '}
            <a href="https://github.com/saaranshM/unsnooze/blob/main/SECURITY.md">SECURITY.md</a>.
          </p>
        </header>

        <div className="docs-layout">
          <DocsNav current="/docs/" />

          <div className="docs-content">

            <section className="doc-sec" id="install">
              <h2>Getting started</h2>
              <p>You need <strong>Node ≥ 20.12</strong>, on <strong>macOS, Linux or Windows</strong>.
                A multiplexer — <strong>tmux ≥ 3.2</strong>, <strong>Zellij</strong>,{' '}
                <strong>herdr</strong>, <strong>herdr-core</strong> or <strong>cmux</strong> — gives you pane-level watching;
                without one unsnooze runs headless and still catches and resumes stops.</p>
              <Shell title="install">{`$ npm install -g unsnooze
$ unsnooze setup`}</Shell>
              <p>The setup wizard asks which agents to guard and which toggles you want, then wires
                everything up:</p>
              <ul>
                <li><strong>Shell wrappers</strong> into <C>~/.zshrc</C> / <C>~/.bashrc</C>,{' '}
                  <C>~/.config/fish/config.fish</C> for fish, or PowerShell's <C>$PROFILE</C> — after
                  this, typing <C>claude</C> or <C>codex</C> runs the CLI inside a watched
                  multiplexer pane. You never call unsnooze directly to be protected.</li>
                <li><strong>The Claude <C>StopFailure</C> hook</strong> — the authoritative
                  limit-stop signal, carrying the session id.</li>
                <li><strong>Optionally the daemon</strong> (a launchd agent on macOS, a systemd user
                  unit on Linux; on Windows it is started on demand by your agents, with nothing
                  registered to run at sign-in) for GUI-surface watching and pre-wall usage
                  warnings.</li>
                <li><strong><C>~/.unsnooze/config.json</C></strong> with your choices —
                  see <a href="/docs/settings/#settings">Settings</a>.</li>
              </ul>
              <p>Fish wrappers are added when fish is your login shell or its config file
                already exists. An absolute <C>XDG_CONFIG_HOME</C> changes the location to{' '}
                <C>$XDG_CONFIG_HOME/fish/config.fish</C>. After upgrading, run{' '}
                <C>unsnooze setup</C> and open a new shell to load the wrappers.</p>
              <p>Every file it touches is backed up first (<C>*.unsnooze-orig</C> pristine,{' '}
                <C>*.unsnooze-bak</C> rolling), and <C>unsnooze uninstall</C> removes every change.
                Verify the install any time with <C>unsnooze doctor</C> — it reports{' '}
                <em>problems</em>, not a checklist, so a healthy install is a one-liner:</p>
              <Shell title="unsnooze doctor">{`$ unsnooze doctor
unsnooze doctor: all clear — install is healthy.
  · resumer/daemon: running (pid 4821)`}</Shell>
              <p>Anything wrong comes back as a <C>✗</C> finding with a suggested fix, and{' '}
                <C>doctor --fix</C> repairs what it safely can. One nuance on requirements: tmux
                version isn't checked — any tmux runs, but reviving dead sessions uses env flags
                that need tmux ≥ 3.2.</p>
            </section>

            <section className="doc-sec" id="terminals">
              <h2>Supported terminals</h2>
              <p>unsnooze drives five terminal multiplexers — and works without one. Pick one
                explicitly with <C>unsnooze config set multiplexer tmux|zellij|herdr|hc|cmux|headless</C>.
                On <C>auto</C> it uses the multiplexer you are currently inside; failing that,
                whichever of tmux, Zellij or herdr is installed (tmux breaks ties — herdr-core and
                cmux only when you are inside them or pin them); failing that, <C>headless</C>.
                herdr-core is the terminal server behind the Herdr app, driven through its{' '}
                <C>hc</C> command; the older <C>herdr</C> multiplexer is a separate backend.</p>
              <div className="doc-table-scroll">
                <table className="doc-table">
                  <thead><tr>
                    <th>&nbsp;</th><th>tmux ≥ 3.2</th><th>Zellij</th>
                    <th>herdr ≥ 0.8</th><th>herdr-core (<C>hc</C>)</th><th>cmux</th><th>headless</th>
                  </tr></thead>
                  <tbody>
                    <tr><td>Detect a limit stop</td><td>pane + hook + transcript</td><td>pane + hook + transcript</td><td>pane + hook + transcript</td><td>pane + hook + transcript</td><td>pane + hook + transcript</td><td>hook + transcript</td></tr>
                    <tr><td>Resume a live session in place</td><td>✅</td><td>✅</td><td>✅</td><td>✅</td><td>✅</td><td>—</td></tr>
                    <tr><td>Answer Claude's limit menu</td><td>✅</td><td>✅</td><td>✅</td><td>✅</td><td>✅</td><td>—</td></tr>
                    <tr><td>Revive a session whose pane died</td><td>✅</td><td>✅</td><td>✅ <sup>1</sup></td><td>✅ <sup>2</sup></td><td>✅ <sup>3</sup></td><td>✅ <sup>4</sup></td></tr>
                    <tr><td>Wrap a bare <C>claude</C> into a managed session</td><td>✅</td><td>✅</td><td>✅</td><td>—</td><td>—</td><td>n/a <sup>5</sup></td></tr>
                    <tr><td><C>unsnooze reap</C> idle sessions</td><td>✅</td><td>✅</td><td>✅</td><td>—</td><td>—</td><td>—</td></tr>
                    <tr><td><C>attach:</C> hint in <C>unsnooze status</C></td><td>✅</td><td>✅</td><td>✅</td><td>✅</td><td>—</td><td>—</td></tr>
                    <tr><td>OSC notifications to your terminal</td><td>✅</td><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td></tr>
                  </tbody>
                </table>
              </div>
              <ol className="doc-notes">
                <li>As a new tab in whichever workspace herdr already has open on that
                  directory — a workspace is the project, not the window — and into a fresh
                  session name (<C>unsnooze-2</C>), never by restarting the stopped one, since
                  herdr restores saved agent panes itself and a revival on top would resume the
                  same conversation twice.</li>
                <li>As a new terminal on the same herdr-core server, reachable with{' '}
                  <C>hc attach &lt;terminal&gt;</C> (the <C>attach:</C> hint names it). A
                  conversation still open in a tab — found by its Claude session id, even when the
                  stop was recorded with no pane — is resumed in that tab instead.</li>
                <li>Into a fresh workspace; cmux has no joinable named-session model.</li>
                <li>As a detached process. Its output goes to{' '}
                  <C>~/.unsnooze/headless/&lt;session&gt;.log</C>, since there is no scrollback to
                  read it out of later; the prompt rides in argv (<C>claude --resume &lt;id&gt; "…"</C>,{' '}
                  <C>codex exec resume &lt;id&gt; "…"</C>), and a revival that exits non-zero is
                  retried, with its last output as the <C>last error</C> in{' '}
                  <C>unsnooze status</C>.</li>
                <li>Nothing to wrap into — your own terminal is the session.</li>
              </ol>
              <p><strong>Install:</strong> <C>brew install tmux</C> or <C>brew install zellij</C> on
                macOS, <C>sudo apt install tmux</C> on Linux/WSL. herdr comes from{' '}
                <a href="https://herdr.dev">herdr.dev</a> — Homebrew still ships 0.7.3, which
                unsnooze refuses, so take the release binary.</p>

              <h3>herdr specifics</h3>
              <ul>
                <li><strong>A stopped herdr session is never restarted.</strong> herdr restores
                  saved agent panes when a session restarts (<C>resume_agents_on_restore</C> is on
                  by default), so a revival on top would resume the same conversation twice.
                  Reviving into a stopped session creates <C>unsnooze-2</C> and so on instead. If
                  you restart one yourself and herdr brings the agent back, unsnooze may still
                  open a fresh pane for it; that case is not yet detected.</li>
                <li><strong>A revival opens a tab, not a workspace or a split.</strong> A herdr
                  workspace is the project, so the tab lands in whichever workspace already has
                  that directory open. Neither steals focus.</li>
                <li><strong>Multi-line resume messages are carried, not typed.</strong> herdr
                  starts a pane command by typing it into a shell, where a newline would submit
                  half of it, so such arguments ride in the new tab's environment and reach the
                  agent byte for byte. (A NUL byte is still refused.)</li>
                <li><strong>A mismatched <C>HERDR_SOCKET_PATH</C> disables watching for that
                  pane.</strong> Pane ids are per-server, so acting from the wrong server could
                  type into an unrelated terminal. The agent still runs; unsnooze says why it is
                  not watching.</li>
              </ul>
            </section>

            <section className="doc-sec" id="everyday">
              <h2>Day to day</h2>
              <p>Run your agents like always. When one hits its limit, unsnooze records the stop in{' '}
                <C>~/.unsnooze/state.json</C> — agent, session id, working directory, pane, and the
                reset time parsed from the banner — and wakes it when the limit lifts.</p>
              <Shell title="unsnooze status (plain / piped)">{`$ unsnooze status
  [STOPPED  ] f3a1c2d4  claude 5h      /Users/you/work/payments
              mux tmux · pane %12 · session unsnooze · via hook · resets 19/7/2026, 3:00:00 am (2h 41m) (absolute, from hook) · attempts 0/5 · ctx ~152k tok
  [RESUMED  ] 92d6f63d  claude 5h      /Users/you/oss/unsnooze
              mux tmux · pane %7 · session unsnooze · via cli · resets 18/7/2026, 4:11:00 pm (due now) (absolute, from scrape) · attempts 1/5 · attach: tmux attach -t unsnooze`}</Shell>
              <p>Each session is two lines: a header (status, 8-char id, agent, limit window,
                working directory) and a detail line (pane, how the stop was detected, the reset
                time with countdown and its provenance, attempts out of 5, plus{' '}
                <C>ctx ~152k tok</C> on stopped sessions and an attach hint on live ones).
                Statuses are <C>stopped</C>, <C>resuming</C>, <C>resumed</C>, <C>cancelled</C>,
                and <C>failed</C>.</p>
              <p>On an interactive terminal, <C>status</C>, <C>usage</C>, and <C>sessions</C> open
                the live dashboard instead; pipes, <C>CI</C>, <C>NO_COLOR</C>, and <C>--json</C>{' '}
                stay plain. Set <C>autoDashboard off</C> to use the terminal view on a TTY too;
                <C>unsnooze dashboard</C> remains available. The common interventions:</p>
              <Shell title="interventions" examples={['f3a1']}>{`$ unsnooze message f3a1 "Run the tests first, then continue."
$ unsnooze resume-now f3a1     # don't wait for the reset time
$ unsnooze cancel --all        # stop tracking everything`}</Shell>
              <p>Not sure what it's about to do? <C>unsnooze preview</C> is a true dry-run: it
                prints exactly what would be typed, where, and why — or what's holding it back —
                and sends nothing. It shares its decision code with the real dispatcher, so it
                cannot drift from what dispatch actually does. It exits <strong>2</strong> when a
                wake is actionable right now, <strong>0</strong> otherwise — scriptable.</p>
            </section>

            <section className="doc-sec" id="rest">
              <h2>The rest of the docs</h2>
              <p>Setup is the whole of the required reading. Everything else is here when
                you need it:</p>
              <ul>
                <li><a href="/docs/agents/"><strong>Supported agents</strong></a> — how each
                  agent's limit is detected and resumed, OpenRouter and proxy launchers, and
                  Claude Design.</li>
                <li><a href="/docs/commands/"><strong>Command reference</strong></a> — every
                  command with real output, the <C>unsnooze usage</C> forecast that tells you
                  when the wall arrives, and the prompt queue that starts the next piece of
                  work as a fresh session.</li>
                <li><a href="/docs/settings/"><strong>Settings and guards</strong></a> — every
                  key in <C>~/.unsnooze/config.json</C>, the guards that decide when
                  <em> not</em> to wake a session, and how notifications reach you.</li>
                <li><a href="/docs/fleet/"><strong>SSH multi-host fleet</strong></a> — watch
                  limit-stopped sessions on every machine you code on, plus GUI surfaces and
                  platform support.</li>
                <li><a href="/docs/troubleshooting/"><strong>Troubleshooting and
                  security</strong></a> — when a wake did not happen, what{' '}
                  <C>unsnooze doctor</C> reports, and the threat model.</li>
              </ul>
              <p>Shipped releases and the reasoning behind each change live in the{' '}
                <a href="/changelog/">changelog</a>; anything missing or wrong is worth{' '}
                <a href="/feedback/">reporting</a>.</p>
            </section>

          </div>
        </div>

        <DocsPager current="/docs/" />
      </main>
      <SubFooter />
    </div>
  );
}

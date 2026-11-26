# pty

> **Beta** — the CLI and testing library are usable but the API may change before 1.0.

Persistent terminal sessions. Run a process, detach, reconnect later. From anywhere, locally and over SSH.

Uses [@xterm/headless](https://github.com/xtermjs/xterm.js/tree/master/headless) internally.

## Install

```sh
npm install -g @compoundingtech/pty
```

Or install with Nix — see [nix.md](nix.md).

Requires Node.js. Works on macOS and Linux.

## Usage

Run `pty` with no arguments to launch the interactive session manager:

```
╭─ pty ────────────────────────────────────────────────────────────╮
│                                                                  │
│  Filter: (type to filter)                                        │
│                                                                  │
│  ● webserver      ~/projects/myapp          node server.js       │
│  ● worker         ~/projects/myapp          npm run worker       │
│  ● devlog         ~/projects/myapp          tail -f log/dev.log  │
│  ○ migrations     (exited 2h ago)           npm run migrate      │
│  + Create new session...                                         │
│                                                                  │
╰──────────────────────────────────────────────────────────────────╯
 ↑↓ select  ⏎ attach  q quit
```

Arrow keys to navigate, type to filter, Enter to attach, `q` to quit. Creating a new session walks through a directory picker and name/command prompt.

When you detach from a session entered via the interactive list (`Ctrl+\`), you return to the list. The session keeps running in the background.

### Commands

```sh
pty                                       # interactive session manager
pty --preselect-new                       # open the TUI with "Create new session..." selected
pty --filter-tag layout=work              # TUI filtered by tag; new sessions inherit the tag
pty run -- node server.js                          # random id + auto display label
pty run --id myserver -- node server.js            # pin an explicit on-disk id
pty run --name "My API Server" -- node server.js   # set an explicit display label (any length)
pty run --id api --name "My API" -- node server.js # pin both id and display label
pty run --no-display-name -- bash                  # random id, no friendly label
pty run -d -- node server.js                       # start in the background
pty run -a -- node server.js                       # create or attach if already running
pty run -e -- npm test                             # ephemeral: reap on any shutdown, even `pty kill`
pty run --tag owner=forge -- node srv.js           # tag a session with metadata
pty run --tag keep=true -- npm test                # keep it after it exits, until you rm it
pty run --cwd /path -- node server.js              # run in a specific directory

pty rename my-label                       # inside a session: add/change its displayName
pty rename <ref> my-label                 # outside: set displayName on <ref>
pty rename --show <ref>                   # show current displayName
pty rename --clear [ref]                  # remove displayName

pty list                                  # show active sessions (tags shown by default)
pty list --tags                           # include internal bookkeeping tags (ptyfile*, etc.)
pty list --json                           # show as JSON
pty list --filter-tag role=web            # show only sessions with matching tag (repeatable)

pty attach myserver                       # reconnect to a session
pty exec -- codex                         # replace this session's process (inside a session)
pty peek myserver                         # print current screen and exit
pty peek --plain myserver                 # print as plain text (no ANSI)
pty peek --full myserver                  # print full scrollback
pty peek --wait "Listening" myserver      # wait until text appears on screen
pty peek --wait "Ready" -t 10 myserver    # wait with timeout (seconds)
pty peek -f myserver                      # follow output read-only

pty send myserver "hello"                 # send text (no implicit newline)
pty send myserver $'hello\n'              # send text with newline (shell syntax)
pty send myserver --seq "git status" --seq key:return  # ordered sequence
pty send myserver --seq key:ctrl+c        # send control keys
pty send myserver --paste "$(cat prompt.md)"           # wrap as bracketed paste

pty stats                                 # live metrics for all sessions
pty stats myserver                        # stats for a specific session
pty stats --json                          # stats as JSON (includes CPU, memory, PIDs)

pty kill myserver                         # terminate a running session
pty rm myserver                           # remove an exited session's metadata
pty tag myserver role=web env=prod        # set one or more tags on a session
pty tag myserver --rm role --rm env       # remove one or more tags
pty tag-multi --filter-tag role=web env=prod    # bulk write across matching sessions
pty tag-multi --all --json                # bulk read tags across every session
pty tag-multi --all --yes audit=today     # write to every session (--yes required)

pty up                                    # start all sessions from ./pty.toml
pty up ./backend                          # start sessions from ./backend/pty.toml
pty up claude dev                         # start specific sessions from ./pty.toml
pty down                                  # stop all sessions from ./pty.toml
pty down claude                           # stop specific sessions
```

### Nesting Prevention

If you run `pty run` inside an existing pty session, pty detects the nesting via the `PTY_SESSION` environment variable and runs the command directly instead of creating a session-inside-a-session.

Use `pty run -d` to explicitly create a background session from inside another session.

### Session lifecycle and cleanup

What happens to a session when its command finishes is **configurable**, via the `PTY_REAP_ON_EXIT` environment variable — a
network/global knob (the daemon inherits it, so setting it once configures a
whole fleet):

- **`reap` (shipped default).** The daemon removes its own registry entry —
  metadata, socket, pid — as it shuts down, so a finished session does
  not linger in `pty ls`.
- **`preserve` (`PTY_REAP_ON_EXIT=false`).** The finished session is kept: its
  final screen and registry entry stay listed and `pty peek`-able until you
  `pty rm` it — so a crash you want to inspect is still there.

Two per-session flags override the configured default either way:

| Flag | Effect |
|---|---|
| tag `keep=true` | Force **preserve** — metadata/`lastLines` last until you `pty rm` it. Wins over everything, including `--ephemeral`. |
| `pty run -e` (`--ephemeral`) | Force **reap**, on *any* shutdown incl. `pty kill`. `keep` still wins over it. |

`pty kill` also preserves — it is stop-and-keep, deliberately distinct from
`pty rm`.

```sh
pty run -d -- npm test                          # shipped default: reaped when it finishes
PTY_REAP_ON_EXIT=false pty run -d -- npm test   # preserved: peekable until you rm it
pty run -d --tag keep=true -- npm test          # force-keep, until you rm it
pty run -d -e -- npm test                       # ephemeral: reaps on any shutdown, leaves no trace
pty rm mybuild                                  # explicit removal beats keep
```

A `vanished` session (its daemon was SIGKILLed, so no cleanup code ran) stays
listed until you `pty rm` it. Dead sessions are also reclaimed lazily by the
24-hour dead-session TTL on any `pty list`.

### On-disk format

Session metadata and supporting files all live under `$PTY_ROOT` (default `~/.local/state/pty`). The full layout — file naming, JSON shape, atomic-write contract, stability tiers — is documented in [docs/disk-layout.md](docs/disk-layout.md). Third parties can read these files directly to skip the Node CLI's startup cost; `git`-style command forwarding (`pty <subcommand>` resolves to a `pty-<subcommand>` binary on `$PATH`) lets you ship native fast-path readers as `pty` subcommands.

### Namespaces

`pty` is single-registry by default — every `list`, `kill`, `tag`, and `attach` operates on the same directory tree. Two tools sharing a machine can compose two levels of isolation on top of that: **filter by tag** (soft: everyone still sees each other but scoped views are cheap) and **switch registry** (hard: the underlying state directory is different, sessions are invisible across).

**Soft isolation via tags** — any tool can stamp a namespace tag at spawn and filter on it:

```sh
pty run --tag app=payments -- ./bin/worker
pty list --filter-tag app=payments          # only payments sessions
pty list --filter-tag app=payments --filter-tag role=worker  # combine, ALL must match
```

The primitive is `--filter-tag k=v` (repeatable, matches ALL). Any tool layering on top — smalltalk uses `st.network=<root>` to distinguish agents in its network from an operator's ad-hoc pty use — reads and writes tags through the same primitive; no pty semantics for the outer tool's key.

**Hard isolation via `--root`** — pin the state registry per call, or per environment:

```sh
pty --root /var/lib/pty-eval list           # one-off scope for this invocation
PTY_ROOT=/var/lib/pty-eval pty list         # scope for a whole shell / process tree
```

Distinct roots share no sockets and no metadata.

`PTY_SESSION_DIR` (the pre-Phase-2 name for the same env var) still works and emits a one-time deprecation notice. Set `PTY_ROOT_LEGACY_SILENT=1` to suppress the notice while migrating.

**`PTY_ROOT` is the isolation mechanism — use it, not `PTY_SESSION_DIR`.** When both are set, `PTY_ROOT` (canonical) wins and the deprecated `PTY_SESSION_DIR` is ignored — with a one-time warning so the masking is visible. So a scratch/test harness running inside an environment that already exports `PTY_ROOT` (e.g. a parent tool's session tree) must set `PTY_ROOT` to isolate; setting only `PTY_SESSION_DIR` would be silently overridden by the ambient `PTY_ROOT` and its sessions would land in the ambient registry.

### Project Files

A project can include a `pty.toml` to declare its sessions:

```toml
[sessions.claude]
command = "claude --dangerously-skip-permissions"
tags = { role = "agent" }

[sessions.dev]
command = "deno task dev"
tags = { role = "build" }

[sessions.serve]
command = "bin/serve"
tags = { role = "server" }
```

Run `pty up` in the project directory (or `pty up /path/to/project`) to start all sessions. Run `pty down` to stop them. You can also start specific sessions: `pty up dev serve`.

Each session also supports these optional fields:

```toml
[sessions.serve]
command = "bin/serve"
id = "srv"                       # pin the on-disk id (sock + json filename)
display_name = "My Web Server"   # override the default `<prefix>-<sessionKey>` label
cwd = "packages/web"             # working directory (default: the manifest's dir)
```

`id` is validated like a `pty run --id` value (charset, sock-path length, uniqueness); omitted → pty generates a short random id at spawn time. `display_name` is permissive (≤ 500 chars, any printable text); omitted → defaults to `<prefix>-<sessionKey>` (or just `<sessionKey>` if no prefix). The two fields decouple the human label from the kernel-constrained filename — long prefixes that would have blown past `sockaddr_un.sun_path` (~104 bytes) now work because the actual sock filename is just the short id.

`cwd` sets the session's working directory. An absolute path is used as-is; a relative path resolves against the manifest's directory. Omitted → the session runs in the manifest's directory (the default). This decouples where a session runs from where its `pty.toml` lives — so a manifest kept in a subdirectory (e.g. `.convoy/pty.toml`, to keep a repo root pristine) can still run its sessions in the repo root with `cwd = ".."`.

Sessions can also declare per-session environment variables:

```toml
[sessions.api]
command = "bin/api"

[sessions.api.env]
PORT = "8080"
LOG_LEVEL = "debug"
```

The values are exported into the session's shell before the command runs — `pty up` wraps every toml-managed session in `/bin/sh -c` so the `export K='V'; …` prefix is honored. They take effect on the next `pty up` after the session has stopped — `pty up` leaves an already-running session alone, so `pty down <name>` followed by `pty up` is the way to pick up a changed command or env block.

`pty up` / `pty down` are the declarative form of `pty run -d` / `pty kill`: `up` starts every declared session that isn't already running (and syncs toml tags onto running ones); `down` stops them. There is no supervision — a session that exits is not restarted until you run `pty up` again.

## Client API

@compoundingtech/pty exposes a programmatic TypeScript API for building apps on top of pty sessions. Import from `@compoundingtech/pty/client`.

```typescript
import {
  spawnDaemon, listSessions, getSession,
  SessionConnection, sendData, peekScreen, queryStats,
  extractFilterTags, matchesAllTags,
} from "@compoundingtech/pty/client";
import { PtyServer } from "@compoundingtech/pty/server";         // native addon (node-pty)
import { resolveKey } from "@compoundingtech/pty/keys";           // browser-safe
import { PacketReader, MessageType } from "@compoundingtech/pty/protocol"; // browser-safe
```

### Managing sessions

```typescript
// Create a session
await spawnDaemon({
  name: "myserver",
  command: "node",
  args: ["server.js"],
  displayCommand: "node server.js",
  cwd: "/path/to/project",
  rows: 24,
  cols: 80,
});

// List and query
const sessions = await listSessions();
const stats = await queryStats("myserver");
```

### Connecting to a session

`SessionConnection` provides a bidirectional, event-driven connection without taking over stdin/stdout — ideal for GUI apps, multiplexers, or web interfaces:

```typescript
const conn = new SessionConnection({ name: "myserver", rows: 24, cols: 80 });
const initialScreen = await conn.connect();

conn.on("data", (data) => myTerminalView.write(data));
conn.on("exit", (code) => console.log(`Exited: ${code}`));

conn.write("hello\r");
conn.press("ctrl+c");
conn.resize(30, 100);
conn.disconnect();
```

For simpler operations:

```typescript
await sendData({ name: "myserver", data: ["hello\r"] });
const screen = await peekScreen({ name: "myserver", plain: true });
```

See **[docs/client.md](docs/client.md)** for the full API reference.

## Testing Library

@compoundingtech/pty includes a terminal testing library — like Playwright, but for the terminal. Spawn any process in a real PTY, send keystrokes, take screenshots, assert on visible output.

```typescript
import { Session } from "@compoundingtech/pty/testing";

const session = Session.spawn("node", ["--experimental-strip-types", "my-app.ts"]);
await session.waitForText("Ready");

session.press("down");
session.press("return");
await session.waitForText("Selected!");

const ss = session.screenshot();
expect(ss.text).toContain("Selected!");
expect(ss.lines[0]).toMatch(/My App/);

session.press("ctrl+c");
await session.waitForAbsent("My App");
await session.close();
```

Works with any process: CLI tools, interactive TUIs, shells, vim, even `top`. The test runs in a real PTY with a real xterm terminal emulator, so you test exactly what users see.

See **[docs/testing.md](docs/testing.md)** for the full API reference, key names, patterns, and tips.

## TUI Framework (alpha)

@compoundingtech/pty also includes an experimental declarative TUI framework for building terminal interfaces with reactive signals, layout, and efficient cell-buffer diffing. Import from `@compoundingtech/pty/tui`.

> **Alpha** — the TUI framework API is unstable and will change. Use it for experiments, not production.

The `demos/` directory has four working apps built with the framework:

- **file-browser** — two-pane directory tree + file preview with soft-wrap and markdown highlighting
- **reminders** — full CRUD backed by `.md` files, three views (list, board, calendar), overlays
- **agent-teams** — live dashboard of a simulated AI agent hierarchy with real-time updates
- **playground** — interactive catalog of every TUI widget — atoms, layout, inputs, lists, data, overlays, and composition patterns, each with a live example and source snippet. A reference for anyone building on the TUI framework.

Run them with `node --experimental-strip-types demos/{name}/main.ts` (or `./demos/run <name>`). Each demo includes unit tests and PTY integration tests that exercise the testing library.

## Skill Reference

For AI coding agents and automation, see **[SKILL.md](SKILL.md)** — a concise guide to running and managing background processes with pty, including session lifecycle, common patterns, and rules for well-behaved agents.

## Tab Completion

```sh
brew install bash-completion  # required for bash on macOS; zsh works out of the box
npm run install-completions
```

## Prior Art

pty focuses on session persistence only — no splits, no panes, no window management. On mobile we don't need or want splits, and on desktop we have kitty/ghostty/native terminal splits. Keep things simple.

- [abduco](https://github.com/martanne/abduco) — minimal session management for terminal programs, handling detach and reattach cleanly. A major inspiration for pty.
- [dtach](https://github.com/crigler/dtach) — emulates the detach feature of screen with minimal overhead.
- [GNU Screen](https://www.gnu.org/software/screen/) — the original terminal multiplexer that pioneered session persistence.
- [tmux](https://github.com/tmux/tmux) — modern terminal multiplexer with session, window, and pane management.

## License

MIT

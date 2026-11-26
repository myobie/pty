# pty on-disk layout

> **Pre-1.0.** Format may change in any release; pin to a pty version if you depend on these files. Breaking changes appear under `### Storage format` in the CHANGELOG.

For non-Node tools that want to read pty's state without paying Node startup. The CLI is the canonical writer; the files below are the canonical readable surface.

## Directory

`$PTY_ROOT` (default `~/.local/state/pty`, mode `0700`, single-user). Every CLI command honors the env var. The pre-Phase-2 name `$PTY_SESSION_DIR` still works with a one-time deprecation notice; set `PTY_ROOT_LEGACY_SILENT=1` to suppress it.

| file | purpose | tier |
|---|---|---|
| `<name>.json` | session metadata | 1 |
| `<name>.sock` | daemon IPC socket (Unix) | 2 |
| `<name>.pid` | daemon pid (decimal) | 2 |
| `<name>.lock` | creation-race lock | 2 |
| `theme` | last-selected TUI theme | 2 |
| `<name>.json.tmp.<pid>.<rand>` | atomic-write tmp — readers MUST ignore | n/a |
| `<name>.events.jsonl` | legacy event log written by older pty versions; no longer written, deleted when the session is cleaned up | n/a |

**Tier 1**: we'll try not to break these; changes called out in CHANGELOG.
**Tier 2**: pty-internal; may move freely.

## Atomic write contract

pty writes to `<target>.tmp.<pid>.<rand>` then `rename()`s into place. POSIX same-filesystem rename is atomic — readers see the old version or the new one, never partial. When scanning the directory, filter `*.tmp.*`.

## `<name>.json` (tier 1)

Pretty-printed JSON. Source of truth: `SessionMetadata` in `src/sessions.ts`.

```ts
{
  command: string;            // resolved binary path
  args: string[];
  displayCommand: string;     // command as the user typed it
  cwd: string;
  createdAt: string;          // ISO 8601
  exitCode?: number;          // present after clean exit
  exitedAt?: string;
  lastLines?: string[];       // snapshotted at exit
  tags?: { [k: string]: string };
  displayName?: string;
}
```

- Status (`running` / `exited` / `vanished`) is *derived* from socket + pid, not stored.
- Reserved tag keys (`ptyfile*`, anything starting with `:`) are pty/tool-internal; hidden from `pty list` unless `--tags`.
- User-facing tag that drives pty behavior but is visible by default:
  - `keep=true` — exempts the session from the daemon's exit-time self-cleanup. Its metadata and `lastLines` survive its death until an explicit `pty rm` (or the 24h dead-session auto-clean). Any value other than `false`/`0`/`no`/`off` counts as set, so a mis-spelled value errs toward retaining.
- Lifetime: by default (`PTY_REAP_ON_EXIT` unset) a session's files are removed by its own daemon during shutdown once the child process terminates. Files therefore outlive the process only for `keep`, `PTY_REAP_ON_EXIT=false`, external `pty kill`, and `vanished` sessions (SIGKILLed daemon — no cleanup code ran). Readers that poll these files after a session finishes must set `keep=true` or accept the race.
- Concurrent writers: last-write-wins; readers never see torn files. Cross-process writers can lose updates to the read-modify-write window.

## Reading from outside pty

```sh
jq -r '.tags["role"] // empty' "$PTY_ROOT/myserver.json"
```

For live updates, watch the directory via `inotify` / `kqueue` (or poll). Metadata writes are atomic renames, so watch for the `<name>.json` rename rather than in-place modification.

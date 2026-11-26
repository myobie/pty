import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as net from "node:net";

export const DEFAULT_SESSION_DIR = path.join(os.homedir(), ".local", "state", "pty");

let hasWarnedLegacyRootEnv = false;
let hasWarnedRootMasksLegacy = false;

const DEAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

const VALID_NAME_RE = /^[a-zA-Z0-9._-]+$/;

// Maximum bytes available to `sockaddr_un.sun_path`. Darwin/BSD = 104,
// Linux = 108. Pick the smallest so the same name works everywhere.
const SUN_PATH_MAX = 104;

export function validateName(name: string): void {
  if (!name || name.length === 0) {
    throw new Error("Session name cannot be empty.");
  }
  if (name.length > 255) {
    throw new Error("Session name too long (max 255 characters).");
  }
  if (!VALID_NAME_RE.test(name)) {
    throw new Error(
      `Invalid session name "${name}". Names may only contain letters, numbers, dots, hyphens, and underscores.`
    );
  }

  // Reject names whose resulting Unix-socket path would exceed the kernel
  // limit. Without this check the daemon's listen() fails with EINVAL inside
  // an error handler that used to silently log and hang. See BUG-1.
  const socketPath = path.join(getSessionDir(), `${name}.sock`);
  const byteLen = Buffer.byteLength(socketPath, "utf-8");
  if (byteLen > SUN_PATH_MAX) {
    const overflow = byteLen - SUN_PATH_MAX;
    throw new Error(
      `Session name "${name}" produces a socket path of ${byteLen} bytes, ` +
      `which exceeds the ${SUN_PATH_MAX}-byte kernel limit by ${overflow}. ` +
      `Shorten the name or set PTY_SESSION_DIR to a shorter path.`
    );
  }
}

/** Permissive validator for display labels. Allowed: anything printable
 *  including spaces and punctuation, ≤ 500 chars. Rejected: empty, NUL,
 *  slashes (would confuse path-shaped UIs), backslashes, newlines, other
 *  control characters. Length cap is a sanity limit, not a kernel limit —
 *  display labels live in metadata.json, not in the socket path. */
export function validateDisplayName(name: string): void {
  if (!name || name.length === 0) {
    throw new Error("Display name cannot be empty.");
  }
  if (name.length > 500) {
    throw new Error("Display name too long (max 500 characters).");
  }
  if (/[\0\/\\\n\r\t\x00-\x1f\x7f]/.test(name)) {
    throw new Error(
      `Invalid display name. Slashes, backslashes, newlines, and control characters are not allowed.`
    );
  }
}

export function getSessionDir(): string {
  const root = process.env.PTY_ROOT;
  const legacy = process.env.PTY_SESSION_DIR;
  if (root && root.length > 0) {
    // PTY_ROOT (canonical) wins. If a caller ALSO set the deprecated
    // PTY_SESSION_DIR — e.g. a test/scratch harness trying to isolate — it's
    // silently masked, so their sessions land under PTY_ROOT instead of the dir
    // they asked for. Warn once (unless silenced) so the masking is visible
    // rather than an invisible leak into the wrong registry.
    if (legacy && legacy.length > 0 && !hasWarnedRootMasksLegacy && !process.env.PTY_ROOT_LEGACY_SILENT) {
      hasWarnedRootMasksLegacy = true;
      process.stderr.write(
        `pty: both PTY_ROOT and PTY_SESSION_DIR are set — using PTY_ROOT (${root}); ` +
        `PTY_SESSION_DIR (${legacy}) is ignored (deprecated). For isolation, set PTY_ROOT.\n`
      );
    }
    return root;
  }
  if (legacy && legacy.length > 0) {
    if (!hasWarnedLegacyRootEnv && !process.env.PTY_ROOT_LEGACY_SILENT) {
      hasWarnedLegacyRootEnv = true;
      process.stderr.write(
        "pty: PTY_SESSION_DIR is deprecated; use PTY_ROOT (same shape, canonical name).\n"
      );
    }
    return legacy;
  }
  return DEFAULT_SESSION_DIR;
}

export function ensureSessionDir(): void {
  fs.mkdirSync(getSessionDir(), { recursive: true, mode: 0o700 });
}

export function getSocketPath(name: string): string {
  return path.join(getSessionDir(), `${name}.sock`);
}

export function getPidPath(name: string): string {
  return path.join(getSessionDir(), `${name}.pid`);
}

export function getMetadataPath(name: string): string {
  return path.join(getSessionDir(), `${name}.json`);
}

// PUBLIC FORMAT — this is the on-disk shape of `<name>.json`. Any change
// to fields here (add / rename / remove / type change) MUST be reflected in
// `docs/disk-layout.md` and called out under `### Storage format` in the
// next CHANGELOG entry. A smoke test (`tests/disk-layout-docs.test.ts`)
// asserts every field name on this interface appears in the docs.
export interface SessionMetadata {
  command: string;
  args: string[];
  displayCommand: string; // original command as the user typed it
  cwd: string;
  createdAt: string;
  exitCode?: number;
  exitedAt?: string;
  lastLines?: string[];
  tags?: Record<string, string>;
  /** Optional human-friendly alias for the session. Mutable via `pty rename`.
   *  The immutable stable id is always `SessionInfo.name`. Most code should
   *  keep using `name`; `displayName` is purely for presentation and as an
   *  additional lookup key alongside `name`. */
  displayName?: string;
}

export interface SessionInfo {
  name: string;
  socketPath: string;
  pid: number | null;
  /**
   * `running`  — daemon process is alive and its socket is reachable.
   * `exited`   — daemon wrote an exit record (`exitCode` / `exitedAt`) before
   *              shutting down; we know how it ended.
   * `vanished` — the daemon process is gone but no exit record was written.
   *              Most commonly caused by SIGKILL / OOM / power-loss, where the
   *              daemon had no chance to finalise metadata. Removed with
   *              `pty rm` (or auto-cleaned after 24h), and the exit details
   *              are forever unknown.
   */
  status: "running" | "exited" | "vanished";
  metadata: SessionMetadata | null;
}

/** Semantic helper: session has metadata but no live daemon (either `exited`
 *  or `vanished`). Use this wherever the branch is "there's a record and we
 *  might want to re-use cwd/tags/displayName"; reserve `=== "exited"` for
 *  branches that specifically care about clean-exit details. */
export function isGone(status: SessionInfo["status"]): boolean {
  return status === "exited" || status === "vanished";
}

/** Atomic file publish: write to a unique per-writer tmp file in the
 *  same directory, then rename over the target. Readers see either
 *  the old file or the new one, never a half-written intermediate.
 *  Concurrent writers do NOT coordinate — the last rename wins — but
 *  they can't corrupt each other's tmp files because each writer uses
 *  its own unique path. Same-filesystem rename on POSIX is atomic. */
export function atomicWriteFileSync(target: string, content: string): void {
  const tmp = `${target}.tmp.${process.pid}.${randomHex(8)}`;
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, target);
  } catch (e) {
    // If writeFileSync or renameSync fails, try to clean up the tmp.
    // Silent — the original target is still intact either way.
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

function randomHex(bytes: number): string {
  // Small inline hex generator — keeping sessions.ts free of a `node:crypto`
  // import for this tiny helper. Not cryptographic; just needs low
  // collision probability across concurrent writers in the same dir.
  let out = "";
  for (let i = 0; i < bytes; i++) out += Math.floor(Math.random() * 256).toString(16).padStart(2, "0");
  return out;
}

export function writeMetadata(name: string, metadata: SessionMetadata): void {
  ensureSessionDir();
  atomicWriteFileSync(getMetadataPath(name), JSON.stringify(metadata, null, 2));
}

/** Set or clear the displayName on an existing session. Atomic read-modify-write.
 *  Pass `null` to remove the alias. Throws if `name` doesn't exist. No-op
 *  renames don't rewrite the metadata file. */
export function setDisplayName(name: string, displayName: string | null): void {
  const metadata = readMetadata(name);
  if (!metadata) {
    throw new Error(`Session "${name}" not found.`);
  }
  const previous = metadata.displayName ?? null;
  const next = displayName === null || displayName === "" ? null : displayName;
  if (previous === next) return; // no-op write

  if (next === null) {
    delete metadata.displayName;
  } else {
    metadata.displayName = next;
  }
  writeMetadata(name, metadata);
}

/** Update tags on an existing session. Performs an atomic read-modify-write.
 *  No-op updates (e.g. setting a key to the same value, removing a key that
 *  isn't there) don't rewrite the metadata file. */
export function updateTags(
  name: string,
  updates: Record<string, string>,
  removals: string[] = [],
): void {
  const metadata = readMetadata(name);
  if (!metadata) {
    throw new Error(`Session "${name}" not found.`);
  }
  const previous = { ...(metadata.tags ?? {}) };
  const tags = { ...previous };
  for (const [k, v] of Object.entries(updates)) {
    tags[k] = v;
  }
  for (const k of removals) {
    delete tags[k];
  }
  if (tagsEqual(previous, tags)) return; // no-op write

  if (Object.keys(tags).length > 0) {
    metadata.tags = tags;
  } else {
    delete metadata.tags;
  }
  writeMetadata(name, metadata);
}

function tagsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return false;
  }
  return true;
}

export function readMetadata(name: string): SessionMetadata | null {
  try {
    const content = fs.readFileSync(getMetadataPath(name), "utf-8");
    return JSON.parse(content);
  } catch {
    return null;
  }
}

export async function listSessions(): Promise<SessionInfo[]> {
  ensureSessionDir();

  let entries: string[];
  try {
    entries = fs.readdirSync(getSessionDir());
  } catch {
    return [];
  }

  const sessions: SessionInfo[] = [];
  const seen = new Set<string>();

  // Find running sessions (have .sock files)
  const sockFiles = entries.filter((e) => e.endsWith(".sock"));
  for (const sockFile of sockFiles) {
    const name = sockFile.replace(/\.sock$/, "");
    const socketPath = getSocketPath(name);
    const pid = readPid(name);
    const alive =
      pid !== null &&
      isProcessAlive(pid) &&
      (await isSocketReachable(socketPath));

    if (alive) {
      seen.add(name);
      const metadata = readMetadata(name);
      // The daemon writes exit metadata before its cleanup delay, so a
      // reachable socket can briefly coexist with exitedAt being set.
      const status = metadata?.exitedAt ? "exited" : "running";
      sessions.push({ name, socketPath, pid, status, metadata });
    } else if (pid !== null && isProcessAlive(pid)) {
      // Pid is still alive but the socket isn't reachable right now (busy
      // daemon, transient EAGAIN, race with a service restart). Keep the
      // socket on disk and report the session as running — deleting the
      // socket would render the still-alive daemon permanently invisible.
      seen.add(name);
      const metadata = readMetadata(name);
      const status = metadata?.exitedAt ? "exited" : "running";
      sessions.push({ name, socketPath, pid, status, metadata });
    } else {
      // Process really died — clean up socket/pid but keep metadata. Not
      // marked `seen`, so the .json loop below reports it as exited/vanished
      // in this same call.
      cleanupSocket(name);
    }
  }

  // Find dead sessions (have .json but no running process)
  const jsonFiles = entries.filter((e) => e.endsWith(".json"));
  for (const jsonFile of jsonFiles) {
    const name = jsonFile.replace(/\.json$/, "");
    if (seen.has(name)) continue; // already handled above

    const metadata = readMetadata(name);
    if (!metadata) {
      cleanupAll(name);
      continue;
    }

    // Auto-clean dead sessions older than 24h. For cleanly-exited sessions
    // this keys off exitedAt; for vanished sessions (no exit record written)
    // fall back to createdAt so they don't accumulate indefinitely. A session
    // with a missing daemon and a metadata file older than 24h is not coming
    // back regardless of why it died — *unless* the recorded pid is still
    // alive, in which case the daemon outlived its socket and we must keep
    // metadata around so the session stays addressable.
    const ageAnchor = metadata.exitedAt ?? metadata.createdAt;
    if (ageAnchor) {
      const anchoredAt = new Date(ageAnchor).getTime();
      if (Date.now() - anchoredAt > DEAD_SESSION_TTL_MS) {
        const pid = readPid(name);
        if (pid === null || !isProcessAlive(pid)) {
          cleanupAll(name);
          continue;
        }
      }
    }

    // Vanished = dead daemon with no exit record. SIGKILL / OOM / crash.
    const vanished =
      metadata.exitedAt == null && metadata.exitCode == null;

    sessions.push({
      name,
      socketPath: getSocketPath(name),
      pid: null,
      status: vanished ? "vanished" : "exited",
      metadata,
    });
  }

  return sessions;
}

/** Tag key that exempts a session from exit-time self-reaping. Set it when
 *  you want a session's metadata and `lastLines` to survive its own death so
 *  you can inspect them afterwards. */
export const KEEP_TAG = "keep";

/** Values that read as "no" for the `keep` tag; everything else reads as
 *  "yes". The CLI's tag grammar is strictly `key=value`, so the form an
 *  operator types is `--tag keep=true` / `pty tag <ref> keep=true`.
 *  Presence-with-any-other-value counts as yes (a typo retains a session
 *  rather than destroying one), and `keep=false` explicitly reads as no. */
const KEEP_FALSEY = new Set(["false", "0", "no", "off"]);

/** Returns `true` when `tags` asks for this session to be retained after
 *  death. Callers should read tags from the CURRENT on-disk metadata rather
 *  than from a spawn-time config snapshot — `pty tag <ref> keep=true` on a
 *  *running* session must be honoured at exit. */
export function isKeepRequested(tags?: Record<string, string>): boolean {
  const raw = tags?.[KEEP_TAG];
  if (raw === undefined) return false;
  return !KEEP_FALSEY.has(raw.trim().toLowerCase());
}

/** Should the daemon remove its own registry entry as it shuts down?
 *
 *  Precedence, highest first:
 *    1. `keep` — force PRESERVE. Always wins, even over `--ephemeral`.
 *    2. `--ephemeral` — force REAP, regardless of the config default.
 *    3. `defaultReap` — the config default (`PTY_REAP_ON_EXIT`, see
 *       `reapOnExitDefault`). `true` reaps a finished session at exit;
 *       `false` preserves it until `pty rm` (or the 24h auto-clean).
 *
 *  A session whose daemon was SIGKILL'd (`status=vanished`) never runs this
 *  code; remove it with `pty rm`. */
export function shouldReapAtExit(
  tags: Record<string, string> | undefined,
  ephemeral: boolean,
  defaultReap: boolean = reapOnExitDefault(),
): boolean {
  if (isKeepRequested(tags)) return false;
  if (ephemeral) return true;
  return defaultReap;
}

/** Resolve the config default for exit-time reaping from the environment.
 *
 *  `PTY_REAP_ON_EXIT` is the network/global config knob: the daemon reads its
 *  own env (which the launching network sets), so setting it fleet-wide
 *  configures the default for every session — mirroring the env-var config
 *  style pty already uses for `PTY_SHUTDOWN_DEADLINE_MS`. `false`/`0`/`no`/`off`
 *  → PRESERVE; unset or anything else → REAP (the shipped default). Per-session
 *  `keep` / `--ephemeral` override this default either way. */
export function reapOnExitDefault(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.PTY_REAP_ON_EXIT;
  if (raw === undefined) return true;
  return !KEEP_FALSEY.has(raw.trim().toLowerCase());
}

/** Look up a session by either its stable `name` (immutable id) or its
 *  mutable `displayName` alias. Name match takes precedence over displayName
 *  match so the stable id always wins in case both happen to resolve. */
export async function getSession(ref: string): Promise<SessionInfo | null> {
  const sessions = await listSessions();
  const byName = sessions.find((s) => s.name === ref);
  if (byName) return byName;
  const byDisplay = sessions.find((s) => s.metadata?.displayName === ref);
  return byDisplay ?? null;
}

/** Return every reference (name or displayName) currently claimed by a live
 *  or exited session. Used for uniqueness checks at creation/rename time. */
export async function allRefs(): Promise<Set<string>> {
  const sessions = await listSessions();
  const refs = new Set<string>();
  for (const s of sessions) {
    refs.add(s.name);
    if (s.metadata?.displayName) refs.add(s.metadata.displayName);
  }
  return refs;
}

function readPid(name: string): number | null {
  try {
    const content = fs.readFileSync(getPidPath(name), "utf-8").trim();
    const pid = parseInt(content, 10);
    return isNaN(pid) ? null : pid;
  } catch {
    return null;
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Poll until `pid` is gone (or `timeoutMs` elapses). Returns true if the
 *  process exited within the budget, false if it was still alive at timeout.
 *  Used by `pty kill` to wait for the daemon's shutdown (which re-flushes exit
 *  metadata) to finish before returning, so a following `pty rm` can't race it. */
export async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isProcessAlive(pid);
}

function isSocketReachable(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 500);
    socket.on("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

/** Remove socket and pid files (but keep metadata). */
export function cleanupSocket(name: string): void {
  try {
    fs.unlinkSync(getSocketPath(name));
  } catch {}
  try {
    fs.unlinkSync(getPidPath(name));
  } catch {}
}

/** Remove everything including metadata. */
export function cleanupAll(name: string): void {
  cleanupSocket(name);
  try {
    fs.unlinkSync(getMetadataPath(name));
  } catch {}
  // Legacy: versions before the events system was removed wrote a
  // `<name>.events.jsonl` next to the metadata. Unlink it if present so
  // upgraded registries don't accumulate orphans.
  try {
    fs.unlinkSync(path.join(getSessionDir(), `${name}.events.jsonl`));
  } catch {}
  releaseLock(name);
}

function getLockPath(name: string): string {
  return path.join(getSessionDir(), `${name}.lock`);
}

/**
 * Acquire an exclusive lock for a session name. Prevents concurrent
 * `pty run` calls from racing to create the same session.
 * Returns true if acquired, false if another process holds it.
 *
 * BUG-2 fix: the whole acquisition is built on `open(O_CREAT|O_EXCL)` via
 * `openSync(..., "wx")`. Two racing processes can't both win because
 * `O_EXCL` is a kernel-level atomic create. When the lock looks stale, we
 * unlink it and retry the exclusive open: whichever process wins the
 * post-unlink open owns the lock; the other gets EEXIST and gives up.
 */
export function acquireLock(name: string): boolean {
  ensureSessionDir();
  const lockPath = getLockPath(name);

  const tryCreate = (): boolean => {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeSync(fd, process.pid.toString());
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (e: any) {
      if (e.code === "EEXIST") return false;
      throw e;
    }
  };

  if (tryCreate()) return true;

  // Lock file exists — inspect the holder.
  let holderAlive = false;
  try {
    const pid = parseInt(fs.readFileSync(lockPath, "utf-8").trim(), 10);
    if (!isNaN(pid)) {
      process.kill(pid, 0); // throws if process is dead
      holderAlive = true;
    }
  } catch {
    // Garbage content, unreadable, or holder dead → treat as stale.
  }

  if (holderAlive) return false;

  // Stale lock. Unlink and retry the exclusive create exactly once. If
  // another process is racing us to steal, only one wins the wx open; the
  // loser returns false instead of stomping on the winner's lock.
  try {
    fs.unlinkSync(lockPath);
  } catch (e: any) {
    // Someone else unlinked it first — that's fine, fall through to create.
    if (e.code !== "ENOENT") return false;
  }
  return tryCreate();
}

export function releaseLock(name: string): void {
  try {
    fs.unlinkSync(getLockPath(name));
  } catch {}
}

// Keep backward compat for server.ts close()
export { cleanupSocket as cleanup };

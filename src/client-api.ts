// Public API for programmatic session management.
// Import from "@compoundingtech/pty/client".

// Session management
export {
  listSessions, getSession, isGone,
  validateName, updateTags, setDisplayName,
  getSessionDir, getSocketPath,
  cleanupSocket, cleanupAll,
  // Exposed so downstream tools can answer "is this session exempt from
  // exit-time reaping?" without re-deriving which tag values count as set.
  KEEP_TAG, isKeepRequested, shouldReapAtExit,
  type SessionInfo, type SessionMetadata,
} from "./sessions.ts";

// Session creation
export { spawnDaemon, resolveCommand, waitForSocket, setServerModulePath, type SpawnDaemonOptions } from "./spawn.ts";

// Session interaction (programmatic — no process.exit, no stdin/stdout)
export {
  SessionConnection, sendData, peekScreen,
  type SessionConnectionOptions, type SendDataOptions, type PeekScreenOptions,
} from "./connection.ts";

// Session interaction (CLI-oriented — uses process.stdin/stdout, may call process.exit)
export {
  attach, peek, send, queryStats,
  TERMINAL_SANITIZE,
  type AttachOptions, type PeekOptions, type SendOptions,
  type StatsResult, type ProcessResources,
} from "./client.ts";

// Project files
export { readPtyFile, type PtyFile, type PtySessionDef } from "./ptyfile.ts";

// Tag filter helpers (used by --filter-tag; shared with downstream tools)
export { extractFilterTags, matchesAllTags, isReservedTagKey } from "./tags.ts";

// Duration parse/format — used by `pty list --older-than/--newer-than`,
// available here so downstream tools can accept the same grammar.
export { parseDuration, formatDuration } from "./duration.ts";

// Keys
export { resolveKey, parseSeqValue } from "./keys.ts";

// Protocol (advanced)
export {
  PacketReader, MessageType,
  type Packet,
} from "./protocol.ts";

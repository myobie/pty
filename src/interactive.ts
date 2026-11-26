// Interactive session picker (`pty`, `pty i`): a fullscreen list of sessions
// with a fuzzy filter. Enter attaches (or re-runs an exited session, or
// creates a new shell session); Ctrl+\ inside the session returns here.
//
// Plain ANSI rendering — a full redraw of every line on each change.
import * as os from "node:os";
import { randomBytes } from "node:crypto";
import { attach } from "./client.ts";
import {
  listSessions, acquireLock, releaseLock, cleanupAll, type SessionInfo,
} from "./sessions.ts";
import { spawnDaemon } from "./spawn.ts";
import { matchesAllTags, isReservedTagKey } from "./tags.ts";
import { parseKey, type KeyEvent } from "./input.ts";
import { truncate, visibleLength } from "./ansi.ts";

// ============================================================
// Pure helpers (exported for tests)
// ============================================================

export interface ListItem {
  type: "session" | "create";
  session?: SessionInfo;
}

/** fzf-style subsequence match. Higher score = better (consecutive runs,
 *  word-boundary hits, prefix hits, and short targets all score higher). */
export function fuzzyMatch(query: string, target: string): { match: boolean; score: number } {
  if (query.length === 0) return { match: true, score: 1 };
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  const positions: number[] = [];
  let ti = 0;
  for (const ch of q) {
    while (ti < t.length && t[ti] !== ch) ti++;
    if (ti >= t.length) return { match: false, score: 0 };
    positions.push(ti++);
  }
  const isBoundary = (p: number) => p === 0 || "-_/ .".includes(t[p - 1]);
  let score = 0;
  let run = 0;
  for (let i = 0; i < positions.length; i++) {
    if (i > 0 && positions[i] === positions[i - 1] + 1) score += ++run * 2;
    else run = 0;
    if (isBoundary(positions[i])) score += 3;
  }
  if (positions[0] === 0) score += 5;
  score += Math.max(0, 10 - (t.length - q.length));
  return { match: true, score };
}

/** Running sessions first, then by name. */
export function sortSessions(sessions: SessionInfo[]): SessionInfo[] {
  return [...sessions].sort((a, b) => {
    const ar = a.status === "running" ? 0 : 1;
    const br = b.status === "running" ? 0 : 1;
    return ar !== br ? ar - br : a.name.localeCompare(b.name);
  });
}

/** Build the visible list: sessions matching `filter` (fuzzy over name,
 *  displayName, cwd, command; best match first), plus the "Create new
 *  session..." item when the filter is empty or a prefix of "new". */
export function buildListItems(filter: string, sessions: SessionInfo[]): ListItem[] {
  let matched: SessionInfo[];
  if (!filter) {
    matched = sessions;
  } else {
    const scored: { s: SessionInfo; score: number }[] = [];
    for (const s of sessions) {
      const named = [s.name, s.metadata?.displayName ?? ""]
        .map((t) => (t ? fuzzyMatch(filter, t) : { match: false, score: 0 }));
      const other = [s.metadata?.cwd ?? "", s.metadata?.displayCommand ?? ""]
        .map((t) => fuzzyMatch(filter, t));
      if (![...named, ...other].some((r) => r.match)) continue;
      const best = Math.max(
        ...named.map((r) => (r.match ? r.score + 10000 : 0)),
        ...other.map((r) => (r.match ? r.score : 0)),
      );
      scored.push({ s, score: best + (s.status === "running" ? 100000 : 0) });
    }
    scored.sort((a, b) => b.score - a.score);
    matched = scored.map((x) => x.s);
  }
  const items: ListItem[] = matched.map((s) => ({ type: "session", session: s }));
  if (!filter || "new".startsWith(filter.toLowerCase())) items.push({ type: "create" });
  return items;
}

export interface TextField {
  text: string;
  cursor: number;
}

const isWordChar = (ch: string) => /[\p{L}\p{N}_]/u.test(ch);
function prevWord(text: string, pos: number): number {
  let i = pos;
  while (i > 0 && !isWordChar(text[i - 1])) i--;
  while (i > 0 && isWordChar(text[i - 1])) i--;
  return i;
}
function nextWord(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && !isWordChar(text[i])) i++;
  while (i < text.length && isWordChar(text[i])) i++;
  return i;
}

/** Readline-style single-line editing. Returns the new field, or null when
 *  `key` isn't an editing key. */
export function editField(f: TextField, key: KeyEvent): TextField | null {
  const { text, cursor } = f;
  switch (true) {
    case key.name === "backspace":
      return cursor === 0 ? f : { text: text.slice(0, cursor - 1) + text.slice(cursor), cursor: cursor - 1 };
    case key.name === "delete":
      return { text: text.slice(0, cursor) + text.slice(cursor + 1), cursor };
    case key.name === "left":
      return { text, cursor: key.alt ? prevWord(text, cursor) : Math.max(0, cursor - 1) };
    case key.name === "right":
      return { text, cursor: key.alt ? nextWord(text, cursor) : Math.min(text.length, cursor + 1) };
    case key.alt && key.char === "b":
      return { text, cursor: prevWord(text, cursor) };
    case key.alt && key.char === "f":
      return { text, cursor: nextWord(text, cursor) };
    case key.name === "home" || (key.ctrl && key.name === "a"):
      return { text, cursor: 0 };
    case key.name === "end" || (key.ctrl && key.name === "e"):
      return { text, cursor: text.length };
    case key.ctrl && key.name === "u":
      return { text: text.slice(cursor), cursor: 0 };
    case key.ctrl && key.name === "w": {
      const start = prevWord(text, cursor);
      return { text: text.slice(0, start) + text.slice(cursor), cursor: start };
    }
    case key.ctrl && key.name === "k":
      return { text: text.slice(0, cursor), cursor };
    case !!key.char && !key.ctrl && !key.alt:
      return { text: text.slice(0, cursor) + key.char + text.slice(cursor), cursor: cursor + key.char!.length };
  }
  return null;
}

function shortPath(p: string): string {
  const home = os.homedir();
  if (p === home) return "~";
  return p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
}

function timeAgo(date: Date): string {
  const s = Math.floor((Date.now() - date.getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** Short random id, same alphabet as `pty run`'s default ids. */
function randomSessionName(): string {
  const alphabet = "23456789abcdefghjkmnpqrstuvwxyz";
  let out = "";
  for (const b of randomBytes(8)) out += alphabet[b % alphabet.length];
  return out;
}

// ============================================================
// State
// ============================================================

const state = {
  sessions: [] as SessionInfo[],
  filter: { text: "", cursor: 0 } as TextField,
  selected: 0,
  scroll: 0,
  /** From `--filter-tag`: restricts the list and is applied to new sessions. */
  filterTags: {} as Record<string, string>,
};

let active = false;
let pollHandle: NodeJS.Timeout | null = null;

function visibleSessions(): SessionInfo[] {
  const all = sortSessions(state.sessions);
  if (Object.keys(state.filterTags).length === 0) return all;
  return all.filter((s) => matchesAllTags(s.metadata?.tags, state.filterTags));
}

function items(): ListItem[] {
  return buildListItems(state.filter.text, visibleSessions());
}

function clampSelection(): void {
  state.selected = Math.max(0, Math.min(state.selected, items().length - 1));
}

async function refresh(): Promise<void> {
  state.sessions = await listSessions();
  clampSelection();
  render();
}

// ============================================================
// Rendering
// ============================================================

const ESC = "\x1b[";
const RESET = `${ESC}0m`;
const BOLD = `${ESC}1m`;
const DIM = `${ESC}2m`;
const INVERSE = `${ESC}7m`;
const CYAN = `${ESC}36m`;

function tagsInline(tags: Record<string, string> | undefined): string {
  const entries = Object.entries(tags ?? {}).filter(([k]) => !isReservedTagKey(k));
  return entries.length > 0 ? " " + entries.map(([k, v]) => `#${k}=${v}`).join(" ") : "";
}

/** One list row, already styled, at most `width` cells wide. */
function renderItem(item: ListItem, selected: boolean, width: number): string {
  const sel = selected ? "▸ " : "  ";
  if (item.type === "create") {
    const line = truncate(sel + "+ Create new session...", width);
    return selected ? `${BOLD}${CYAN}${line}${RESET}` : `${DIM}${line}${RESET}`;
  }
  const s = item.session!;
  const meta = s.metadata;
  const icon = s.status === "running" ? "●" : "○";
  const label = meta?.displayName ? `${meta.displayName} (${s.name})` : s.name;
  const cwd = meta?.cwd ? shortPath(meta.cwd) : "";
  const exited = meta?.exitedAt ? `(exited ${timeAgo(new Date(meta.exitedAt))})` : "";
  const where = s.status === "running" ? cwd : [cwd, exited].filter(Boolean).join("  ");
  const head = `${sel}${icon} ${label}${tagsInline(meta?.tags)}`;
  const detail = `  ${where}  ${meta?.displayCommand ?? ""}`;
  if (selected) return `${BOLD}${CYAN}${truncate(head + detail, width)}${RESET}`;
  const headT = truncate(head, width);
  const room = width - visibleLength(headT);
  const nameStyle = s.status === "running" ? BOLD : `${BOLD}${DIM}`;
  return `${nameStyle}${headT}${RESET}${room > 0 ? `${DIM}${truncate(detail, room)}${RESET}` : ""}`;
}

function renderFilterLine(width: number): string {
  const { text, cursor } = state.filter;
  const tagStr = Object.entries(state.filterTags).map(([k, v]) => `#${k}=${v}`).join(" ");
  const before = text.slice(0, cursor);
  const at = text[cursor] ?? " ";
  const after = text.slice(cursor + 1);
  const hint = text ? "" : " (type to filter)";
  const plain = `  Filter: ${text || " "}${tagStr ? "  " + tagStr : ""}${hint}`;
  if (visibleLength(plain) > width) return truncate(plain, width);
  const label = text || tagStr ? "  Filter: " : `${DIM}  Filter: ${RESET}`;
  return `${label}${before}${INVERSE}${at}${RESET}${after}` +
    (tagStr ? `  ${tagStr}` : "") + (hint ? `${DIM}${hint}${RESET}` : "");
}

function render(): void {
  if (!active) return;
  const rows = process.stdout.rows ?? 24;
  const cols = process.stdout.columns ?? 80;
  const inner = Math.max(1, cols - 4); // "│ " + content + " │"
  const list = items();

  // Rows: top border, filter, blank, list..., bottom border, footer.
  const viewport = Math.max(1, rows - 5);
  if (state.selected < state.scroll) state.scroll = state.selected;
  if (state.selected >= state.scroll + viewport) state.scroll = state.selected - viewport + 1;
  state.scroll = Math.max(0, Math.min(state.scroll, Math.max(0, list.length - viewport)));

  const body: string[] = [renderFilterLine(inner), ""];
  for (let i = state.scroll; i < Math.min(list.length, state.scroll + viewport); i++) {
    body.push(renderItem(list[i], i === state.selected, inner));
  }
  while (body.length < rows - 3) body.push("");

  const title = "─ pty ";
  const top = `╭${title}${"─".repeat(Math.max(0, cols - 2 - visibleLength(title)))}╮`;
  const bottom = `╰${"─".repeat(Math.max(0, cols - 2))}╯`;
  const lines = [
    top,
    ...body.slice(0, rows - 3).map((l) => `│ ${l}${" ".repeat(Math.max(0, inner - visibleLength(l)))} │`),
    bottom,
    `${DIM}${truncate(" ↑↓ select  ⏎ attach  esc clear/quit  q quit", cols)}${RESET}`,
  ];
  process.stdout.write(`${ESC}?25l${ESC}H` + lines.map((l) => l + `${ESC}K`).join("\r\n"));
}

// ============================================================
// Terminal lifecycle
// ============================================================

function onData(data: Buffer): void {
  for (const key of parseKey(data)) {
    if (!active) return; // a previous key handed the terminal to attach
    handleKey(key);
  }
}

function onResize(): void {
  render();
}

function onSignal(): void {
  quit(0);
}

function enterScreen(): void {
  active = true;
  process.stdout.write(`${ESC}?1049h${ESC}?25l${ESC}2J`);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.on("data", onData);
  process.stdin.resume();
  process.stdout.on("resize", onResize);
  startPolling();
  render();
}

function leaveScreen(): void {
  if (!active) return;
  active = false;
  stopPolling();
  process.stdin.removeListener("data", onData);
  process.stdout.removeListener("resize", onResize);
  process.stdout.write(`${RESET}${ESC}?25h${ESC}?1049l`);
  if (process.stdin.isTTY && process.stdin.isRaw) process.stdin.setRawMode(false);
  process.stdin.pause();
}

function quit(code: number): never {
  leaveScreen();
  process.exit(code);
}

/** Poll (not fs.watch, which is unreliable inside a node-pty child) so
 *  sessions that come and go show up. Paused while attached. */
function startPolling(): void {
  if (pollHandle) return;
  pollHandle = setInterval(() => { refresh().catch(() => {}); }, 1000);
  pollHandle.unref();
}

function stopPolling(): void {
  if (pollHandle) clearInterval(pollHandle);
  pollHandle = null;
}

// ============================================================
// Actions
// ============================================================

function handleKey(key: KeyEvent): void {
  const list = items();
  if (key.ctrl && key.name === "c") quit(130);
  if (key.name === "up") { state.selected = Math.max(0, state.selected - 1); render(); return; }
  if (key.name === "down") { state.selected = Math.min(list.length - 1, state.selected + 1); render(); return; }
  if (key.name === "return") {
    const item = list[state.selected];
    if (!item) return;
    if (item.type === "create") void doCreate();
    else if (item.session!.status === "running") doAttach(item.session!.name);
    else void doRerun(item.session!);
    return;
  }
  if (key.name === "escape") {
    if (!state.filter.text) quit(0);
    state.filter = { text: "", cursor: 0 };
    state.selected = 0;
    render();
    return;
  }
  if (key.char === "q" && !key.ctrl && !key.alt && !state.filter.text) quit(0);

  const next = editField(state.filter, key);
  if (next) {
    if (next.text !== state.filter.text) state.selected = 0;
    state.filter = next;
    render();
  }
}

function doAttach(name: string): void {
  leaveScreen();
  const back = async () => {
    await new Promise((r) => setTimeout(r, 200)); // let the daemon flush exit metadata
    state.sessions = await listSessions();
    enterScreen();
    clampSelection();
    render();
  };
  attach({ name, onDetach: back, onExit: back });
}

/** Re-run an exited/vanished session from its stored metadata. */
async function doRerun(session: SessionInfo): Promise<void> {
  const meta = session.metadata;
  cleanupAll(session.name);
  if (!meta) { await refresh(); return; }
  try {
    await spawnDaemon({
      name: session.name, command: meta.command, args: meta.args,
      displayCommand: meta.displayCommand, cwd: meta.cwd, tags: meta.tags,
      ...(meta.displayName ? { displayName: meta.displayName } : {}),
    });
  } catch {
    await refresh();
    return;
  }
  doAttach(session.name);
}

/** One-keystroke create: the user's shell in $HOME, random id, no
 *  displayName (like `pty run --no-display-name`), inheriting --filter-tag. */
async function doCreate(): Promise<void> {
  const name = randomSessionName();
  const shell = process.env.SHELL ?? "bash";
  if (!acquireLock(name)) { await refresh(); return; }
  try {
    await spawnDaemon({
      name, command: shell, args: [], displayCommand: shell,
      cwd: process.env.HOME ?? os.homedir(),
      ...(Object.keys(state.filterTags).length > 0 ? { tags: state.filterTags } : {}),
    });
  } catch (e: any) {
    leaveScreen();
    console.error(e.message);
    process.exit(1);
  } finally {
    releaseLock(name);
  }
  doAttach(name);
}

// ============================================================
// Entry point
// ============================================================

export interface RunInteractiveOptions {
  /** Pre-select the "+ Create new session..." item on startup. */
  preselectNew?: boolean;
  /** Only list sessions with all of these tags; new sessions get them too. */
  filterTags?: Record<string, string>;
}

export async function runInteractive(options: RunInteractiveOptions = {}): Promise<void> {
  state.filterTags = options.filterTags ?? {};
  state.sessions = await listSessions();
  if (options.preselectNew) {
    state.selected = Math.max(0, items().findIndex((i) => i.type === "create"));
  }
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("exit", leaveScreen);
  enterScreen();
}

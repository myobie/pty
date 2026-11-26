// End-to-end coverage of the real `pty attach` client: attach from a PTY,
// type into the session, detach with Ctrl+\, confirm the session keeps
// running, and reattach to the replayed screen. Also covers the
// double-Ctrl+\ passthrough and the exit message when the session ends
// while attached.
//
// The client runs inside a testing-library `Session.spawn` PTY so stdin is a
// real TTY (raw mode, resize events) exactly as it is for a user.

import { describe, it, expect, afterEach, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { Session } from "../src/testing/index.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nodeBin = process.execPath;
const cliPath = path.join(__dirname, "..", "dist", "cli.js");

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pty-attach-"));
afterAll(() => {
  fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

const DETACH = "\x1c"; // Ctrl+\

let clients: Session[] = [];
let daemonPids: number[] = [];

afterEach(async () => {
  for (const c of clients) { try { await c.close(); } catch {} }
  clients = [];
  for (const pid of daemonPids) { try { process.kill(pid, "SIGKILL"); } catch {} }
  daemonPids = [];
});

let counter = 0;
function uniqueName(): string {
  return `ad${++counter}-${Math.random().toString(36).slice(2, 6)}`;
}

function makeSessionDir(): string {
  return fs.mkdtempSync(path.join(testRoot, "d-"));
}

function runCli(dir: string, ...args: string[]) {
  return spawnSync(nodeBin, [cliPath, ...args], {
    env: { ...process.env, PTY_SESSION_DIR: dir },
    encoding: "utf-8",
    timeout: 15000,
  });
}

/** Start a detached session and remember its daemon pid for cleanup. */
function startBackground(dir: string, name: string, ...cmd: string[]): void {
  const r = runCli(dir, "run", "-d", "--id", name, "--", ...cmd);
  expect(r.status, r.stderr).toBe(0);
  const pid = parseInt(fs.readFileSync(path.join(dir, `${name}.pid`), "utf-8").trim(), 10);
  if (pid > 0) daemonPids.push(pid);
}

function status(dir: string, name: string): string | undefined {
  const r = runCli(dir, "list", "--json");
  const sessions = JSON.parse(r.stdout) as { name: string; status: string }[];
  return sessions.find((s) => s.name === name)?.status;
}

/** Run `pty attach <name>` inside a real PTY. */
function attachClient(dir: string, name: string): Session {
  const client = Session.spawn(nodeBin, [cliPath, "attach", name], {
    rows: 24,
    cols: 80,
    env: { PTY_SESSION_DIR: dir },
  });
  clients.push(client);
  return client;
}

describe("pty attach / detach (real CLI client)", () => {
  it("attach, type, detach with Ctrl+\\, and the session keeps running", async () => {
    const dir = makeSessionDir();
    const name = uniqueName();
    startBackground(dir, name, "cat");

    const client = attachClient(dir, name);
    // Give the client a moment to attach before typing.
    await new Promise((r) => setTimeout(r, 500));
    client.type("hello-from-attach\r");
    await client.waitForText("hello-from-attach", 10000);

    client.sendKeys(DETACH);
    await client.waitForText("[detached]", 10000);

    expect(status(dir, name)).toBe("running");
    // What we typed reached the session (cat echoes it back on its screen).
    const peek = runCli(dir, "peek", "--plain", name);
    expect(peek.status).toBe(0);
    expect(peek.stdout).toContain("hello-from-attach");
  }, 30000);

  it("reattach replays the screen left behind by the previous client", async () => {
    const dir = makeSessionDir();
    const name = uniqueName();
    startBackground(dir, name, "cat");

    const first = attachClient(dir, name);
    await new Promise((r) => setTimeout(r, 500));
    first.type("before-detach\r");
    await first.waitForText("before-detach", 10000);
    first.sendKeys(DETACH);
    await first.waitForText("[detached]", 10000);

    // Input sent while nobody is attached shows up on reattach too.
    const send = runCli(dir, "send", name, "--seq", "while-detached", "--seq", "key:return");
    expect(send.status, send.stderr).toBe(0);

    const second = attachClient(dir, name);
    const ss = await second.waitForText("while-detached", 10000);
    expect(ss.text).toContain("before-detach");
  }, 30000);

  it("double Ctrl+\\ passes the key through instead of detaching", async () => {
    const dir = makeSessionDir();
    const name = uniqueName();
    // `od -c` renders the raw bytes it reads, so a passed-through 0x1c shows
    // up as its octal escape once the line is flushed.
    startBackground(dir, name, "sh", "-c", "stty raw -echo; od -c");

    const client = attachClient(dir, name);
    await new Promise((r) => setTimeout(r, 500));
    client.sendKeys(DETACH + DETACH);
    // Pad past od's 16-byte line buffer so the line is printed.
    client.type("abcdefghijklmnopqrstuvwxyz");
    await client.waitForText("034", 10000);
    expect(client.screenshot().text).not.toContain("[detached]");
    expect(status(dir, name)).toBe("running");
  }, 30000);

  it("prints the exit code when the session exits while attached", async () => {
    const dir = makeSessionDir();
    const name = uniqueName();
    startBackground(dir, name, "sh", "-c", "read line; exit 7");

    const client = attachClient(dir, name);
    await new Promise((r) => setTimeout(r, 500));
    client.type("go\r");
    await client.waitForText(`[${name} exited with code 7]`, 10000);
  }, 30000);
});

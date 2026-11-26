// Focused coverage of the testing library's Session API using only
// dependency-free commands (cat, sh), so it runs anywhere: send keys,
// screenshots, wait-for-text (including its timeout error), wait-for-absent,
// custom predicates, and the server-mode attach / reconnect / resize /
// multi-client paths.

import { describe, it, expect, afterEach, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Session } from "../src/testing/index.ts";

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pty-tsess-"));
const previousDir = process.env.PTY_SESSION_DIR;
process.env.PTY_SESSION_DIR = testRoot;
afterAll(() => {
  if (previousDir === undefined) delete process.env.PTY_SESSION_DIR;
  else process.env.PTY_SESSION_DIR = previousDir;
  fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

let sessions: Session[] = [];
afterEach(async () => {
  for (const s of sessions.reverse()) { try { await s.close(); } catch {} }
  sessions = [];
});
function track<T extends Session>(s: T): T {
  sessions.push(s);
  return s;
}

describe("Session.spawn — input and screen", () => {
  it("type() + press('return') reach the process; screenshot() shows the output", async () => {
    const s = track(Session.spawn("cat"));
    s.type("hello world");
    s.press("return");
    const ss = await s.waitForText("hello world");
    expect(ss.lines.some((l) => l.includes("hello world"))).toBe(true);
    expect(ss.text).toContain("hello world");
    expect(typeof ss.ansi).toBe("string");
  });

  it("sendKeys() sends raw bytes (escape sequences, control chars)", async () => {
    // A raw-mode reader that prints each chunk it receives as hex, so we can
    // see exactly which bytes arrived.
    const s = track(Session.spawn(process.execPath, [
      "-e",
      "process.stdin.setRawMode(true); console.log('READY'); " +
        "process.stdin.on('data', (d) => { console.log('HEX:' + d.toString('hex')); if (d.includes(4)) process.exit(0); });",
    ]));
    await s.waitForText("READY");
    s.sendKeys("\x1b[A\x01x");
    await s.waitForText("HEX:1b5b410178");
  });

  it("press() resolves named keys with modifiers (ctrl+c interrupts)", async () => {
    const s = track(Session.spawn("sh", ["-c", "trap 'echo GOT_INT; exit 0' INT; echo READY; while :; do sleep 0.1; done"]));
    await s.waitForText("READY");
    s.press("ctrl+c");
    await s.waitForText("GOT_INT");
  });

  it("waitForText() times out with a descriptive error that includes the screen", async () => {
    const s = track(Session.spawn("sh", ["-c", "echo visible-line; exec cat"]));
    await s.waitForText("visible-line");
    await expect(s.waitForText("never-appears", 300)).rejects.toThrow(
      /Timed out after 300ms waiting for "never-appears"[\s\S]*visible-line/,
    );
  });

  it("waitForAbsent() resolves once text leaves the screen", async () => {
    const s = track(Session.spawn("sh", ["-c", "echo GOING_AWAY; sleep 0.5; printf '\\033[2J\\033[H'; echo GONE; exec cat"]));
    await s.waitForText("GOING_AWAY");
    const ss = await s.waitForAbsent("GOING_AWAY");
    expect(ss.text).not.toContain("GOING_AWAY");
  });

  it("waitForAbsent() times out when the text stays", async () => {
    const s = track(Session.spawn("sh", ["-c", "echo STAYS; exec cat"]));
    await s.waitForText("STAYS");
    await expect(s.waitForAbsent("STAYS", 300)).rejects.toThrow(/to disappear/);
  });

  it("waitFor() polls a custom predicate and names it in the timeout error", async () => {
    const s = track(Session.spawn("sh", ["-c", "for i in 1 2 3; do echo line$i; done; exec cat"]));
    const ss = await s.waitFor((x) => x.lines.filter((l) => l.startsWith("line")).length === 3);
    expect(ss.text).toContain("line3");
    await expect(s.waitFor(() => false, 200, "the impossible")).rejects.toThrow(/the impossible/);
  });

  it("honors rows/cols", async () => {
    const s = track(Session.spawn("sh", ["-c", "stty size; exec cat"], { rows: 17, cols: 63 }));
    await s.waitForText("17 63");
    expect(s.rows).toBe(17);
    expect(s.cols).toBe(63);
  });
});

describe("Session.server — persistent session", () => {
  it("attach() receives the screen, input round-trips", async () => {
    const s = track(await Session.server("cat"));
    await s.attach();
    s.type("server-mode\r");
    await s.waitForText("server-mode");
    expect(s.hasExited).toBe(false);
    expect(typeof s.name).toBe("string");
  });

  it("reconnect() detaches and reattaches with the screen replayed", async () => {
    const s = track(await Session.server("cat"));
    await s.attach();
    s.type("survives-reconnect\r");
    await s.waitForText("survives-reconnect");
    await s.reconnect();
    // The local terminal was reset; the text can only come from the replay.
    const ss = await s.waitForText("survives-reconnect");
    expect(ss.text).toContain("survives-reconnect");
  });

  it("resize() changes the PTY size seen by the process", async () => {
    const s = track(await Session.server("sh", ["-c", "while read l; do stty size; done"], { rows: 24, cols: 80 }));
    await s.attach();
    s.resize(30, 100);
    await new Promise((r) => setTimeout(r, 200));
    s.type("x\r");
    await s.waitForText("30 100");
    expect(s.rows).toBe(30);
    expect(s.cols).toBe(100);
  });

  it("connectToExisting() gives a second client the same session", async () => {
    const a = track(await Session.server("cat"));
    await a.attach();
    a.type("from-a\r");
    await a.waitForText("from-a");

    const b = track(await Session.connectToExisting(a));
    await b.attach();
    await b.waitForText("from-a");
    b.type("from-b\r");
    await a.waitForText("from-b");
  });

  it("hasExited flips when the process ends", async () => {
    const s = track(await Session.server("sh", ["-c", "read l; exit 3"]));
    await s.attach();
    s.type("go\r");
    const start = Date.now();
    while (!s.hasExited && Date.now() - start < 5000) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(s.hasExited).toBe(true);
  });
});

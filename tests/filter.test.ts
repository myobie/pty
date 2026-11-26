import { describe, it, expect } from "vitest";
import { buildListItems, editField, fuzzyMatch } from "../src/interactive.ts";
import type { KeyEvent } from "../src/input.ts";
import type { SessionInfo } from "../src/sessions.ts";

function makeSession(name: string, status: "running" | "exited" = "running", opts?: { command?: string; cwd?: string; tags?: Record<string, string> }): SessionInfo {
  return {
    name,
    socketPath: `/tmp/${name}.sock`,
    pid: status === "running" ? 12345 : null,
    status,
    metadata: {
      command: opts?.command ?? "cat",
      args: [],
      displayCommand: opts?.command ?? "cat",
      cwd: opts?.cwd ?? "/tmp",
      createdAt: new Date().toISOString(),
      ...(opts?.tags ? { tags: opts.tags } : {}),
    },
  };
}

function itemNames(items: ReturnType<typeof buildListItems>): string[] {
  return items.map((i) => (i.type === "create" ? "[create]" : i.session!.name));
}

describe("buildListItems", () => {
  it("no filter: all sessions plus the create item", () => {
    const items = buildListItems("", [makeSession("web"), makeSession("worker")]);
    expect(itemNames(items)).toEqual(["web", "worker", "[create]"]);
  });

  it("filters sessions by name", () => {
    const items = buildListItems("web", [makeSession("web-server"), makeSession("worker"), makeSession("db")]);
    expect(itemNames(items)).toContain("web-server");
    expect(itemNames(items)).not.toContain("worker");
  });

  it("matches on cwd and command too", () => {
    const sessions = [
      makeSession("a", "running", { cwd: "/home/me/projects/frontend" }),
      makeSession("b", "running", { command: "postgres -D data" }),
    ];
    expect(itemNames(buildListItems("frontend", sessions))).toEqual(["a"]);
    expect(itemNames(buildListItems("postgres", sessions))).toEqual(["b"]);
  });

  it("hides the create item when the filter does not match 'new'", () => {
    expect(itemNames(buildListItems("web", [makeSession("web")]))).not.toContain("[create]");
  });

  it("shows the create item when the filter is a prefix of 'new'", () => {
    for (const prefix of ["n", "ne", "new"]) {
      expect(itemNames(buildListItems(prefix, [makeSession("newsletter")]))).toContain("[create]");
    }
  });

  it("hides the create item when the filter goes past 'new'", () => {
    expect(itemNames(buildListItems("news", [makeSession("newsletter")]))).not.toContain("[create]");
  });

  it("empty sessions: only the create item", () => {
    expect(itemNames(buildListItems("", []))).toEqual(["[create]"]);
  });

  it("filter matches nothing: empty list", () => {
    expect(buildListItems("zzzzz", [makeSession("web")])).toEqual([]);
  });

  it("running sessions rank above exited in filter results", () => {
    const items = buildListItems("api", [makeSession("api-server", "exited"), makeSession("api-worker", "running")]);
    expect(itemNames(items)).toEqual(["api-worker", "api-server"]);
  });
});

describe("fuzzyMatch", () => {
  it("matches a subsequence, rejects out-of-order", () => {
    expect(fuzzyMatch("wsv", "web-server").match).toBe(true);
    expect(fuzzyMatch("vsw", "web-server").match).toBe(false);
  });

  it("scores a prefix / consecutive match above a scattered one", () => {
    expect(fuzzyMatch("web", "web-server").score).toBeGreaterThan(fuzzyMatch("web", "a-wide-bridge").score);
  });
});

describe("editField", () => {
  const k = (name: string, extra: Partial<KeyEvent> = {}): KeyEvent => ({ name, ctrl: false, alt: false, shift: false, ...extra });
  const ch = (c: string) => k(c, { char: c });

  it("inserts printable characters at the cursor", () => {
    expect(editField({ text: "ac", cursor: 1 }, ch("b"))).toEqual({ text: "abc", cursor: 2 });
  });

  it("backspace / ctrl+u / ctrl+w / ctrl+k", () => {
    expect(editField({ text: "abc", cursor: 3 }, k("backspace"))).toEqual({ text: "ab", cursor: 2 });
    expect(editField({ text: "foo bar", cursor: 7 }, k("u", { ctrl: true }))).toEqual({ text: "", cursor: 0 });
    expect(editField({ text: "foo bar", cursor: 7 }, k("w", { ctrl: true }))).toEqual({ text: "foo ", cursor: 4 });
    expect(editField({ text: "foo bar", cursor: 3 }, k("k", { ctrl: true }))).toEqual({ text: "foo", cursor: 3 });
  });

  it("cursor motion: arrows, home/end, alt+b/f word motion", () => {
    expect(editField({ text: "abc", cursor: 1 }, k("left"))).toEqual({ text: "abc", cursor: 0 });
    expect(editField({ text: "abc", cursor: 1 }, k("e", { ctrl: true }))).toEqual({ text: "abc", cursor: 3 });
    expect(editField({ text: "foo bar", cursor: 7 }, k("b", { char: "b", alt: true }))).toEqual({ text: "foo bar", cursor: 4 });
    expect(editField({ text: "foo bar", cursor: 0 }, k("f", { char: "f", alt: true }))).toEqual({ text: "foo bar", cursor: 3 });
  });

  it("returns null for non-editing keys", () => {
    expect(editField({ text: "", cursor: 0 }, k("up"))).toBeNull();
    expect(editField({ text: "", cursor: 0 }, k("g", { ctrl: true }))).toBeNull();
  });
});

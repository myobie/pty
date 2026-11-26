import { describe, it, expect } from "vitest";
import { buildFilteredGroups } from "../src/tui/interactive.ts";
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

function itemNames(groups: ReturnType<typeof buildFilteredGroups>): string[][] {
  return groups.map(g => g.items.map(i => {
    if (i.type === "create") return "[create]";
    return i.session!.name;
  }));
}

function groupTitles(groups: ReturnType<typeof buildFilteredGroups>): string[] {
  return groups.map(g => g.title);
}

describe("buildFilteredGroups", () => {
  describe("no filter", () => {
    it("shows all local sessions with create item", () => {
      const sessions = [makeSession("web"), makeSession("worker")];
      const groups = buildFilteredGroups("", sessions);

      expect(groupTitles(groups)).toEqual(["Local"]);
      expect(itemNames(groups)).toEqual([["web", "worker", "[create]"]]);
    });
  });

  describe("session filter", () => {
    it("filters local sessions by name", () => {
      const sessions = [makeSession("web-server"), makeSession("worker"), makeSession("db")];
      const groups = buildFilteredGroups("web", sessions);

      const local = groups.find(g => g.title === "Local")!;
      expect(local.items.some(i => i.session?.name === "web-server")).toBe(true);
      expect(local.items.some(i => i.session?.name === "worker")).toBe(false);
    });

    it("hides create items when filter does not match 'new'", () => {
      const sessions = [makeSession("web")];
      const groups = buildFilteredGroups("web", sessions);

      const local = groups.find(g => g.title === "Local")!;
      expect(local.items.some(i => i.type === "create")).toBe(false);
    });

    it("shows create items when filter is prefix of 'new'", () => {
      const sessions = [makeSession("newsletter")];

      for (const prefix of ["n", "ne", "new"]) {
        const groups = buildFilteredGroups(prefix, sessions);
        const local = groups.find(g => g.title === "Local")!;
        expect(local.items.some(i => i.type === "create")).toBe(true);
      }
    });

    it("hides create items when filter goes past 'new'", () => {
      const sessions = [makeSession("newsletter")];
      const groups = buildFilteredGroups("news", sessions);

      const local = groups.find(g => g.title === "Local")!;
      expect(local.items.some(i => i.type === "create")).toBe(false);
    });
  });

  describe("edge cases", () => {
    it("empty sessions", () => {
      const groups = buildFilteredGroups("", []);
      expect(groupTitles(groups)).toEqual(["Local"]);
      expect(itemNames(groups)).toEqual([["[create]"]]);
    });

    it("filter matches no sessions", () => {
      const sessions = [makeSession("web")];
      const groups = buildFilteredGroups("zzzzz", sessions);

      const local = groups.find(g => g.title === "Local")!;
      expect(local.items).toEqual([]);
    });

    it("running sessions rank above exited in filter results", () => {
      const sessions = [
        makeSession("api-server", "exited"),
        makeSession("api-worker", "running"),
      ];
      const groups = buildFilteredGroups("api", sessions);

      const local = groups.find(g => g.title === "Local")!;
      const sessionItems = local.items.filter(i => i.type === "session");
      expect(sessionItems[0].session!.name).toBe("api-worker");
      expect(sessionItems[1].session!.name).toBe("api-server");
    });
  });
});

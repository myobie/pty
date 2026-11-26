// Drift guard: docs/disk-layout.md is supposed to describe the on-disk
// formats third parties read. If we add / rename a SessionMetadata field
// and forget to update the doc, this test fails.
//
// The check is intentionally string-grep-cheap, not a parser — we just
// confirm every field name appears somewhere in
// the doc body. False positives (a string that happens to match) are
// acceptable; false negatives (silent doc rot) are the failure mode we
// want to prevent.

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const docsPath = path.join(__dirname, "..", "docs", "disk-layout.md");
const sessionsPath = path.join(__dirname, "..", "src", "sessions.ts");

function readFile(p: string): string {
  return fs.readFileSync(p, "utf-8");
}

/** Pull field names off a TypeScript interface body by grepping. Looks for
 *  ` <ident>?:` or ` <ident>:` at line start (after indent). Keeps it
 *  intentionally dumb — we just want a list of identifiers. */
function fieldsOfInterface(src: string, interfaceName: string): string[] {
  const re = new RegExp(`export\\s+interface\\s+${interfaceName}\\s*\\{([\\s\\S]*?)\\}`, "m");
  const m = src.match(re);
  if (!m) throw new Error(`could not find interface ${interfaceName}`);
  const body = m[1];
  const fields: string[] = [];
  // Match `  <ident>?: ` or `  <ident>: ` at line start (after whitespace).
  // Stop at the colon — type can be anything.
  const fieldRe = /^\s+([a-zA-Z_][a-zA-Z0-9_]*)\??:/gm;
  let fm;
  while ((fm = fieldRe.exec(body)) !== null) {
    fields.push(fm[1]);
  }
  return fields;
}

describe("docs/disk-layout.md drift guard", () => {
  const doc = readFile(docsPath);
  const sessions = readFile(sessionsPath);

  it("every SessionMetadata field is mentioned in the docs", () => {
    const fields = fieldsOfInterface(sessions, "SessionMetadata");
    expect(fields.length).toBeGreaterThan(0);
    const missing = fields.filter((f) => !doc.includes(f));
    expect(
      missing,
      `SessionMetadata fields missing from docs/disk-layout.md: ${missing.join(", ")}\n` +
      `If you added or renamed a field, document it in docs/disk-layout.md and add a` +
      ` "### Storage format" line to the CHANGELOG.`,
    ).toEqual([]);
  });

  it("references every file extension we write under PTY_SESSION_DIR", () => {
    // Coarse but useful: if pty starts writing a new <name>.<ext> file under
    // PTY_SESSION_DIR, we want a forcing function to document it. Walk
    // sessions.ts for `${name}.<ext>` patterns; assert each <ext> shows up
    // in the doc. Hand-rolled patterns rather than parsing JS.
    const extRe = /\$\{name\}\.([a-z]+)/g;
    const found = new Set<string>();
    let m;
    while ((m = extRe.exec(sessions)) !== null) found.add(m[1]);
    expect(found.size).toBeGreaterThan(0);

    const missing = Array.from(found).filter((ext) => !doc.includes(`<name>.${ext}`));
    expect(
      missing,
      `File extensions written under PTY_SESSION_DIR but not documented: ${missing.join(", ")}\n` +
      `Add a row in the directory-contents table of docs/disk-layout.md.`,
    ).toEqual([]);
  });

  it("references PTY_SESSION_DIR and the default path", () => {
    expect(doc).toContain("PTY_SESSION_DIR");
    expect(doc).toContain(".local/state/pty");
  });

  it("documents the atomic-write tmp pattern as an ignore-target for readers", () => {
    expect(doc).toContain(".tmp.");
    expect(doc.toLowerCase()).toMatch(/ignore/);
  });
});

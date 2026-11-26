// Raw stdin keyboard parsing for the interactive session picker.
//
// Decodes legacy xterm sequences (arrows, home/end, delete, ctrl+letter,
// alt+char) and the kitty keyboard protocol's CSI-u form, so a picker running
// inside kitty with the protocol active still sees `escape` / `return` / … as
// named keys.

export interface KeyEvent {
  name: string;
  char?: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

// Kitty CSI-u codepoints that decode to a NAMED key rather than the raw control
// char, mirroring the legacy bare-byte parsing below.
const KITTY_CODEPOINT_NAMES: Record<number, string> = {
  27: "escape",
  13: "return",
  9: "tab",
  127: "backspace",
};

const ARROW_NAMES: Record<string, string> = {
  A: "up", B: "down", C: "right", D: "left", H: "home", F: "end",
};

/** Decode a `<modifiers + 1>` wire value: bit 0 shift, bit 1 alt, bit 2 ctrl. */
function mods(raw: string | undefined): { shift: boolean; alt: boolean; ctrl: boolean } {
  const m = (raw ? parseInt(raw, 10) : 1) - 1;
  return { shift: (m & 1) !== 0, alt: (m & 2) !== 0, ctrl: (m & 4) !== 0 };
}

function key(name: string, extra: Partial<KeyEvent> = {}): KeyEvent {
  return { name, ctrl: false, alt: false, shift: false, ...extra };
}

/** Parse a stdin chunk into an ordered list of key events. */
export function parseKey(data: Buffer): KeyEvent[] {
  const events: KeyEvent[] = [];
  const str = data.toString("utf8");
  let i = 0;

  while (i < str.length) {
    if (str[i] === "\x1b") {
      if (str[i + 1] === "[") {
        const rest = str.slice(i + 2);
        let m: RegExpMatchArray | null;

        if (rest[0] && ARROW_NAMES[rest[0]]) {
          events.push(key(ARROW_NAMES[rest[0]]));
          i += 3;
          continue;
        }
        // Arrows / home / end with modifiers: ESC[1;<mods><letter>
        if ((m = rest.match(/^1;(\d+)([ABCDHF])/))) {
          events.push(key(ARROW_NAMES[m[2]], mods(m[1])));
          i += 2 + m[0].length;
          continue;
        }
        // Shift+Tab (legacy): ESC[Z
        if (rest[0] === "Z") {
          events.push(key("backtab", { shift: true }));
          i += 3;
          continue;
        }
        // ESC[3~ delete, ESC[5~ page up, ESC[6~ page down
        if ((m = rest.match(/^([356])~/))) {
          events.push(key(m[1] === "3" ? "delete" : m[1] === "5" ? "pageup" : "pagedown"));
          i += 2 + m[0].length;
          continue;
        }
        // Kitty keyboard protocol: ESC[<code>[;<mods>]u. The modifiers param
        // is optional — kitty omits it when none are held (`ESC[27u`).
        if ((m = rest.match(/^(\d+)(?:;(\d+))?u/))) {
          const cp = parseInt(m[1], 10);
          const md = mods(m[2]);
          if (cp === 9 && md.shift) events.push(key("backtab", md));
          else if (KITTY_CODEPOINT_NAMES[cp]) events.push(key(KITTY_CODEPOINT_NAMES[cp], md));
          else {
            const ch = String.fromCodePoint(cp);
            events.push(key(ch, { char: ch, ...md }));
          }
          i += 2 + m[0].length;
          continue;
        }
        // Unknown CSI — skip to its final byte.
        let j = 0;
        while (j < rest.length && !(rest[j] >= "@" && rest[j] <= "~")) j++;
        i += 2 + j + 1;
        continue;
      }
      // Alt+<char>: ESC followed by a printable character
      if (i + 1 < str.length && str[i + 1] >= " ") {
        const ch = str[i + 1];
        events.push(key(ch, { char: ch, alt: true }));
        i += 2;
        continue;
      }
      events.push(key("escape"));
      i++;
      continue;
    }

    const code = str.charCodeAt(i);
    if (code === 0x0d) { events.push(key("return")); i++; continue; }
    if (code === 0x09) { events.push(key("tab")); i++; continue; }
    if (code === 0x7f) { events.push(key("backspace")); i++; continue; }
    if (code === 0x1c) { events.push(key("\\", { ctrl: true })); i++; continue; }
    if (code >= 0x01 && code <= 0x1a) {
      events.push(key(String.fromCharCode(code + 0x60), { ctrl: true }));
      i++;
      continue;
    }
    if (code >= 0x20) {
      // Take a whole code point so astral-plane characters stay intact.
      const ch = String.fromCodePoint(str.codePointAt(i)!);
      events.push(key(ch, { char: ch }));
      i += ch.length;
      continue;
    }
    i++;
  }

  return events;
}

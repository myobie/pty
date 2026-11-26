// Small ANSI / display-width helpers shared by the client and the
// interactive session picker.

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

/** Remove CSI escape sequences (colors, cursor moves) from `text`. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

/** Terminal cell width of one character (wcwidth-style approximation):
 *  0 for control chars, 2 for East Asian wide chars and emoji, else 1. */
export function charWidth(ch: string): number {
  const code = ch.codePointAt(0);
  if (code === undefined || code < 0x20) return 0;
  if (code < 0x2e80) return 1;
  if (code <= 0x9fff) return 2; // CJK
  if (code >= 0xac00 && code <= 0xd7af) return 2; // Hangul
  if (code >= 0xf900 && code <= 0xfaff) return 2;
  if (code >= 0xfe10 && code <= 0xfe6f) return 2;
  if (code >= 0xff01 && code <= 0xff60) return 2; // fullwidth forms
  if (code >= 0xffe0 && code <= 0xffe6) return 2;
  if (code >= 0x1f000 && code <= 0x1fbff) return 2; // emoji
  if (code >= 0x20000 && code <= 0x3ffff) return 2; // CJK extensions
  return 1;
}

/** Display width of `text`, ignoring ANSI escapes. */
export function visibleLength(text: string): number {
  let w = 0;
  for (const ch of stripAnsi(text)) w += charWidth(ch);
  return w;
}

/** Truncate plain `text` to at most `maxWidth` cells, ending in "…" when cut. */
export function truncate(text: string, maxWidth: number): string {
  if (visibleLength(text) <= maxWidth) return text;
  if (maxWidth <= 0) return "";
  let w = 0;
  let out = "";
  for (const ch of text) {
    const cw = charWidth(ch);
    if (w + cw + 1 > maxWidth) break;
    out += ch;
    w += cw;
  }
  return out + "…";
}

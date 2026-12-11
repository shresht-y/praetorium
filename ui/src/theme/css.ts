// The derived colors as tokens.css writes them (Task 3d). `npm run tokens` (scripts/write-tokens.ts) puts the default
// preset's block into the stylesheet, and a test fails when the two differ, so the page is in the default look before
// any script runs and a change to the derivation shows in the stylesheet's diff.
import type { ColorTokens } from "./derive.ts";

export const BLOCK_START =
  "/* derived colors: written by `npm run tokens` from ui/src/theme (presets.ts, derive.ts); don't edit by hand */";
export const BLOCK_END = "/* end of derived colors */";

// a comment before the first token of each group
const SECTIONS: Readonly<Record<string, string>> = {
  "--color-bg-rail": "surfaces, darkest first",
  "--color-border": "lines",
  "--color-text": "text",
  "--color-accent": "the accent: the active rail item, primary buttons, links, the current crumb",
  "--color-reading": "presence (docs/events.md, \"Presence\"): the graph's rings, agents' states",
  "--color-graph-node":
    "the live graph: sigma draws in WebGL, so the renderer reads these at start (graph/renderer.ts). Stale: a note " +
    "not updated in 180 days is moved toward it (graph/view.ts STALE_DAYS). Groups: ordered queries, the first " +
    "match colors a note (graph/view.ts)",
  "--color-scrim": "under a dialog",
  "--color-badge-0":
    "agents without a profile color: initials badges, one by name (profiles.ts badgeColor), dark letters",
  "--color-ok": "status",
};

const WIDTH = 120; // the repo's line length

/** A CSS comment, wrapped at word breaks to fit the line length; later lines line up under the first's text. */
function comment(text: string, indent: string): string[] {
  const lines: string[] = [];
  let line = `${indent}/*`;
  for (const word of text.split(" ")) {
    if (line.length + 1 + word.length > WIDTH - 3 && line.trim() !== "/*") {
      lines.push(line);
      line = `${indent}  `;
    }
    line += ` ${word}`;
  }
  lines.push(`${line} */`);
  return lines;
}

/** The color tokens as the lines of tokens.css's derived block, markers included, indented for `:root`. */
export function colorBlock(tokens: ColorTokens, indent = "  "): string {
  const lines = [indent + BLOCK_START];
  for (const [name, value] of Object.entries(tokens)) {
    const section = SECTIONS[name];
    if (section !== undefined) lines.push("", ...comment(section, indent));
    lines.push(`${indent}${name}: ${value};`);
  }
  lines.push(indent + BLOCK_END);
  return lines.join("\n");
}

/** `css` with its derived block (between the markers, which must each appear once) replaced by `tokens`'. */
export function replaceColorBlock(css: string, tokens: ColorTokens): string {
  const start = css.indexOf(BLOCK_START);
  const end = css.indexOf(BLOCK_END);
  if (start < 0 || end < start || css.indexOf(BLOCK_START, start + 1) >= 0 || css.indexOf(BLOCK_END, end + 1) >= 0) {
    throw new Error("tokens.css must hold the derived-colors markers once each, in order");
  }
  const lineStart = css.lastIndexOf("\n", start) + 1;
  const indent = css.slice(lineStart, start);
  return css.slice(0, lineStart) + colorBlock(tokens, indent) + css.slice(end + BLOCK_END.length);
}

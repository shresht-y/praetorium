// Readability checks for a theme (Task 3d), enforced in code: a test runs them on every preset, and the appearance
// builder (Task 3l) will refuse to save a theme that fails them. Contrast is WCAG 2's ratio; 4.5:1 is its AA level for
// body text, 3:1 for large text and for parts of a picture that carry meaning (a presence ring, a focus outline).
// Distance is OKLab's, for colors that must not be taken for each other (about 0.02 is just noticeable).
//
// A check stands for pairs the UI draws. Where the pair is drawn by the stylesheets, `rules` names the CSS rules that
// draw it, and a test (units.test.ts) holds that those rules exist and use both tokens, so a check can't outlive its
// pair. The graph's canvas pairs name renderer.ts instead (audit 3d M2).
import { DIAGRAM_COLOURS, diagramInk } from "../notes/diagram.ts";
import { contrast, distance } from "./color.ts";
import { BADGES, type ColorTokens, GROUP_SPREAD, GROUPS } from "./derive.ts";

/** One thing a theme was checked for: two colors, how they measure against each other, and the least they may. */
export interface Check {
  what: string; // in words: "secondary text on the ground"
  measure: "contrast" | "distance";
  foreground: string; // the tokens compared
  background: string;
  value: number;
  min: number;
  ok: boolean;
  rules?: readonly string[]; // the CSS rules that draw the pair, between them using both tokens
}

export const TEXT_CONTRAST = 4.5; // text and secondary text, letters on the accent and on badges, status words
export const MARK_CONTRAST = 3; // presence colors, faint text (hints, inactive tabs, times), graph nodes, focus
export const GROUP_SEPARATION = GROUP_SPREAD.separation; // a color group from a presence color or the accent
export const PRESENCE_SEPARATION = 0.1; // the presence colors from each other and from the accent (audit 3d M3)
// a badge (and an agent's walk on the graph) from them; derive.ts aims for 0.1 (audit 3d M3)
export const BADGE_SEPARATION = 0.08;

const PRESENCE = ["reading", "editing", "waiting"] as const;
const RING = {
  reading: ".active-note-ring",
  editing: ".graph-ring-editing",
  waiting: ".graph-ring-waiting",
};
const SELECTED_ROW = '.active-note[aria-pressed="true"]';

/** Every check, passed or not, for the color tokens of a theme (deriveTokens' output). */
export function checkReadability(tokens: ColorTokens): Check[] {
  const color = (token: string): string => {
    const value = tokens[token];
    if (value === undefined) throw new Error(`the theme has no ${token}`);
    return value;
  };
  const checks: Check[] = [];
  const pair = (
    what: string,
    measure: Check["measure"],
    fg: string,
    bg: string,
    min: number,
    rules?: readonly string[],
  ) => {
    const value = measure === "contrast" ? contrast(color(fg), color(bg)) : distance(color(fg), color(bg));
    checks.push({
      what,
      measure,
      foreground: fg,
      background: bg,
      value,
      min,
      ok: value >= min,
      ...(rules ? { rules } : {}),
    });
  };
  for (const [ground, where] of [
    ["--color-bg", "the ground"],
    ["--color-bg-raised", "a raised surface"],
  ] as const) {
    pair(`text on ${where}`, "contrast", "--color-text", ground, TEXT_CONTRAST);
    pair(`secondary text on ${where}`, "contrast", "--color-text-muted", ground, TEXT_CONTRAST);
  }
  pair("text on a selected row", "contrast", "--color-text", "--color-bg-selected", TEXT_CONTRAST);
  pair("secondary text on a selected row", "contrast", "--color-text-muted", "--color-bg-selected", TEXT_CONTRAST, [
    SELECTED_ROW,
    ".active-note-agents",
    ".switcher-option.is-active .switcher-path",
    '.search-result[aria-pressed="true"] .search-result-why',
  ]);
  // also the graph's hover label, drawn on --color-graph-backdrop, which is this surface (renderer.ts)
  pair("secondary text on a hovered row", "contrast", "--color-text-muted", "--color-bg-hover", TEXT_CONTRAST, [
    ".active-note:hover",
    ".active-note-agents",
  ]);
  pair("faint text on the ground", "contrast", "--color-text-faint", "--color-bg", MARK_CONTRAST);
  pair("faint text on the rail", "contrast", "--color-text-faint", "--color-bg-rail", MARK_CONTRAST);
  pair("faint text on a raised surface", "contrast", "--color-text-faint", "--color-bg-raised", MARK_CONTRAST, [
    ".panel",
    ".panel-empty",
  ]);
  pair("text on the accent", "contrast", "--color-on-accent", "--color-accent", TEXT_CONTRAST);
  pair("links on the ground", "contrast", "--color-link", "--color-bg", TEXT_CONTRAST);
  pair("the accent as text on the ground", "contrast", "--color-accent", "--color-bg", TEXT_CONTRAST, [
    "body",
    ".crumb-current",
  ]);
  pair("the accent as text on a selected chip", "contrast", "--color-accent", "--color-bg-selected", TEXT_CONTRAST, [
    '.graph-chip[aria-pressed="true"]',
  ]);
  pair("the focus outline on the ground", "contrast", "--color-focus", "--color-bg", MARK_CONTRAST, [
    "body",
    ":focus-visible",
  ]);
  pair(
    "graph nodes on the ground", // drawn by sigma on the canvas (renderer.ts)
    "contrast",
    "--color-graph-node",
    "--color-bg",
    MARK_CONTRAST,
  );
  // a Mermaid diagram's slices and branches, lettered in the ground or the text colour (notes/diagram.ts)
  const ink = diagramInk(color);
  for (const colour of DIAGRAM_COLOURS) {
    pair(`letters on a diagram's ${colour.slice(8)}`, "contrast", ink, colour, TEXT_CONTRAST);
  }
  for (const state of PRESENCE) {
    pair(`${state} on the ground`, "contrast", `--color-${state}`, "--color-bg", MARK_CONTRAST);
    pair(`${state} on a selected row`, "contrast", `--color-${state}`, "--color-bg-selected", MARK_CONTRAST, [
      SELECTED_ROW,
      RING[state],
    ]);
  }
  // the states differ only by color on the graph's rings (audit 3c L7), and the picked note's halo is the accent
  for (const [i, state] of PRESENCE.entries()) {
    for (const other of [...PRESENCE.slice(i + 1), "accent"]) {
      pair(`${state} apart from ${other}`, "distance", `--color-${state}`, `--color-${other}`, PRESENCE_SEPARATION);
    }
  }
  for (const status of ["ok", "warn", "error"]) {
    pair(`${status} on the ground`, "contrast", `--color-${status}`, "--color-bg", TEXT_CONTRAST);
  }
  // code blocks (Task 3e, notes/highlight.ts): text and each token role's color on the block, which is drawn on the
  // rail's color, darker than the ground, so a color readable on the ground is readable there
  for (const [what, token, rule] of [
    ["code text", "--color-text", null],
    ["code comments", "--color-text-muted", "comment"],
    ["code keywords", "--color-accent", "keyword"],
    ["code function names", "--color-link", "function"],
    ["code in quotes", "--color-ok", "string"],
    ["code constants", "--color-warn", "constant"],
    ["code deletions", "--color-error", "deleted"],
  ] as const) {
    pair(`${what} on a code block`, "contrast", token, "--color-bg-rail", TEXT_CONTRAST, [
      ".markdown pre",
      ...(rule === null ? [] : [`.markdown .tok-${rule}`]),
    ]);
  }
  for (let i = 0; i < BADGES; i += 1) {
    const badge = `--color-badge-${String(i)}`;
    pair(`letters on badge ${String(i)}`, "contrast", "--color-on-accent", badge, TEXT_CONTRAST);
    // an agent's walk on the graph is drawn in its badge color (GraphScreen.tsx), beside presence rings
    for (const other of [...PRESENCE, "accent"]) {
      pair(`badge ${String(i)} apart from ${other}`, "distance", badge, `--color-${other}`, BADGE_SEPARATION);
    }
  }
  for (let i = 1; i <= GROUPS; i += 1) {
    const group = `--color-group-${String(i)}`;
    pair(`color group ${String(i)} on the ground`, "contrast", group, "--color-bg", MARK_CONTRAST);
    for (const other of [...PRESENCE, "accent"]) {
      pair(`color group ${String(i)} apart from ${other}`, "distance", group, `--color-${other}`, GROUP_SEPARATION);
    }
    const next = (i % GROUPS) + 1;
    pair(
      `color group ${String(i)} apart from group ${String(next)}`,
      "distance",
      group,
      `--color-group-${String(next)}`,
      GROUP_SPREAD.spacing,
    );
  }
  return checks;
}

/** The checks a theme fails; empty when it is readable. */
export function readabilityFailures(tokens: ColorTokens): Check[] {
  return checkReadability(tokens).filter((check) => !check.ok);
}

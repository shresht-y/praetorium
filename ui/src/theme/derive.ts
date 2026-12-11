/// Every color token from a preset's seeds (Task 3d), by one function, in OKLCH. tokens.css holds what this gives for
// Synapse, and a test keeps the two equal, so a change to the derivation shows in the stylesheet's diff.
//
// The neutrals (surfaces, lines, greys) sit on the straight line in OKLab between the text and the ground, at fixed
// fractions taken from the concept art's palette, so any ground and text give the same steps; faint text and graph
// nodes step toward the text when their usual step would fall under 3:1. The categorical colors (graph color groups,
// initials badges) are placed to look as different as they can from the accent and the presence colors, and well
// away from the old palette's purples: evenly round the hue circle where that keeps them clear, unevenly where it
// doesn't (placeCategorical). So a custom theme can only fail on colors its author chose (audit 3d M4). Status colors
// keep their meaning's hue. The checks a theme must pass are in readability.ts.
import { contrast, fromOklch, labDistance, mix, type Oklch, oklabOf, parseHex, toOklch } from "./color.ts";
import { DISPLAY_FONTS, type Seeds } from "./presets.ts";

/** The color tokens, by CSS custom property, in the order tokens.css lists them. */
export type ColorTokens = Readonly<Record<string, string>>;

export const GROUPS = 6; // --color-group-1 … 6 (graph/view.ts GROUP_COLORS)
export const BADGES = 8; // --color-badge-0 … 7 (profiles.ts BADGE_COLORS)

// how far toward the ground each neutral sits, from the text (0) to the ground (1)
const TOWARD_GROUND = {
  raised: 0.96,
  hover: 0.91,
  border: 0.87,
  edge: 0.8,
  borderStrong: 0.78,
  unresolved: 0.76,
  node: 0.55,
  faint: 0.53,
  muted: 0.3,
} as const;

const RAIL_DARKER = 0.03; // the rail and tab bars sit below the ground, by this much lightness

const STATUS = {
  ok: { l: 0.8, c: 0.14, h: 150 },
  warn: { l: 0.83, c: 0.14, h: 80 },
  error: { l: 0.72, c: 0.16, h: 25 },
};
const STALE = { l: 0.56, chroma: 0.4 }; // an old note drifts toward a muted shade of the waiting color
// dark ink in the ground's hue (at most its chroma), for letters on the accent and badges
const ON_ACCENT = { l: 0.18, c: 0.03 };
const SCRIM_ALPHA = 0.6;
const SELECTED_TINT = 0.83; // how far from the accent toward the ground a selected row sits
const TEXT_CONTRAST = 4.5; // readability.ts: secondary text on its surfaces
const MARK_CONTRAST = 3; // readability.ts: faint text and marks on their surfaces

/** How a set of categorical colors (graph groups, initials badges) is placed (audit 3d M1, M4). */
export interface Categorical {
  count: number;
  prefer: { l: number; c: number }; // the usual lightness and chroma
  lightness: readonly [number, number]; // searched, nearest `prefer` first, when the usual can't keep clear
  chroma: readonly [number, number];
  separation: number; // OKLab, from the accent and each presence color
  spacing: number; // OKLab, between neighbours round the circle
}

// graph color groups: darker than presence colors, so none reads as a state
export const GROUP_SPREAD: Categorical = {
  count: GROUPS,
  prefer: { l: 0.66, c: 0.1 },
  lightness: [0.58, 0.74],
  chroma: [0.08, 0.13],
  separation: 0.1,
  spacing: 0.08,
};
// initials badges, with dark letters on them; a badge also carries initials, so neighbours may sit closer
export const BADGE_SPREAD: Categorical = {
  count: BADGES,
  prefer: { l: 0.8, c: 0.1 },
  lightness: [0.74, 0.88],
  chroma: [0.06, 0.13],
  separation: 0.1,
  spacing: 0.06,
};
const SEARCH_STEP = { l: 0.02, c: 0.01 };
const RELAX_STEP = 0.005;

/** The old palette's purples (before Task 3d): the accent, its hover, the link, the focus ring and the favicon. No
 * derived color may come this near them (audit 3d M1). */
export const RETIRED = ["#b9a3f5", "#c9b8f8", "#c4a8ff", "#d4c4ff", "#b69cff"] as const;
export const RETIRED_SEPARATION = 0.05;

type Lab = readonly [number, number, number];

/** Every whole-degree hue at one lightness and chroma, as hex and in OKLab. */
function hueRing(at: { l: number; c: number }): {
  colors: string[];
  labs: Lab[];
} {
  const colors = Array.from({ length: 360 }, (_, h) => fromOklch({ ...at, h }));
  return { colors, labs: colors.map(oklabOf) };
}

/** `count` hues from those `allowed`, in order round the circle, each neighbour (the last with the first included) at
 * least `spacing` from the next, as evenly as can be: the least gap between neighbours is made as large as it can,
 * to 0.005. The greedy walk from each allowed start takes the first hue far enough on, which fits the most hues after
 * it. Null when no start fits `count`. */
export function unevenHues(
  labs: readonly Lab[],
  allowed: readonly boolean[],
  count: number,
  spacing: number,
): number[] | null {
  const n = labs.length;
  const walk = (start: number, gap: number): number[] | null => {
    const hues = [start];
    let at = start;
    for (let step = 1; step < n && hues.length < count; step += 1) {
      const h = (start + step) % n;
      if (allowed[h] && labDistance(labs[at] ?? [], labs[h] ?? []) >= gap) {
        hues.push(h);
        at = h;
      }
    }
    return hues.length === count && labDistance(labs[at] ?? [], labs[start] ?? []) >= gap ? hues : null;
  };
  const fits = (gap: number) => {
    for (let start = 0; start < n; start += 1) {
      const hues = allowed[start] ? walk(start, gap) : null;
      if (hues) return hues;
    }
    return null;
  };
  let best = fits(spacing);
  if (!best) return null;
  let [low, high] = [spacing, spacing * 3];
  while (high - low > 0.005) {
    const middle = (low + high) / 2;
    const hues = fits(middle);
    if (hues) [best, low] = [hues, middle];
    else high = middle;
  }
  return best.sort((a, b) => a - b);
}

/** A categorical set clear of the `marked` colors (by `spec.separation`) and the retired purples, every color of it
 * `fits` (its contrast), neighbours `spec.spacing` apart. Tried in this order, so a theme keeps the usual colors when
 * it can: hues evenly spread (turned in whole degrees) at the preferred lightness and chroma, then at the rest of the
 * ranges, nearest the preference first; then hues unevenly spread, skipping those too near a marked color, in the
 * same order. With none of that possible, the even spread at the preferred lightness and chroma turned as far from
 * the marked colors as it goes, and the readability checks name what failed. The same seeds always give the same
 * colors. */
export function placeCategorical(
  spec: Categorical,
  marked: readonly string[],
  fits: (color: string) => boolean,
): string[] {
  const steps = (range: readonly [number, number], by: number) =>
    Array.from({ length: Math.round((range[1] - range[0]) / by) + 1 }, (_, i) => range[0] + i * by);
  const far = (at: { l: number; c: number }) =>
    Math.hypot((at.l - spec.prefer.l) / SEARCH_STEP.l, (at.c - spec.prefer.c) / SEARCH_STEP.c);
  const candidates = [
    spec.prefer,
    ...steps(spec.lightness, SEARCH_STEP.l)
      .flatMap((l) => steps(spec.chroma, SEARCH_STEP.c).map((c) => ({ l, c })))
      .sort((a, b) => far(a) - far(b)),
  ];
  const markLabs = marked.map(oklabOf);
  const retiredLabs = RETIRED.map(oklabOf);
  const nearest = (lab: Lab, others: readonly Lab[]) => Math.min(...others.map((other) => labDistance(lab, other)));
  // per ring: every hue, its distance to the nearest marked color, and whether it may be used at all (clear of the
  // retired purples, and fits)
  const rings = candidates.map((at) => {
    let made: {
      colors: string[];
      labs: Lab[];
      toMarked: number[];
      usable: boolean[];
    } | null = null;
    return () => {
      if (made) return made;
      const { colors, labs } = hueRing(at);
      const toMarked = labs.map((lab) => nearest(lab, markLabs));
      const usable = labs.map((lab, h) => nearest(lab, retiredLabs) >= RETIRED_SEPARATION && fits(colors[h] ?? ""));
      made = { colors, labs, toMarked, usable };
      return made;
    };
  });
  const step = 360 / spec.count;
  const even = (offset: number) => Array.from({ length: spec.count }, (_, i) => offset + i * step);
  const place = (separation: number): string[] | null => {
    for (const ring of rings) {
      const { colors, labs, toMarked, usable } = ring();
      let best = { hues: [] as number[], gap: -1 };
      for (let offset = 0; offset < step; offset += 1) {
        const hues = even(offset);
        const spaced = hues.every(
          (h, i) => labDistance(labs[h] ?? [], labs[hues[(i + 1) % hues.length] ?? h] ?? []) >= spec.spacing,
        );
        const gap = Math.min(...hues.map((h) => toMarked[h] ?? 0));
        if (spaced && gap >= separation && gap > best.gap && hues.every((h) => usable[h])) best = { hues, gap };
      }
      if (best.gap >= 0) return best.hues.map((h) => colors[h] ?? "");
    }
    for (const ring of rings) {
      const { colors, labs, toMarked, usable } = ring();
      const allowed = usable.map((ok, h) => ok && (toMarked[h] ?? 0) >= separation);
      const hues = unevenHues(labs, allowed, spec.count, spec.spacing);
      if (hues) return hues.map((h) => colors[h] ?? "");
    }
    return null;
  };
  const usual = place(spec.separation);
  if (usual) return usual;
  // the separation can't be had: as much of it as can, to RELAX_STEP (the readability checks then name the pairs
  // that fall short)
  let best: string[] | null = null;
  let [low, high] = [0, spec.separation];
  while (high - low > RELAX_STEP) {
    const middle = (low + high) / 2;
    const colors = place(middle);
    if (colors) [best, low] = [colors, middle];
    else high = middle;
  }
  return best ?? place(0) ?? even(0).map((h) => hueRing(spec.prefer).colors[h] ?? "");
}

function shift(color: string, by: Partial<Oklch>): string {
  const o = toOklch(color);
  return fromOklch({
    l: o.l + (by.l ?? 0),
    c: o.c + (by.c ?? 0),
    h: o.h + (by.h ?? 0),
  });
}

/** The --font-display token for a theme: its heading font, then its generic family while that loads. */
export function displayFont(seeds: Seeds): string {
  return `"${seeds.display}", ${DISPLAY_FONTS[seeds.display]}`;
}

/** Every color token for a theme made from `seeds`. Seeds must be `#rgb` or `#rrggbb` (it throws otherwise). */
export function deriveTokens(seeds: Seeds): ColorTokens {
  const { ground, text, accent, reading, editing, waiting } = seeds;
  const grey = (t: number) => mix(text, ground, t);
  const g = toOklch(ground);
  const marked = [accent, reading, editing, waiting]; // what a group or badge must not be taken for
  const ink = fromOklch({
    l: ON_ACCENT.l,
    c: Math.min(ON_ACCENT.c, g.c),
    h: g.h,
  }); // a grey ground, grey ink (L4)
  const groups = placeCategorical(GROUP_SPREAD, marked, (color) => contrast(color, ground) >= 3);
  const badges = placeCategorical(BADGE_SPREAD, marked, (color) => contrast(ink, color) >= 4.5);
  const rail = fromOklch({ ...g, l: Math.max(0, g.l - RAIL_DARKER) });
  const raised = grey(TOWARD_GROUND.raised);
  const hover = grey(TOWARD_GROUND.hover);
  // a selected row or chip: a tint of the accent, moved toward the ground (darker) when the accent, a presence ring or
  // text on it would fall under its contrast, so those fail only where they would on the ground itself
  let tint = SELECTED_TINT;
  const onSelected = (t: number) => {
    const surface = mix(accent, ground, t);
    return (
      contrast(text, surface) >= TEXT_CONTRAST &&
      contrast(accent, surface) >= TEXT_CONTRAST &&
      [reading, editing, waiting].every((state) => contrast(state, surface) >= MARK_CONTRAST)
    );
  };
  while (tint < 1 && !onSelected(tint)) tint = Math.round((tint + 0.01) * 100) / 100;
  const selected = mix(accent, ground, Math.min(1, tint));
  // secondary text, faint text and graph nodes keep their step unless that would put them under their contrast on a
  // surface they're drawn on; then they move toward the text, so only the colors the author chose can make them fail
  const atLeast = (toward: number, on: readonly string[], ratio: number) => {
    let t = toward;
    while (t > 0 && on.some((surface) => contrast(grey(t), surface) < ratio)) t = Math.round((t - 0.01) * 100) / 100;
    return grey(Math.max(0, t));
  };
  const faint = atLeast(TOWARD_GROUND.faint, [ground, rail, raised], MARK_CONTRAST);
  const node = atLeast(TOWARD_GROUND.node, [ground], MARK_CONTRAST);
  const muted = atLeast(TOWARD_GROUND.muted, [ground, raised, hover, selected], TEXT_CONTRAST);
  const w = toOklch(waiting);
  const [r, gg, b] = parseHex(rail).map((v) => Math.round(v * 255));
  return {
    // surfaces, darkest first
    "--color-bg-rail": rail,
    "--color-bg": fromOklch(g), // the ground, as hex
    "--color-bg-raised": raised,
    "--color-bg-hover": hover,
    "--color-bg-selected": selected,
    // lines
    "--color-border": grey(TOWARD_GROUND.border),
    "--color-border-strong": grey(TOWARD_GROUND.borderStrong),
    // text
    "--color-text": fromOklch(toOklch(text)),
    "--color-text-muted": muted,
    "--color-text-faint": faint,
    // the accent: the active rail item, primary buttons, links, the current crumb
    "--color-accent": fromOklch(toOklch(accent)),
    "--color-accent-hover": shift(accent, { l: 0.05 }),
    "--color-on-accent": ink,
    "--color-link": mix(accent, text, 0.25),
    "--color-focus": mix(accent, text, 0.45),
    // presence
    "--color-reading": fromOklch(toOklch(reading)),
    "--color-editing": fromOklch(toOklch(editing)),
    "--color-waiting": fromOklch(w),
    "--color-idle": faint,
    // the live graph
    "--color-graph-node": node,
    "--color-graph-unresolved": grey(TOWARD_GROUND.unresolved),
    "--color-graph-edge": grey(TOWARD_GROUND.edge),
    "--color-graph-label": muted,
    "--color-graph-label-hub": fromOklch(toOklch(text)),
    "--color-graph-backdrop": hover,
    "--color-graph-stale": fromOklch({
      l: STALE.l,
      c: w.c * STALE.chroma,
      h: w.h,
    }),
    ...Object.fromEntries(groups.map((color, i) => [`--color-group-${String(i + 1)}`, color])),
    "--color-scrim": `rgba(${String(r)}, ${String(gg)}, ${String(b)}, ${String(SCRIM_ALPHA)})`,
    // initials badges
    ...Object.fromEntries(badges.map((color, i) => [`--color-badge-${String(i)}`, color])),
    // status
    "--color-ok": fromOklch(STATUS.ok),
    "--color-warn": fromOklch(STATUS.warn),
    "--color-error": fromOklch(STATUS.error),
  };
}

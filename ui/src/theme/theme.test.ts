import { describe, expect, test } from "vitest";
import { contrast, distance, fromOklch, mix, oklabOf, parseHex, toHex, toOklch } from "./color.ts";
import { BLOCK_END, BLOCK_START, colorBlock, replaceColorBlock } from "./css.ts";
import { BADGES, deriveTokens, GROUP_SPREAD, GROUPS, RETIRED_SEPARATION, unevenHues } from "./derive.ts";
import { applyTheme, presetFor } from "./apply.ts";
import { BRAINBOW, DEFAULT_PRESET, GREY_MATTER, PRESETS, type Seeds, SYNAPSE } from "./presets.ts";
import { type Check, checkReadability, GROUP_SEPARATION, readabilityFailures } from "./readability.ts";

const HEX6 = /^#[\da-f]{6}$/u;
// the old palette's accent, its hover, link, focus ring and favicon: written out here, not taken from derive.ts
const OLD_PURPLES = ["#b9a3f5", "#c9b8f8", "#c4a8ff", "#d4c4ff", "#b69cff"];
// the tokens a theme's author sets directly; the rest are derived from them
const SEEDED = new Set([
  "--color-bg",
  "--color-text",
  "--color-accent",
  "--color-reading",
  "--color-editing",
  "--color-waiting",
]);
const CHECKS = 122; // every check, by name (readability.ts); pinned so a loop can't quietly stop adding them
const SWEEP = 150; // custom themes the M4 test derives (about 70 ms each)

describe("color math", () => {
  test("hex in and out", () => {
    expect(parseHex("#ffffff")).toEqual([1, 1, 1]);
    expect(parseHex("#0f0")).toEqual([0, 1, 0]);
    expect(toHex(parseHex("#3EE0C3"))).toBe("#3ee0c3");
    expect(toHex([1.2, -0.1, 0.5])).toBe("#ff0080"); // clamped
    for (const bad of ["3ee0c3", "#12345", "rgb(1, 2, 3)", "var(--color-bg)", ""]) {
      expect(() => parseHex(bad), bad).toThrow(/not a #rgb or #rrggbb color/u);
    }
  });

  test("OKLCH of known colors (Ottosson's reference values)", () => {
    const close = (hex: string, l: number, c: number, h?: number) => {
      const o = toOklch(hex);
      expect(o.l, hex).toBeCloseTo(l, 3);
      expect(o.c, hex).toBeCloseTo(c, 3);
      if (h !== undefined) expect(o.h, hex).toBeCloseTo(h, 1);
    };
    close("#ffffff", 1, 0);
    close("#000000", 0, 0);
    close("#ff0000", 0.628, 0.2577, 29.23);
    close("#0000ff", 0.452, 0.3132, 264.05);
  });

  test("OKLCH round-trips to the same hex", () => {
    for (const hex of ["#080c13", "#e6f1f5", "#3ee0c3", "#ff6b8b", "#f2b84b", "#151010", "#b8f34a", "#808080"]) {
      expect(fromOklch(toOklch(hex))).toBe(hex);
    }
  });

  test("a color out of the sRGB gamut loses chroma, keeping its lightness and hue", () => {
    const wanted = { l: 0.7, c: 0.4, h: 140 }; // far more green than a screen shows
    const got = toOklch(fromOklch(wanted));
    expect(got.c).toBeLessThan(0.4);
    expect(got.c).toBeGreaterThan(0.15);
    expect(got.l).toBeCloseTo(0.7, 2);
    expect(got.h).toBeCloseTo(140, 0);
    expect(fromOklch({ l: 1.5, c: 0, h: 0 })).toBe("#ffffff");
    expect(fromOklch({ l: -1, c: 0.1, h: 0 })).toBe("#000000");
  });

  test("WCAG contrast", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#ffffff", "#000000")).toBeCloseTo(21, 5);
    expect(contrast("#3ee0c3", "#3ee0c3")).toBe(1);
    expect(contrast("#767676", "#ffffff")).toBeCloseTo(4.54, 2); // the lightest grey that passes AA on white
    expect(contrast("#777777", "#ffffff")).toBeLessThan(4.5);
  });

  test("distance and mixing in OKLab", () => {
    expect(distance("#3ee0c3", "#3ee0c3")).toBe(0);
    expect(distance("#000000", "#ffffff")).toBeCloseTo(1, 3);
    expect(mix("#3ee0c3", "#080c13", 0)).toBe("#3ee0c3");
    expect(mix("#3ee0c3", "#080c13", 1)).toBe("#080c13");
    expect(toOklch(mix("#000000", "#ffffff", 0.5)).l).toBeCloseTo(0.5, 2); // even in lightness, not in sRGB
  });
});

describe("deriving a theme", () => {
  test("every preset gives the same tokens, as colors", () => {
    const names = Object.keys(deriveTokens(SYNAPSE.seeds));
    expect(names).toHaveLength(44); // as many as tokens.css had before Task 3d
    for (let i = 1; i <= GROUPS; i += 1) expect(names).toContain(`--color-group-${String(i)}`);
    for (let i = 0; i < BADGES; i += 1) expect(names).toContain(`--color-badge-${String(i)}`);
    for (const preset of PRESETS) {
      const tokens = deriveTokens(preset.seeds);
      expect(Object.keys(tokens), preset.name).toEqual(names);
      for (const [name, value] of Object.entries(tokens)) {
        if (name === "--color-scrim") expect(value).toMatch(/^rgba\(\d+, \d+, \d+, 0\.6\)$/u);
        else expect(value, `${preset.name} ${name}`).toMatch(HEX6);
      }
    }
  });

  test("the seeds are kept as they are", () => {
    for (const { seeds } of PRESETS) {
      const tokens = deriveTokens(seeds);
      expect(tokens["--color-bg"]).toBe(seeds.ground);
      expect(tokens["--color-text"]).toBe(seeds.text);
      expect(tokens["--color-accent"]).toBe(seeds.accent);
      expect(tokens["--color-reading"]).toBe(seeds.reading);
      expect(tokens["--color-editing"]).toBe(seeds.editing);
      expect(tokens["--color-waiting"]).toBe(seeds.waiting);
    }
  });

  test("surfaces and greys step evenly from the ground to the text", () => {
    for (const { name, seeds } of PRESETS) {
      const tokens = deriveTokens(seeds);
      const l = (token: string) => toOklch(tokens[token] ?? "").l;
      const order = [
        "--color-bg-rail",
        "--color-bg",
        "--color-bg-raised",
        "--color-bg-hover",
        "--color-border",
        "--color-border-strong",
        "--color-text-faint",
        "--color-text-muted",
        "--color-text",
      ];
      const lightness = order.map(l);
      expect(lightness, name).toEqual([...lightness].sort((a, b) => a - b));
    }
  });

  test("audit 3d L6: groups and badges are the same every time, evenly spread when that keeps them clear, neighbours apart", () => {
    const set = (tokens: Record<string, string>, name: string, count: number, from: number) =>
      Array.from({ length: count }, (_, i) => tokens[`--color-${name}-${String(i + from)}`] ?? "");
    for (const { name, seeds } of PRESETS) {
      const tokens = deriveTokens(seeds);
      expect(deriveTokens(seeds), name).toEqual(tokens);
      const groups = set(tokens, "group", GROUPS, 1);
      const hues = groups.map((c) => toOklch(c).h);
      for (let i = 1; i < hues.length; i += 1) {
        const step = ((hues[i] ?? 0) - (hues[i - 1] ?? 0) + 360) % 360;
        expect(Math.abs(step - 60), name).toBeLessThan(2); // hex rounds each channel to 8 bits, moving the hue a little
      }
      const marked = [seeds.accent, seeds.reading, seeds.editing, seeds.waiting];
      for (const group of groups) {
        for (const other of marked)
          expect(distance(group, other), `${name} ${group} ${other}`).toBeGreaterThanOrEqual(GROUP_SEPARATION);
      }
      groups.forEach((group, i) => {
        const next = groups[(i + 1) % groups.length] ?? group;
        expect(distance(group, next), `${name} group ${String(i + 1)}`).toBeGreaterThanOrEqual(
          GROUP_SPREAD.spacing - 0.002,
        );
      });
      for (const badge of set(tokens, "badge", BADGES, 0)) {
        expect(contrast(tokens["--color-on-accent"] ?? "", badge), `${name} ${badge}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("audit 3d M4: when no even spread clears the marked colors, the hues are spread unevenly round them", () => {
    // Synapse with reading and editing moved onto the groups' usual lightness and chroma, 100° apart: no turn of six
    // evenly spread hues keeps 0.1 from them and the accent and waiting, at any lightness and chroma searched
    const crowded: Seeds = {
      ...SYNAPSE.seeds,
      reading: fromOklch({ l: 0.66, c: 0.1, h: 0 }),
      editing: fromOklch({ l: 0.66, c: 0.1, h: 100 }),
    };
    const tokens = deriveTokens(crowded);
    expect(readabilityFailures(tokens).filter((c) => c.what.startsWith("color group"))).toEqual([]);
    const hues = Array.from({ length: GROUPS }, (_, i) => toOklch(tokens[`--color-group-${String(i + 1)}`] ?? "").h);
    const steps = hues.map((h, i) => ((hues[(i + 1) % hues.length] ?? h) - h + 360) % 360);
    expect(Math.max(...steps) - Math.min(...steps)).toBeGreaterThan(10);
  });

  test("audit 3d M4: unevenHues spreads as evenly as the allowed hues let it, or gives null", () => {
    const ring = Array.from({ length: 360 }, (_, h) => oklabOf(fromOklch({ l: 0.7, c: 0.1, h })));
    const all = ring.map(() => true);
    const spread = unevenHues(ring, all, 6, 0.08) ?? [];
    expect(spread).toHaveLength(6);
    const steps = spread.map((h, i) => ((spread[(i + 1) % spread.length] ?? h) - h + 360) % 360);
    expect(Math.min(...steps)).toBeGreaterThan(50); // nearly even: 60° apart
    const half = ring.map((_, h) => h < 180);
    const packed = unevenHues(ring, half, 4, 0.08) ?? [];
    expect(packed.every((h) => h < 180)).toBe(true);
    expect(unevenHues(ring, half, 6, 0.08)).toBeNull(); // half a ring of chroma 0.1 doesn't hold six, 0.08 apart
  });

  test("audit 3d M4: a custom theme fails only on colors its author chose, never on a derived one", () => {
    let state = 7;
    const random = () => (state = (state * 16807) % 2147483647) / 2147483647;
    const pick = (l: [number, number], c: [number, number]) =>
      fromOklch({
        l: l[0] + (l[1] - l[0]) * random(),
        c: c[0] + (c[1] - c[0]) * random(),
        h: 360 * random(),
      });
    // a failure is the author's when it compares two colors they chose; or it's the dark ink on too dark an accent;
    // or it's on a selected row, which moves toward the ground until only a pair on the ground itself can fail
    const authored = (c: Check, all: readonly Check[]) =>
      (SEEDED.has(c.foreground) && SEEDED.has(c.background)) ||
      c.what === "text on the accent" ||
      // the accent as code keywords (Task 3e) on the code block's darker surface fails only where it fails on the ground
      (c.foreground === "--color-accent" &&
        c.background === "--color-bg-rail" &&
        all.some((o) => o.what === "the accent as text on the ground")) ||
      (c.background === "--color-bg-selected" &&
        all.some((o) => o.background === "--color-bg" && SEEDED.has(o.foreground)));
    for (let i = 0; i < SWEEP; i += 1) {
      const seeds: Seeds = {
        ground: pick([0.08, 0.3], [0, 0.04]),
        text: pick([0.85, 0.98], [0, 0.03]),
        accent: pick([0.6, 0.92], [0.05, 0.25]),
        reading: pick([0.6, 0.9], [0.08, 0.22]),
        editing: pick([0.6, 0.9], [0.08, 0.22]),
        waiting: pick([0.6, 0.9], [0.08, 0.22]),
        display: "Space Grotesk Variable",
      };
      const all = readabilityFailures(deriveTokens(seeds));
      const failed = all.filter((c) => !authored(c, all));
      expect(
        failed.map((c) => `${c.what} ${c.value.toFixed(3)}`),
        JSON.stringify(seeds),
      ).toEqual([]);
    }
  }, 120_000);

  test("audit 3d M1: no derived color comes near the old palette's purples, in any preset", () => {
    const seeded = SEEDED;
    for (const { name, seeds } of PRESETS) {
      for (const [token, value] of Object.entries(deriveTokens(seeds))) {
        if (seeded.has(token) || !value.startsWith("#")) continue;
        for (const old of OLD_PURPLES) {
          expect(distance(value, old), `${name} ${token} ${value} near ${old}`).toBeGreaterThanOrEqual(
            RETIRED_SEPARATION,
          );
        }
      }
    }
  });

  test("audit 3d L4: a grey ground gives grey ink on the accent; a tinted one, ink of its hue", () => {
    for (const ground of ["#000000", "#121212", "#1e1e1e"]) {
      expect(toOklch(deriveTokens({ ...SYNAPSE.seeds, ground })["--color-on-accent"] ?? "").c, ground).toBeLessThan(
        0.002,
      );
    }
    const ink = toOklch(deriveTokens(SYNAPSE.seeds)["--color-on-accent"] ?? "");
    expect(Math.abs(ink.h - toOklch(SYNAPSE.seeds.ground).h)).toBeLessThan(15);
  });

  test("audit 3d M4: faint text moves toward the text only as far as 3:1 needs", () => {
    for (const { name, seeds } of PRESETS) {
      const tokens = deriveTokens(seeds);
      expect(tokens["--color-text-faint"], name).toBe(mix(seeds.text, seeds.ground, 0.53));
    }
    const dim: Seeds = { ...SYNAPSE.seeds, ground: "#26303a", text: "#c8ccd0" };
    const tokens = deriveTokens(dim);
    expect(contrast(tokens["--color-text-faint"] ?? "", "#26303a")).toBeGreaterThanOrEqual(3);
    expect(tokens["--color-text-faint"]).not.toBe(mix(dim.text, dim.ground, 0.53));
    expect(contrast(mix(dim.text, dim.ground, 0.53), "#26303a")).toBeLessThan(3); // the usual step would have failed
  });
  test("a seed that isn't a hex color is refused", () => {
    expect(() => deriveTokens({ ...SYNAPSE.seeds, accent: "teal" })).toThrow(/not a #rgb/u);
  });
});

describe("readability", () => {
  test("every preset passes every check", () => {
    for (const preset of PRESETS) {
      const checks = checkReadability(deriveTokens(preset.seeds));
      expect(checks.length, preset.name).toBe(CHECKS);
      expect(new Set(checks.map((c) => c.what)).size, preset.name).toBe(CHECKS);
      expect(
        checks.filter((c) => !c.ok).map((c) => `${c.what}: ${c.value.toFixed(2)} < ${String(c.min)}`),
        preset.name,
      ).toEqual([]);
    }
  });

  test("Synapse is the default", () => {
    expect(DEFAULT_PRESET).toBe(SYNAPSE);
    expect(PRESETS[0]).toBe(SYNAPSE);
    expect(new Set(PRESETS.map((p) => p.id)).size).toBe(PRESETS.length);
  });

  test("a theme too low in contrast fails, naming each pair", () => {
    const murky: Seeds = {
      ...SYNAPSE.seeds,
      ground: "#3a3a3a",
      text: "#8a8a8a",
      accent: "#2a4a44",
    };
    const failed = readabilityFailures(deriveTokens(murky));
    const what = failed.map((c) => c.what);
    expect(what).toContain("text on the ground");
    expect(what).toContain("secondary text on the ground");
    expect(what).toContain("text on the accent");
    const text = failed.find((c) => c.what === "text on the ground");
    expect(text).toMatchObject({
      foreground: "--color-text",
      background: "--color-bg",
      min: 4.5,
      ok: false,
    });
    expect(text?.value).toBeCloseTo(contrast("#8a8a8a", "#3a3a3a"), 5);
  });

  test("a presence color too close to the ground fails at 3:1", () => {
    const failed = readabilityFailures(deriveTokens({ ...SYNAPSE.seeds, waiting: "#1d2a3a" }));
    expect(failed.map((c) => c.what)).toContain("waiting on the ground");
  });

  test("a color group that could be taken for a state fails", () => {
    const tokens = deriveTokens(SYNAPSE.seeds);
    const clash = {
      ...tokens,
      "--color-group-2": mix(SYNAPSE.seeds.editing, "#000000", 0.05),
    };
    expect(readabilityFailures(clash).map((c) => c.what)).toContain("color group 2 apart from editing");
  });

  test("audit 3d M2: pairs the UI draws are checked", () => {
    const tokens = deriveTokens(SYNAPSE.seeds);
    const fails = (changed: Record<string, string>) =>
      readabilityFailures({ ...tokens, ...changed }).map((c) => c.what);
    expect(fails({ "--color-text-faint": "#3a4048" })).toContain("faint text on a raised surface");
    expect(fails({ "--color-text-muted": "#5a6066" })).toEqual(
      expect.arrayContaining(["secondary text on a selected row", "secondary text on a hovered row"]),
    );
    expect(fails({ "--color-bg-selected": "#2f6a64" })).toContain("the accent as text on a selected chip");
    expect(fails({ "--color-bg-selected": "#d95a75" })).toContain("editing on a selected row");
    expect(fails({ "--color-graph-node": "#30363d" })).toContain("graph nodes on the ground");
    expect(fails({ "--color-focus": "#262c33" })).toContain("the focus outline on the ground");
    // the audit's dim accent: 4.24:1 as crumb text on its ground
    const dim = readabilityFailures(deriveTokens({ ...SYNAPSE.seeds, ground: "#1b1b1c", accent: "#8168f0" }));
    expect(dim.map((c) => c.what)).toContain("the accent as text on the ground");
  });

  test("audit 3d M3: presence colors that could be taken for each other, or for the accent, fail", () => {
    const close = {
      ...SYNAPSE.seeds,
      editing: mix(SYNAPSE.seeds.reading, "#ffffff", 0.05),
    };
    expect(readabilityFailures(deriveTokens(close)).map((c) => c.what)).toContain("reading apart from editing");
    const audit = { ...SYNAPSE.seeds, reading: "#fda87a", editing: "#f6b799" }; // 0.042 apart, passed before
    expect(readabilityFailures(deriveTokens(audit)).map((c) => c.what)).toContain("reading apart from editing");
    const halo = {
      ...SYNAPSE.seeds,
      waiting: mix(SYNAPSE.seeds.accent, "#000000", 0.04),
    };
    expect(readabilityFailures(deriveTokens(halo)).map((c) => c.what)).toContain("waiting apart from accent");
    const tokens = deriveTokens(SYNAPSE.seeds);
    const badge = { ...tokens, "--color-badge-3": SYNAPSE.seeds.reading };
    expect(readabilityFailures(badge).map((c) => c.what)).toContain("badge 3 apart from reading");
    const groups = {
      ...tokens,
      "--color-group-2": tokens["--color-group-1"] ?? "",
    };
    expect(readabilityFailures(groups).map((c) => c.what)).toContain("color group 1 apart from group 2");
  });

  test("a theme missing a token is a bug, not a pass", () => {
    const rest = Object.fromEntries(
      Object.entries(deriveTokens(SYNAPSE.seeds)).filter(([name]) => name !== "--color-link"),
    );
    expect(() => checkReadability(rest)).toThrow("the theme has no --color-link");
  });
});

describe("the stylesheet's derived block", () => {
  const tokens = { "--color-bg": "#080c13", "--color-bg-raised": "#0f131a" }; // one section: no comment between
  const sheet = [":root {", "  color-scheme: dark;", "", `  ${BLOCK_START}`, "  --color-bg: #000000;", `  ${BLOCK_END}`]
    .concat(["", "  --space-1: 4px;", "}", ""])
    .join("\n");

  test("is replaced between its markers, and nothing else changes", () => {
    const written = replaceColorBlock(sheet, tokens);
    const block = [BLOCK_START, "--color-bg: #080c13;", "--color-bg-raised: #0f131a;", BLOCK_END];
    expect(written).toContain(block.map((line) => `  ${line}`).join("\n"));
    expect(written).not.toContain("#000000");
    expect(written.startsWith(":root {\n  color-scheme: dark;\n\n")).toBe(true);
    expect(written.endsWith(`  ${BLOCK_END}\n\n  --space-1: 4px;\n}\n`)).toBe(true);
    expect(replaceColorBlock(written, tokens)).toBe(written); // writing twice changes nothing
  });

  test("a stylesheet without its markers, or with two, is refused", () => {
    const refused = /derived-colors markers once each/u;
    expect(() => replaceColorBlock(":root {}", tokens)).toThrow(refused);
    expect(() => replaceColorBlock(sheet + sheet, tokens)).toThrow(refused);
    expect(() => replaceColorBlock(`${BLOCK_END}\n${BLOCK_START}`, tokens)).toThrow(refused);
  });

  test("a long section comment is wrapped to the line length", () => {
    const block = colorBlock(deriveTokens(SYNAPSE.seeds));
    for (const line of block.split("\n")) expect(line.length, line).toBeLessThanOrEqual(120);
    expect(block).toContain("  /* surfaces, darkest first */\n  --color-bg-rail:");
  });
});

describe("picking and applying a preset", () => {
  test("?theme= names a preset by id, any letter case; anything else is the default", () => {
    expect(presetFor("?theme=grey-matter")).toBe(GREY_MATTER);
    expect(presetFor("?theme=BrainBow")).toBe(BRAINBOW);
    expect(presetFor("?x=1&theme=%20synapse%20")).toBe(SYNAPSE);
    const others = ["", "?theme=", "?theme=nope", "?theme=__proto__", "?theme=Grey%20Matter", "?other=brainbow"];
    for (const search of others) {
      expect(presetFor(search), search).toBe(DEFAULT_PRESET);
    }
  });

  test("another preset's colors and heading font are set on the root, over the stylesheet's", () => {
    const root = document.createElement("div");
    applyTheme(GREY_MATTER, root);
    expect(root.dataset.theme).toBe("grey-matter");
    const tokens = deriveTokens(GREY_MATTER.seeds);
    expect(root.style.length).toBe(Object.keys(tokens).length + 1);
    for (const [name, value] of Object.entries(tokens)) expect(root.style.getPropertyValue(name), name).toBe(value);
    expect(root.style.getPropertyValue("--font-display")).toBe('"Fraunces Variable", serif');
  });

  test("the default is the stylesheet's own: only marked", () => {
    const root = document.createElement("div");
    applyTheme(DEFAULT_PRESET, root);
    expect(root.dataset.theme).toBe("synapse");
    expect(root.style.length).toBe(0);
  });
});

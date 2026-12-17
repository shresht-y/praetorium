import { describe, expect, test } from "vitest";
import type { SyncStatus } from "./api.ts";
import { describeSync } from "./components/TopBar.tsx";
import { ago } from "./hooks.ts";
import { LAYOUT_KEY, loadLayout, saveLayout } from "./layout.ts";
import { pathFor, SCREENS, screenFromPath } from "./screens.ts";
import { BLOCK_END, BLOCK_START, replaceColorBlock } from "./theme/css.ts";
import { deriveTokens, displayFont } from "./theme/derive.ts";
import { DEFAULT_PRESET, DISPLAY_FONTS } from "./theme/presets.ts";
import { contrast } from "./theme/color.ts";
import { checkReadability } from "./theme/readability.ts";
import favicon from "../public/favicon.svg?raw";
import dockviewCss from "dockview-react/dist/styles/dockview.css?raw";

describe("screens", () => {
  test("the URL names the screen; anything else opens the graph", () => {
    expect(screenFromPath("/app/")).toBe("graph");
    expect(screenFromPath("/app")).toBe("graph");
    expect(screenFromPath("/app/search")).toBe("search");
    expect(screenFromPath("/app/notes/Knowledge/SQLite.md")).toBe("notes");
    expect(screenFromPath("/app/nowhere")).toBe("graph");
    expect(screenFromPath("/app/inbox")).toBe("graph"); // Phase 4: not open yet
    expect(pathFor("activity")).toBe("/app/activity");
  });

  test("the rail follows the concept art: six screens, the inbox for Phase 4", () => {
    expect(SCREENS.map((s) => s.id)).toEqual(["graph", "search", "notes", "agents", "inbox", "activity"]);
    expect(SCREENS.filter((s) => !s.available).map((s) => [s.id, s.builtIn])).toEqual([["inbox", "Phase 4"]]);
  });
});

describe("the saved layout", () => {
  const layout = {
    grid: { root: { type: "branch", data: [] }, width: 800, height: 600, orientation: "HORIZONTAL" },
    panels: { search: { id: "search", contentComponent: "screen", params: { screen: "search" } } },
  };

  test("round-trips through localStorage", () => {
    saveLayout(layout as never);
    expect(loadLayout()).toEqual(layout);
  });

  test("a damaged, foreign or outdated layout is dropped", () => {
    for (const raw of [
      "{not json",
      "null",
      JSON.stringify({ panels: {} }),
      JSON.stringify({ ...layout, panels: { x: { params: { screen: "settings" } } } }),
      JSON.stringify({ ...layout, panels: { inbox: { params: { screen: "inbox" } } } }), // L6: not built yet
    ]) {
      localStorage.setItem(LAYOUT_KEY, raw);
      expect(loadLayout()).toBeNull();
    }
  });

  test("storage that refuses is survived", () => {
    const refusing = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("full");
      },
    } as unknown as Storage;
    expect(loadLayout(refusing)).toBeNull();
    expect(() => {
      saveLayout(layout as never, refusing);
    }).not.toThrow();
  });
});

describe("design tokens", () => {
  const sheets = import.meta.glob<string>("./styles/*.css", { query: "?raw", import: "default", eager: true });
  const tokens = sheets["./styles/tokens.css"] ?? "";
  const defined = new Set([...tokens.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));

  test("every variable the styles use is a token (so a light theme only changes values)", () => {
    const used = Object.values(sheets).flatMap((css) => [...css.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]));
    const missing = used.filter((name) => name !== undefined && !name.startsWith("--dv-") && !defined.has(name));
    expect(used.length).toBeGreaterThan(20);
    expect(missing).toEqual([]);
  });

  test("audit 3d M2: each readability check that names CSS rules stands for rules that exist and draw its pair", () => {
    // every rule's selectors and declarations, comments dropped
    const rules = Object.values(sheets).flatMap((css) =>
      [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
        selectors: (m[1] ?? "").split(",").map((sel) => sel.trim()),
        body: m[2] ?? "",
      })),
    );
    const named = checkReadability(deriveTokens(DEFAULT_PRESET.seeds)).filter((c) => c.rules);
    expect(named.length).toBe(16); // 9, and the code colours of Task 3e
    for (const check of named) {
      const bodies = (check.rules ?? []).map((selector) => {
        const found = rules.filter((rule) => rule.selectors.includes(selector));
        expect(found.length, `${check.what}: no rule for ${selector}`).toBeGreaterThan(0);
        return found.map((rule) => rule.body).join("\n");
      });
      // the declarations, as property and value: text is drawn by `color`, a ring or outline by a border or outline,
      // and the pair's surface by a background
      const declarations = bodies
        .join(";")
        .split(";")
        .map((line) => line.split(":").map((part) => part.trim()))
        .filter((pair): pair is [string, string] => pair.length >= 2)
        .map(([property, ...value]) => ({ property, value: value.join(":") }));
      const drawnBy = (token: string, properties: readonly string[]) =>
        declarations.some((d) => properties.includes(d.property) && d.value.includes(`var(${token})`));
      const mark = /ring|outline|on a selected row$/u.test(check.what) && !check.what.includes("text");
      const foreground = mark ? ["border", "border-color", "outline"] : ["color"];
      expect(
        drawnBy(check.foreground, foreground),
        `${check.what}: ${check.foreground} by ${foreground.join("/")}`,
      ).toBe(true);
      expect(
        drawnBy(check.background, ["background", "background-color"]),
        `${check.what}: ${check.background} as a background`,
      ).toBe(true);
    }
  });

  test("audit 3d L6: every color dockview's dark theme sets is one of ours", () => {
    const ours = /\.dock \.dockview-theme-dark \{([^}]*)\}/u.exec(sheets["./styles/shell.css"] ?? "")?.[1] ?? "";
    const theirs = [...dockviewCss.matchAll(/\.dockview-theme-dark\s*\{([^}]*)\}/gu)].map((m) => m[1] ?? "").join("\n");
    // variables whose value holds a color, but for the tab-group chips, a feature the hub doesn't use
    const colored = [...theirs.matchAll(/(--dv-[a-z0-9-]+):([^;]*);/gu)]
      .filter(([, name = "", value = ""]) => /#[\da-f]{3,8}\b|rgba?\(/iu.test(value) && !name.startsWith("--dv-tab-group-color"))
      .map(([, name = ""]) => name);
    expect(colored.length).toBeGreaterThan(10);
    expect([...new Set(colored)].filter((name) => !new RegExp(`${name}:\\s*[^;]*var\\(--color-`, "u").test(ours))).toEqual([]);
  });

  test("tokens.css holds the default preset's derived colors (npm run tokens writes them)", () => {
    expect(replaceColorBlock(tokens, deriveTokens(DEFAULT_PRESET.seeds))).toBe(tokens);
  });

  test("no color is written by hand: every one in tokens.css is in the derived block (Task 3d)", () => {
    const outside = tokens.slice(0, tokens.indexOf(BLOCK_START)) + tokens.slice(tokens.indexOf(BLOCK_END));
    expect(outside.match(/#[0-9a-f]{3,8}\b|rgba?\(|oklch\(|hsla?\(/gi)).toBeNull();
  });

  test("headings: the default preset's font; every heading font a preset may name, in Latin and extended Latin (audit 3d L5)", () => {
    expect(/--font-display:\s*([^;]+);/u.exec(tokens)?.[1]).toBe(displayFont(DEFAULT_PRESET.seeds));
    const faces = [...tokens.matchAll(/@font-face\s*\{([^}]*)\}/gu)].map((m) => m[1] ?? "");
    for (const family of Object.keys(DISPLAY_FONTS)) {
      const own = faces.filter((face) => face.includes(`font-family: "${family}"`));
      // audit 3d L5: Latin and extended Latin, each only for its own letters
      for (const subset of ["-latin-wght", "-latin-ext-wght"]) {
        const face = own.find((f) => f.includes(subset));
        expect(face, `${family} ${subset}`).toBeDefined();
        expect(face, `${family} ${subset}`).toMatch(/unicode-range:\s*U\+/u);
      }
    }
  });

  test("nothing is left of the old palette's purple", () => {
    const old = /#(?:b9a3f5|c9b8f8|c4a8ff|d4c4ff|b69cff|2b2637)\b/iu; // the old accent, its shades and selected row
    const sources = import.meta.glob<string>(["./**/*.{ts,tsx,css}", "!./**/*.test.{ts,tsx}"], {
      query: "?raw",
      import: "default",
      eager: true,
    });
    expect(Object.keys(sources).length).toBeGreaterThan(30);
    for (const [path, text] of Object.entries({
      ...sources,
      "public/favicon.svg": favicon,
    })) {
      if (path === "./theme/derive.ts") continue; // RETIRED names them, so derived colors keep away (theme.test.ts)
      expect(old.exec(text)?.[0], path).toBeUndefined();
    }
    expect(favicon).toContain(DEFAULT_PRESET.seeds.accent);
  });

  test("audit 3d L3: the favicon is the accent on a dark tab bar and the ground on a light one", () => {
    const light = /@media \(prefers-color-scheme:\s*light\)\s*\{([^}]*\}[^}]*)\}/u.exec(favicon)?.[1] ?? "";
    const outside = favicon.replace(light, "");
    const colors = (css: string) => new Set(css.match(/#[\da-f]{6}/giu) ?? []);
    const { accent, ground } = DEFAULT_PRESET.seeds;
    expect([...colors(outside)]).toEqual([accent]);
    expect([...colors(light)]).toEqual([ground]);
    expect(contrast(accent, "#202124")).toBeGreaterThanOrEqual(3); // a dark tab bar
    expect(contrast(ground, "#ffffff")).toBeGreaterThanOrEqual(3); // a light one
  });

  test("colors are only written in tokens.css", () => {
    for (const [path, css] of Object.entries(sheets)) {
      if (path.endsWith("tokens.css")) continue;
      expect(css.match(/#[0-9a-f]{3,8}\b|rgba?\(/gi), path).toBeNull();
    }
  });
});

describe("the status bar's words", () => {
  const now = Date.parse("2026-12-06T12:00:00Z");
  const on = (extra: Partial<Extract<SyncStatus, { enabled: true }>>): SyncStatus => ({
    enabled: true,
    branch: "main",
    remote: "origin",
    halted: null,
    last_commit: null,
    last_push: null,
    last: {},
    ...extra,
  });

  test("git sync", () => {
    expect(describeSync(null, now)).toEqual({ text: "Git sync …", tone: "unknown" });
    expect(describeSync({ enabled: false }, now)).toEqual({ text: "Git sync off", tone: "unknown" });
    expect(describeSync(on({}), now)).toEqual({ text: "Git sync on", tone: "ok" });
    expect(describeSync(on({ halted: { files: ["a.md"], since: "2026-12-06T11:00:00Z" } }), now).tone).toBe("error");
    const last = {
      pull: { outcome: "up-to-date", ts: "2026-12-06T11:59:00Z" },
      push: { outcome: "error", ts: "2026-12-06T11:58:00Z" },
    };
    expect(describeSync(on({ last }), now)).toEqual({ text: "Synced 1 min ago", tone: "ok" });
    const failing = { ...last, push: { outcome: "error", ts: "2026-12-06T11:59:30Z" } };
    expect(describeSync(on({ last: failing }), now)).toEqual({ text: "Sync error 30 s ago", tone: "warn" });
  });

  test("ago", () => {
    expect(ago("2026-12-06T11:59:58Z", now)).toBe("2 s ago");
    expect(ago("2026-12-06T09:00:00Z", now)).toBe("3 h ago");
    expect(ago("2026-12-01T12:00:00Z", now)).toBe("5 d ago");
    expect(ago("2026-12-06T12:00:05Z", now)).toBe("0 s ago"); // a clock a little ahead
  });
});

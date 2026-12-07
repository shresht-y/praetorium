import { describe, expect, test } from "vitest";
import type { SyncStatus } from "./api.ts";
import { describeSync } from "./components/TopBar.tsx";
import { ago } from "./hooks.ts";
import { LAYOUT_KEY, loadLayout, saveLayout } from "./layout.ts";
import { pathFor, SCREENS, screenFromPath } from "./screens.ts";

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

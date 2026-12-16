/// <reference types="vitest/config" />
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The engine serves the build at /app/ from the Python package (docs/http-api.md, "The hub UI"). The build is
// committed, so `uv tool install` needs no Node; CI rebuilds it and fails if the result differs.
const outDir = fileURLToPath(new URL("../src/praetorium/ui_dist", import.meta.url));

/** Every package `roots` depend on, themselves included, as `node_modules` holds them (npm's flat layout). */
function packagesOf(roots: readonly string[]): Set<string> {
  const found = new Set<string>();
  const todo = [...roots];
  for (let name = todo.pop(); name !== undefined; name = todo.pop()) {
    if (found.has(name)) continue;
    found.add(name);
    try {
      const manifest = JSON.parse(
        readFileSync(new URL(`node_modules/${name}/package.json`, import.meta.url), "utf8"),
      ) as {
        dependencies?: Record<string, string>;
      };
      todo.push(...Object.keys(manifest.dependencies ?? {}));
    } catch {
      // an optional dependency not installed: nothing below it
    }
  }
  return found;
}

// What only the lazily loaded libraries need (Shiki's regex engine and hast-util-to-html; Mermaid and d3, cytoscape,
// KaTeX …; d3-force, loaded on the live graph's first drag, Task 3h): kept out of the vendor chunk every page loads,
// so it comes with their own chunks (audit 3e L2; Mermaid, owner decision 2026-12-13). Worked out from the installed
// packages, so it follows upgrades; a package the app reaches another way stays in vendor.
const LAZY = ["shiki", "mermaid", "d3-force"];
const own = JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8")) as {
  dependencies: Record<string, string>;
};
const others = packagesOf(Object.keys(own.dependencies).filter((name) => !LAZY.includes(name)));
const lazyOnly = [...packagesOf(LAZY)].filter((name) => !others.has(name));
const escaped = lazyOnly.map((name) => name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"));
const VENDOR = new RegExp(`node_modules[\\\\/](?!(?:${escaped.join("|")})[\\\\/])`);

export default defineConfig({
  base: "/app/",
  plugins: [react()],
  // Mermaid's ELK layout stays out: elkjs's licence (EPL-2.0 or GPL-3.0) isn't one the bundle may ship (src/notes/no-elk.ts)
  resolve: {
    alias: [
      {
        find: /^elkjs\/lib\/elk\.bundled\.js$/,
        replacement: fileURLToPath(new URL("src/notes/no-elk.ts", import.meta.url)),
      },
    ],
  },
  build: {
    outDir,
    emptyOutDir: true,
    assetsDir: "assets", // content-hashed files: the engine caches these for good (server.py UI_ASSETS)
    sourcemap: false, // not committed: they would double the bundle
    target: "es2022",
    chunkSizeWarningLimit: 1200, // the libraries' chunk (dockview and sigma are most of it); the cap is checked in CI instead
    rolldownOptions: {
      output: {
        // the libraries in a chunk of their own: a change to the app's code leaves it (and its name) as it was,
        // so a commit of the rebuilt ui_dist adds only what changed to git history
        // Shiki and Mermaid stay out of it, with what only they need: Shiki's core and each grammar, and Mermaid and
        // each kind of diagram, are chunks of their own, loaded when a note needs them
        codeSplitting: { groups: [{ name: "vendor", test: VENDOR }] },
      },
    },
  },
  server: {
    // `npm run dev` against a local engine: the API on its own port, the UI with hot reload. The Host stays the dev
    // server's, so the engine's same-origin check (Origin = Host) passes and the sign-in cookie is the dev server's.
    proxy: Object.fromEntries(
      [
        "/session",
        "/health",
        "/sync",
        "/agents",
        "/events",
        "/graph",
        "/search",
        "/notes",
        "/leases",
        "/versions",
        "/files",
      ].map((path) => [path, { target: process.env.PRAETORIUM_URL ?? "http://127.0.0.1:7341" }]),
    ),
    // the UI's own folder, and the repository's docs: a test reads docs/events.md as text (`?raw`, which Vite
    // refuses outside these) to check every documented event kind has its words (wording.test.ts, Task 3g)
    fs: { allow: [".", "../docs"] },
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["src/test/setup.ts"],
    css: true, // the token test reads the style sheets as text
    restoreMocks: true,
  },
});

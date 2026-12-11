/// <reference types="vitest/config" />
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The engine serves the build at /app/ from the Python package (docs/http-api.md, "The hub UI"). The build is
// committed, so `uv tool install` needs no Node; CI rebuilds it and fails if the result differs.
const outDir = fileURLToPath(new URL("../src/praetorium/ui_dist", import.meta.url));

export default defineConfig({
  base: "/app/",
  plugins: [react()],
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
        codeSplitting: { groups: [{ name: "vendor", test: /node_modules/ }] },
      },
    },
  },
  server: {
    // `npm run dev` against a local engine: the API on its own port, the UI with hot reload. The Host stays the dev
    // server's, so the engine's same-origin check (Origin = Host) passes and the sign-in cookie is the dev server's.
    proxy: Object.fromEntries(
      ["/session", "/health", "/sync", "/agents", "/events", "/graph", "/search", "/notes", "/leases", "/versions"].map(
        (path) => [path, { target: process.env.PRAETORIUM_URL ?? "http://127.0.0.1:7341" }],
      ),
    ),
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["src/test/setup.ts"],
    css: true, // the token test reads the style sheets as text
    restoreMocks: true,
  },
});

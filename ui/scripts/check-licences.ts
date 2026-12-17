// Every package in the lockfile has a licence compatible with open-sourcing Praetorium (Task 3a).
// - Packages that end up in the bundle (not `dev`) must be permissive: they ship inside the Python package.
// - Build and test tools (`dev`) may also be weak-copyleft or data licences: they are never distributed.
// Licences are read from package-lock.json, which npm fills from each package's own package.json.
import { readdirSync, readFileSync } from "node:fs";

const PERMISSIVE = new Set([
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "0BSD",
  "OFL-1.1",
  "CC0-1.0",
  "BlueOak-1.0.0",
  "Unlicense",
  "Zlib",
]);
const TOOLS_ONLY = new Set(["MPL-2.0", "CC-BY-4.0", "CC-BY-3.0", "Python-2.0"]);
// Runtime dependencies of a bundled package that the bundle never contains, with a string only their code has: the
// check runs after the build and fails if that string is in it (Task 3e). Each one is named here, never a licence
// (owner decision 2026-12-13: a narrow exception, not PSF-2.0 allowed everywhere).
const NOT_BUNDLED = new Map([
  // markdown-it's command-line tool (bin/markdown-it.mjs) parses its arguments with it; the library doesn't import it
  ["node_modules/argparse", { licence: "PSF-2.0", marker: "ArgumentParser" }],
  // Mermaid's ELK layout imports it; vite.config.ts puts src/notes/no-elk.ts in its place (Task 3e, Mermaid)
  ["node_modules/elkjs", { licence: "EPL-2.0 OR GPL-3.0-or-later", marker: "org.eclipse.elk" }],
]);
// Packages whose package.json names no licence, with the licence their own licence file states, and the words it
// starts with: the check reads the file, so a changed licence fails it (Task 3e: Mermaid's khroma).
const LICENCE_FILES = new Map([
  ["node_modules/khroma", { licence: "MIT", file: "license", starts: "The MIT License" }],
]);
const BUNDLE = new URL("../../src/praetorium/ui_dist/assets/", import.meta.url);

interface LockEntry {
  license?: unknown;
  dev?: boolean;
  link?: boolean;
}

/** Whether the file at `relative` (from this script's folder) starts with `words`, its whitespace aside. */
function fileStarts(relative: string, words: string): boolean {
  try {
    return readFileSync(new URL(relative, import.meta.url), "utf8")
      .trimStart()
      .startsWith(words);
  } catch {
    return false;
  }
}

/** Whether an SPDX expression is allowed: `A OR B` needs one side allowed, `A AND B` both. */
function allowed(expression: string, ok: Set<string>): boolean {
  const text = expression.trim().replace(/^\((.*)\)$/, "$1");
  if (text.includes(" OR ")) return text.split(" OR ").some((part) => allowed(part, ok));
  if (text.includes(" AND ")) return text.split(" AND ").every((part) => allowed(part, ok));
  return ok.has(text);
}

const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")) as {
  packages: Record<string, LockEntry>;
};
const problems: string[] = [];
let count = 0;
for (const [path, entry] of Object.entries(lock.packages)) {
  if (path === "" || entry.link === true) continue;
  count += 1;
  const dev = entry.dev === true;
  const ok = dev ? new Set([...PERMISSIVE, ...TOOLS_ONLY]) : PERMISSIVE;
  const named = LICENCE_FILES.get(path);
  const licence =
    typeof entry.license === "string"
      ? entry.license
      : named !== undefined && fileStarts(`../${path}/${named.file}`, named.starts)
        ? named.licence
        : undefined;
  if (licence === undefined) {
    problems.push(`${path}: no licence in the lockfile`);
  } else if (NOT_BUNDLED.get(path)?.licence === licence) {
    continue;
  } else if (!allowed(licence, ok)) {
    problems.push(`${path}: ${licence}${dev ? "" : " (ships in the bundle)"}`);
  }
}
const bundle = readdirSync(BUNDLE)
  .filter((name) => name.endsWith(".js"))
  .map((name) => readFileSync(new URL(name, BUNDLE), "utf8"))
  .join("\n");
for (const [path, { marker }] of NOT_BUNDLED) {
  if (bundle.includes(marker)) problems.push(`${path}: in the bundle after all (it has "${marker}")`);
}
if (problems.length > 0) {
  console.error(`Licences not allowed (ui/scripts/check-licences.ts):\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`licences: ${String(count)} packages, all allowed`);

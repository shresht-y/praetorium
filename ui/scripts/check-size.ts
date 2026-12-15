// Two budgets for the committed build (owner decision 2026-12-13, with Mermaid, replacing 2026-12-06's single 4 MB
// cap; the idea is not to be bloated, and a budget is raised when a feature is worth it):
// - The scripts and styles every page loads (the files index.html names and the chunks they import statically) stay
//   small: that is the weight someone opening the hub waits for. Libraries loaded when a note needs them (Shiki,
//   Mermaid) must never land in it. Fonts aren't in this budget (audit 3e-E L4): their total is printed beside it.
//   Screens other than the one the hub opens on (the live graph) load when first opened, rather than this budget
//   being raised for them (owner decision 2026-12-14, Task 3g: raising it is for a feature worth the wait, and a
//   screen fetched from the engine on this machine on first open costs a moment at most).
// - The whole build, lazy chunks and fonts included, stays under a looser cap. Every UI change commits a new bundle,
//   so it also bounds how fast git history grows.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const PAGE_CAP = 1.5 * 1024 * 1024;
const TOTAL_CAP = 8 * 1024 * 1024;
const root = fileURLToPath(
  new URL("../../src/praetorium/ui_dist", import.meta.url),
);

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

const sizes = files(root).map((path) => ({ path, size: statSync(path).size }));
const total = sizes.reduce((sum, file) => sum + file.size, 0);
const kb = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KB`;
const fail = (
  message: string,
  largest: { path: string; size: number }[],
): never => {
  console.error(message);
  for (const file of largest.sort((a, b) => b.size - a.size).slice(0, 5))
    console.error(`  ${kb(file.size)}  ${file.path}`);
  process.exit(1);
};
if (total > TOTAL_CAP)
  fail(
    `ui_dist is ${kb(total)}, over the ${kb(TOTAL_CAP)} cap. Largest files:`,
    sizes,
  );

// what every page loads: index.html's scripts and styles, and what those scripts import statically (`import(` is lazy)
const assets = join(root, "assets");
const page = new Set<string>();
const todo = [
  ...readFileSync(join(root, "index.html"), "utf8").matchAll(
    /(?:src|href)="\/app\/assets\/([^"]+)"/gu,
  ),
].map((m) => m[1] ?? "");
for (let name = todo.pop(); name !== undefined; name = todo.pop()) {
  if (page.has(name)) continue;
  page.add(name);
  if (!name.endsWith(".js")) continue;
  const text = readFileSync(join(assets, name), "utf8");
  for (const m of text.matchAll(
    /(?:\bfrom\s*|\bimport\s*)["']\.\/([^"']+)["']/gu,
  ))
    todo.push(m[1] ?? "");
}
const loaded = [...page].map((name) => ({
  path: join(assets, name),
  size: statSync(join(assets, name)).size,
}));
const pageTotal = loaded.reduce((sum, file) => sum + file.size, 0);
if (pageTotal > PAGE_CAP)
  fail(
    `Every page loads ${kb(pageTotal)} of scripts and styles, over the ${kb(PAGE_CAP)} budget:`,
    loaded,
  );
// the fonts those styles name: outside the budget, but in the line below so their weight is seen
const fonts = new Set<string>();
for (const name of page) {
  if (!name.endsWith(".css")) continue;
  for (const m of readFileSync(join(assets, name), "utf8").matchAll(
    /url\(\s*["']?(?:\/app\/assets\/|\.\/)?([^"')/]+\.woff2?)["']?\s*\)/gu,
  )) {
    fonts.add(m[1] ?? "");
  }
}
const fontTotal = [...fonts].reduce(
  (sum, name) => sum + statSync(join(assets, name)).size,
  0,
);

// Code only the lazy libraries need stays out of it (audit 3e L2): a string each has that no other package we ship has
const LAZY_ONLY = [
  "Quantifier value unsupported in Oniguruma", // Shiki's regex engine
  "Cannot compile unknown node", // hast-util-to-html, Shiki's
  "No diagram type detected matching given configuration", // Mermaid
];
for (const { path } of loaded) {
  if (!path.endsWith(".js")) continue;
  const text = readFileSync(path, "utf8");
  const leaked = LAZY_ONLY.filter((marker) => text.includes(marker));
  if (leaked.length > 0) {
    console.error(
      `${basename(path)}, which every page loads, holds code a lazy library needs (${leaked.join("; ")}): see LAZY in vite.config.ts`,
    );
    process.exit(1);
  }
}
// the markers must still be somewhere, or the check above would pass for nothing
const everything = sizes
  .filter(({ path }) => path.endsWith(".js"))
  .map(({ path }) => readFileSync(path, "utf8"))
  .join("\n");
const missing = LAZY_ONLY.filter((marker) => !everything.includes(marker));
if (missing.length > 0) {
  console.error(
    `No chunk holds ${missing.join("; ")}: update LAZY_ONLY in scripts/check-size.ts to strings the libraries still have`,
  );
  process.exit(1);
}
console.log(
  `size: every page loads ${kb(pageTotal)} of scripts and styles in ${String(page.size)} files (budget ${kb(PAGE_CAP)}), ` +
    `and its styles name ${String(fonts.size)} font files, ${kb(fontTotal)} (not budgeted); ` +
    `ui_dist is ${kb(total)} in ${String(sizes.length)} files (cap ${kb(TOTAL_CAP)})`,
);

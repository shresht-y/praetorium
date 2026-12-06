// The committed build stays under its cap (owner decision 2026-12-06: 4 MB for Phase 3). Every UI change commits
// a new bundle, so the cap also bounds how fast git history grows.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CAP = 4 * 1024 * 1024;
const root = fileURLToPath(new URL("../../src/praetorium/ui_dist", import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

const sizes = files(root).map((path) => ({ path, size: statSync(path).size }));
const total = sizes.reduce((sum, file) => sum + file.size, 0);
const kb = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KB`;
if (total > CAP) {
  const largest = sizes.sort((a, b) => b.size - a.size).slice(0, 5);
  console.error(`ui_dist is ${kb(total)}, over the ${kb(CAP)} cap. Largest files:`);
  for (const file of largest) console.error(`  ${kb(file.size)}  ${file.path}`);
  process.exit(1);
}
console.log(`size: ui_dist is ${kb(total)} in ${String(sizes.length)} files (cap ${kb(CAP)})`);

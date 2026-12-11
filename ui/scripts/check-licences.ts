// Every package in the lockfile has a licence compatible with open-sourcing Praetorium (Task 3a).
// - Packages that end up in the bundle (not `dev`) must be permissive: they ship inside the Python package.
// - Build and test tools (`dev`) may also be weak-copyleft or data licences: they are never distributed.
// Licences are read from package-lock.json, which npm fills from each package's own package.json.
import { readFileSync } from "node:fs";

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

interface LockEntry {
  license?: unknown;
  dev?: boolean;
  link?: boolean;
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
  if (typeof entry.license !== "string") {
    problems.push(`${path}: no licence in the lockfile`);
  } else if (!allowed(entry.license, ok)) {
    problems.push(`${path}: ${entry.license}${dev ? "" : " (ships in the bundle)"}`);
  }
}
if (problems.length > 0) {
  console.error(`Licences not allowed (ui/scripts/check-licences.ts):\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`licences: ${String(count)} packages, all allowed`);

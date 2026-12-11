// Agent profiles in the browser (Task 3b): which profile an agent has, and how an agent looks without one. The
// matching rule is the engine's `profile_for` (src/praetorium/api.py), checked against the same cases
// (tests/fixtures/profiles/cases.json). Plain functions, no React, so the browser tests' fake engine can share them.
import type { VaultEvent } from "./event.ts";

/** The parts of a profile matching needs. */
export interface Named {
  name: string;
  role: string | null;
  active?: boolean; // false: a retired profile, found by its name but not by its role
}

/** How an agent's profile was found: its own name, or a role only that profile has. */
export type MatchedBy = "name" | "role";

export interface Match<P> {
  profile: P;
  by: MatchedBy;
}

/** The profile of an agent seen with this name and role, and how it was found: the profile with the agent's name
 * (any letter case; `toLowerCase` is Python's `lower`, which the engine uses: audit 3b L1), else the one active
 * profile with the agent's role. Two active profiles sharing that role (two testers, say) can't be told apart by the
 * role: null. */
export function profileFor<P extends Named>(
  profiles: readonly P[],
  agent: string,
  role: string | null,
): Match<P> | null {
  const want = agent.toLowerCase();
  const byName = profiles.find((p) => p.name.toLowerCase() === want);
  if (byName !== undefined) return { profile: byName, by: "name" };
  if (!role) return null;
  const same = profiles.filter((p) => p.active !== false && (p.role ?? "").toLowerCase() === role.toLowerCase());
  const only = same.length === 1 ? same[0] : undefined;
  return only === undefined ? null : { profile: only, by: "role" };
}

/** "Finch" → "F", "Moss Green" → "MG", "test_runner" → "TR": a badge's letters. */
export function initials(name: string): string {
  const words = name.split(/[\s_.-]+/u).filter((w) => w !== "");
  const first = words[0];
  if (first === undefined) return "?";
  const last = words.length > 1 ? words[words.length - 1] : undefined;
  const letter = (word: string | undefined) => (word === undefined ? "" : (Array.from(word)[0] ?? ""));
  return (letter(first) + letter(last)).toUpperCase();
}

export const BADGE_COLORS = 8; // --color-badge-0 … --color-badge-7 in tokens.css

/** The badge color of an agent without a profile color: the same for a name every time, on every device. */
export function badgeColor(name: string): string {
  let hash = 0x811c9dc5; // FNV-1a, 32 bits
  for (const char of name.toLowerCase()) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `var(--color-badge-${String(hash % BADGE_COLORS)})`;
}

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/iu;

/** A profile color the page may use: `#rgb` or `#rrggbb` only (the engine checks too), else null. */
export function safeColor(color: string | null | undefined): string | null {
  return color != null && HEX.test(color) ? color : null;
}

/** Whether a light color needs dark letters on it (WCAG relative luminance). */
export function isLight(hex: string): boolean {
  const digits = hex.length === 4 ? hex.slice(1).replace(/./gu, (d) => d + d) : hex.slice(1);
  const channel = (i: number) => {
    const c = parseInt(digits.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4) > 0.179;
}

/** Where the engine serves a vault file: `/files/` and the path, each segment encoded; with a version tag, as
 * `?v=<tag>`, so a replaced file is a new URL (the engine ignores the query: audit 3b L3). */
export function fileUrl(path: string, version?: string | null): string {
  const url = `/files/${path.split("/").map(encodeURIComponent).join("/")}`;
  return version ? `${url}?v=${encodeURIComponent(version)}` : url;
}

// Changes that can make a note a profile, or stop it being one, wherever it is: any of them asks for the profiles
// again (debounced). A note's type can change with its properties or its whole text, inside the engine or outside it
// (Obsidian, a git pull), and a profile can live in any folder (audit 3b L2).
const ANY_NOTE: ReadonlySet<string> = new Set([
  "create",
  "draft",
  "set-props",
  "write",
  "rename",
  "migration",
  "external_change",
]);
// Changes to a note's body: they matter only for a known profile
const BODY: ReadonlySet<string> = new Set(["append", "supersede"]);

/** Whether an event may have changed the vault's profiles, so the UI asks for them again: a change to any note's
 * properties or whole text (it may have become a profile), a rename, or a write to a known profile. */
export function touchesProfiles(event: VaultEvent, profiles: readonly { path: string }[]): boolean {
  if (ANY_NOTE.has(event.kind)) return true;
  return BODY.has(event.kind) && event.note !== null && profiles.some((p) => p.path === event.note);
}

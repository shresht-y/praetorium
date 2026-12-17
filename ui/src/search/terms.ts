// The search screen's filter menus (Task 3f) write grammar terms into the query, never a second filter system: the
// query box is the only state, and a menu shows the value its term has there. Only top-level terms count: a `repo:x`
// inside parentheses, a scope or after a `-` belongs to the query's logic, and a menu leaves it alone.
// The grammar is the engine's (docs/cli.md, "Query syntax"; src/praetorium/query.py).
import type { MatchField, MatchReason } from "../api.ts";

/** The note filters the menus set. */
export type FilterKey = "repo" | "status" | "type" | "tag" | "path";

interface Token {
  text: string;
  start: number;
  end: number; // exclusive
}

/** Where a regex that opens at `i` ends (just past its closing `/`), read as the engine reads one: up to a `/` followed by
 * a space, `)` or the end, with `\\` escaping the next character. -1 when no regex opens there (`/etc/hosts` is a word). */
function regexEnd(query: string, i: number): number {
  for (let j = i + 1; j < query.length; j += 1) {
    if (query[j] === "\\") {
      j += 1;
      continue;
    }
    if (query[j] === "/" && (j + 1 === query.length || /[\s()]/u.test(query[j + 1] ?? ""))) return j + 1;
  }
  return -1;
}

/** The query's top-level tokens: split on spaces outside quotes, parentheses, brackets and regexes. A token that
 * opens a group keeps going to its end, so `(a b)` and `line:(a b)` are one token each, and `/a b/` is one too
 * (audit 3f L5: a regex may hold spaces). */
export function topLevelTokens(query: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < query.length) {
    while (i < query.length && /\s/u.test(query[i] ?? "")) i += 1;
    if (i >= query.length) break;
    const start = i;
    let depth = 0;
    let quoted = false;
    let bracket = false;
    while (i < query.length) {
      const c = query[i] ?? "";
      if (quoted) {
        if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === "/" && !bracket && (i === start || /[\s(:-]/u.test(query[i - 1] ?? "")) && regexEnd(query, i) > 0) {
        i = regexEnd(query, i); // the whole regex, spaces and all
        continue;
      } else if (c === "[") bracket = true;
      else if (c === "]") bracket = false;
      else if (c === "(") depth += 1;
      else if (c === ")") depth = Math.max(0, depth - 1);
      else if (/\s/u.test(c) && depth === 0 && !bracket) break;
      i += 1;
    }
    tokens.push({ text: query.slice(start, i), start, end: i });
  }
  return tokens;
}

const unquote = (value: string): string => (value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value);

function termOf(token: Token, key: FilterKey): string | null {
  const match = new RegExp(`^${key}:(.+)$`, "iu").exec(token.text);
  if (match === null) return null;
  const value = unquote(match[1] ?? "");
  return value === "" || value.startsWith("(") ? null : value;
}

/** The value of the query's top-level `key:` term (the last, if several), else null. */
export function filterValue(query: string, key: FilterKey): string | null {
  let found: string | null = null;
  for (const token of topLevelTokens(query)) found = termOf(token, key) ?? found;
  return found;
}

/** A filter term as the grammar writes it: a value with spaces is quoted. */
export function filterTerm(key: FilterKey, value: string): string {
  return /[\s()]/u.test(value) ? `${key}:"${value.replaceAll('"', "")}"` : `${key}:${value}`;
}

/** The query with its top-level `key:` terms replaced by `key:value`, put at the end, or removed when `value` is null.
 * The rest of the query is kept as written. */
export function setFilter(query: string, key: FilterKey, value: string | null): string {
  const tokens = topLevelTokens(query);
  const kept = tokens.filter((token) => termOf(token, key) === null);
  let out = "";
  let at = 0;
  for (const token of tokens) {
    if (kept.includes(token)) continue;
    out += query.slice(at, token.start);
    at = token.end;
  }
  out = (out + query.slice(at)).replace(/\s{2,}/gu, " ").trim();
  return value === null || value === "" ? out : `${out} ${filterTerm(key, value)}`.trim();
}

/** How each match field is named in a result (the concept art's "Exact alias match", "Mention in summary"). */
export const MATCH_LABELS: Record<MatchField, string> = {
  exact_alias: "Exact alias match",
  alias: "Alias match",
  title: "Title match",
  heading: "Heading match",
  summary: "Mention in summary",
  code: "Code match",
  body: "Text match",
  regex: "Regex match",
  scope: "Scope match",
  filter: "Filter match",
};

/** A result's reason in a line: its strongest field, the words that matched there, and how many more fields did. */
export function matchHeadline(match: readonly MatchReason[]): { label: string; words: string[]; more: number } | null {
  const [first, ...rest] = match;
  if (first === undefined) return null;
  return { label: MATCH_LABELS[first.field], words: first.words, more: rest.length };
}

/** Every reason, for a tooltip or a screen reader: "Title match: webhook; Text match: record". */
export function matchSentence(match: readonly MatchReason[]): string {
  return match.map((m) => (m.words.length > 0 ? `${MATCH_LABELS[m.field]}: ${m.words.join(", ")}` : MATCH_LABELS[m.field])).join("; ");
}

/** A vault's repos, as `repo:` finds them: `Projects/<name>.md` and folders `Projects/<name>/`. */
export function reposOf(paths: readonly string[]): string[] {
  const names = new Set<string>();
  for (const path of paths) {
    const match = /^Projects\/([^/]+?)(?:\.md$|\/)/u.exec(path);
    if (match?.[1] !== undefined) names.add(match[1]);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

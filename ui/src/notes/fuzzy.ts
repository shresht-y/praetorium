// The quick switcher's matching (Task 3e): a note is found by its title, one of its aliases, or its path, with the
// letters typed in order but not necessarily together ("sqlt" finds SQLite), as in Obsidian. Letters at the start of
// a word, and runs of letters together, count most; a title counts more than an alias, and an alias more than a path.
// Matches far weaker than the best one (letters strewn across a path) are left out while a good one is there.
// With nothing typed: the notes opened lately first, then the rest, last updated first.

export interface Candidate {
  path: string;
  title: string;
  aliases: readonly string[];
  updated: string | null;
}

export interface Match {
  score: number;
  marks: number[]; // the positions in the text of the letters matched
}

export interface Hit {
  path: string;
  title: string;
  alias: string | null; // the alias that matched, when it was one
  text: string; // what matched: the title, the alias or the path
  field: "title" | "alias" | "path";
  marks: number[];
  score: number;
}

const BOUNDARY = /[\s/\\_.\-()[\]]/u;
const WEIGHT = { title: 1, alias: 0.92, path: 0.7 } as const;
const EXACT = 12; // the query is the whole text (case and spaces aside)
const KEEP_ABOVE = 0.4; // a match below this share of the best one's score is noise beside it

/** Whether the letter at `i` of `chars` (a text's code points) starts a word. */
function startsWord(chars: readonly string[], i: number): boolean {
  if (i === 0) return true;
  const before = chars[i - 1] ?? "";
  const here = chars[i] ?? "";
  if (BOUNDARY.test(before)) return true;
  return before === before.toLowerCase() && here !== here.toLowerCase(); // camelCase
}

/** A text as compared for an exact match: letter case and spacing aside. */
const normal = (text: string): string => text.toLowerCase().replace(/\s+/gu, "");

/** The best way `query` (spaces ignored) matches `text` in order, or null when it doesn't. Positions count code points,
 * not UTF-16 units, so a title with an emoji is marked where it matches (audit L8). */
export function fuzzyMatch(query: string, text: string): Match | null {
  const wanted = Array.from(query.toLowerCase().replace(/\s+/gu, ""));
  if (wanted.length === 0) return { score: 0, marks: [] };
  const chars = Array.from(text);
  // each code point lower-cased on its own (its first code point, when that makes more: İ), so positions stay put
  const lower = chars.map((char) => Array.from(char.toLowerCase())[0] ?? char);
  const next = (char: string, from: number): number => {
    for (let i = Math.max(from, 0); i < lower.length; i += 1) if (lower[i] === char) return i;
    return -1;
  };
  let best: Match | null = null;
  // try each place the first letter appears: the best start isn't always the first
  for (let start = next(wanted[0] ?? "", 0); start !== -1; start = next(wanted[0] ?? "", start + 1)) {
    const marks: number[] = [];
    let score = 0;
    let at = start;
    let ok = true;
    for (const [k, char] of wanted.entries()) {
      // the letter right after the last one, else the next word that starts with it, else its next place
      let found = -1;
      if (k > 0 && lower[at] === char) found = at;
      if (found === -1) {
        for (let i = at; i < lower.length; i += 1) {
          if (lower[i] === char && startsWord(chars, i)) {
            found = i;
            break;
          }
        }
      }
      if (found === -1) found = next(char, at);
      if (found === -1) {
        ok = false;
        break;
      }
      const previous = marks.at(-1);
      score += 1;
      if (startsWord(chars, found)) score += 2;
      if (previous !== undefined && found === previous + 1) score += 3;
      if (previous !== undefined) score -= Math.min(found - previous - 1, 6) * 0.1;
      marks.push(found);
      at = found + 1;
    }
    if (!ok) continue;
    if (start === 0) score += 1;
    score -= chars.length * 0.01; // a shorter text, all else equal
    if (best === null || score > best.score) best = { score, marks };
  }
  // the whole text, as typed (case and spacing aside): an exact title or alias comes first, ahead of longer ones
  // holding the same words, one word or several (audit M4)
  if (best !== null && normal(query) === normal(text)) best.score += EXACT;
  return best;
}

/** A note's best match: on its title, an alias or its path (without `.md`), each weighed. */
function hitOf(query: string, note: Candidate): Hit | null {
  let best: Hit | null = null;
  const consider = (text: string, field: Hit["field"], alias: string | null) => {
    const found = fuzzyMatch(query, text);
    if (found === null) return;
    const score = found.score * WEIGHT[field];
    if (best === null || score > best.score) best = { path: note.path, title: note.title, alias, text, field, marks: found.marks, score };
  };
  consider(note.title, "title", null);
  for (const alias of note.aliases) consider(alias, "alias", alias);
  consider(note.path.replace(/\.md$/iu, ""), "path", null);
  return best;
}

const byUpdated = (a: Candidate, b: Candidate): number =>
  (b.updated ?? "").localeCompare(a.updated ?? "") || a.title.localeCompare(b.title);

/** The notes the switcher lists for `query`, best first, at most `limit`. */
export function switcherHits(query: string, notes: readonly Candidate[], recent: readonly string[], limit = 50): Hit[] {
  const rank = new Map(recent.map((path, i) => [path, i]));
  const recency = (path: string): number => rank.get(path) ?? Number.POSITIVE_INFINITY;
  if (query.trim() === "") {
    const ordered = [...notes].sort((a, b) => recency(a.path) - recency(b.path) || byUpdated(a, b));
    return ordered.slice(0, limit).map((note) => ({
      path: note.path,
      title: note.title,
      alias: null,
      text: note.title,
      field: "title",
      marks: [],
      score: 0,
    }));
  }
  const hits = notes.map((note) => hitOf(query, note)).filter((hit): hit is Hit => hit !== null);
  hits.sort((a, b) => b.score - a.score || recency(a.path) - recency(b.path) || a.title.localeCompare(b.title));
  const best = hits[0]?.score ?? 0;
  return hits.filter((hit) => best <= 0 || hit.score >= best * KEEP_ABOVE).slice(0, limit);
}

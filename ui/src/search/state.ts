// The search screen's search (Task 3f): the query, the unit, the token budget and whether superseded text counts,
// and the recall inspector's message, kept while another screen is in front. The URL holds what is shown while the
// search screen is the current one (`/app/search?q=…&unit=section&budget=500&all=1`, defaults left out; the
// inspector's `/app/search?recall=1&q=<message>`), so a reload or a shared link shows the same; a change made as
// you type replaces the URL rather than adding a step to history.
import type { SearchUnit } from "../api.ts";

const PATH = "/app/search";
const UNITS: readonly SearchUnit[] = ["bullet", "section", "note"];

export type SearchMode = "search" | "recall";

export interface SearchSettings {
  mode: SearchMode; // the search, or the recall inspector
  message: string; // the recall inspector's message
  q: string;
  unit: SearchUnit;
  budget: number | null; // tokens; null for none
  all: boolean; // `--all`: inactive notes and superseded bullets too
}

export const DEFAULT_SEARCH: SearchSettings = { mode: "search", message: "", q: "", unit: "bullet", budget: null, all: false };

let last: SearchSettings = DEFAULT_SEARCH;

const onSearchScreen = (): boolean => location.pathname.replace(/\/+$/u, "") === PATH;

/** A token budget as typed: a whole number of tokens from 1, else none. */
export function budgetOf(text: string | null): number | null {
  if (text === null || !/^\s*\d+\s*$/u.test(text)) return null;
  const n = Number(text);
  return n >= 1 && n <= 1_000_000 ? n : null; // the engine's bounds
}

/** The search the screen starts with: the one the URL names, else the last one made here. */
export function initialSearch(): SearchSettings {
  if (onSearchScreen()) {
    const params = new URLSearchParams(location.search);
    const q = params.get("q");
    if (params.get("recall") === "1") {
      last = { ...last, mode: "recall", message: q ?? last.message };
    } else if (q !== null) {
      const unit = params.get("unit");
      last = {
        ...last,
        mode: "search",
        q,
        unit: UNITS.find((u) => u === unit) ?? "bullet",
        budget: budgetOf(params.get("budget")),
        all: params.get("all") === "1",
      };
    }
  }
  return last;
}

/** The URL's query string for a search: its defaults left out, nothing for an empty query. */
export function searchUrl(search: SearchSettings): string {
  if (search.mode === "recall") {
    const message = search.message.trim() === "" ? [] : [["q", search.message]];
    return `${PATH}?${new URLSearchParams([["recall", "1"], ...message]).toString()}`;
  }
  if (search.q.trim() === "") return PATH;
  const params: [string, string][] = [["q", search.q]];
  if (search.unit !== "bullet") params.push(["unit", search.unit]);
  if (search.budget !== null) params.push(["budget", String(search.budget)]);
  if (search.all) params.push(["all", "1"]);
  return `${PATH}?${new URLSearchParams(params).toString()}`;
}

/** The search screen's address for the search it shows: where the rail goes back to, as the Notes screen's names
 * its open note (audit 3f M1: on the desktop the screen stays mounted, so nothing else puts the search back). */
export function searchPath(): string {
  return searchUrl(last);
}

/** Keep the search, and put it in the URL when the search screen is the one the URL names. */
export function rememberSearch(search: SearchSettings): void {
  last = search;
  if (!onSearchScreen()) return;
  const url = searchUrl(search);
  if (location.pathname + location.search !== url) history.replaceState(null, "", url);
}

/** For tests: forget the search. */
export function resetSearch(): void {
  last = DEFAULT_SEARCH;
}

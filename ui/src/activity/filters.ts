// The activity log's filters (Task 3g): agent, note, kind and time. The log asks `GET /events` with them, and its
// live tail keeps the stream's events by `matches`, the engine's own rule (history.py `History.events`), so both
// show the same events. tests/fixtures/events/filters.json holds cases both the engine's tests and the UI's run.
// The URL holds the filters while the log is the current screen (`/app/activity?agent=Finch&kind=lease,release`).
import type { VaultEvent } from "../event.ts";

/** A query of `GET /events`: what the listing takes (docs/http-api.md). */
export interface EventQuery {
  agent?: string;
  note?: string;
  kind?: string; // one kind or several, comma-separated
  since?: string; // ISO time, included
  until?: string; // ISO time, not included
  before?: number; // a seq: only older events
  limit?: number;
}

export type RangeId = "15m" | "1h" | "today" | "7d" | "30d";

export const RANGES: readonly { id: RangeId; label: string }[] = [
  { id: "15m", label: "Last 15 minutes" },
  { id: "1h", label: "Last hour" },
  { id: "today", label: "Today" },
  { id: "7d", label: "Last 7 days" },
  { id: "30d", label: "Last 30 days" }, // events are kept 30 days
];

export const DEFAULT_RANGE: RangeId = "today";

/** Kinds that go together in the kind menu, before the kinds one by one. */
export const KIND_GROUPS: readonly {
  label: string;
  kinds: readonly string[];
}[] = [
  {
    label: "Writes",
    kinds: [
      "append",
      "supersede",
      "set-props",
      "create",
      "draft",
      "write",
      "rename",
      "migration",
    ],
  },
  {
    label: "Edit locks and waits",
    kinds: ["lease", "wait", "release", "expire"],
  },
  {
    label: "Reads and searches",
    kinds: ["read", "search", "neighbors", "backlinks"],
  },
  { label: "Refused writes", kinds: ["refused"] },
  {
    label: "Outside changes and git",
    kinds: ["external_change", "conflict", "sync"],
  },
];

export interface LogFilters {
  agent: string | null;
  note: string | null; // a vault path
  kinds: readonly string[]; // none: every kind
  range: RangeId;
}

export const DEFAULT_FILTERS: LogFilters = {
  agent: null,
  note: null,
  kinds: [],
  range: DEFAULT_RANGE,
};

/** Where a range starts, as an ISO time in UTC: `today` is the browser's local midnight. */
export function sinceOf(range: RangeId, now: number): string {
  const minutes: Record<Exclude<RangeId, "today">, number> = {
    "15m": 15,
    "1h": 60,
    "7d": 7 * 1440,
    "30d": 30 * 1440,
  };
  if (range === "today") {
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    return midnight.toISOString();
  }
  return new Date(now - minutes[range] * 60_000).toISOString();
}

/** `append, supersede` → ["append", "supersede"], as the engine splits `kind` (`kinds_of`). */
export function kindsOf(value: string | null | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((kind) => kind.trim())
    .filter((kind) => kind !== "");
}

/** The `GET /events` query for the filters, now. */
export function queryOf(filters: LogFilters, now: number): EventQuery {
  const query: EventQuery = { since: sinceOf(filters.range, now) };
  if (filters.agent !== null) query.agent = filters.agent;
  if (filters.note !== null) query.note = filters.note;
  if (filters.kinds.length > 0) query.kind = filters.kinds.join(",");
  return query;
}

/** The query as a URL's query string, in a fixed order. */
export function eventsQuery(query: EventQuery): string {
  const pairs: [string, string][] = [];
  for (const key of ["agent", "note", "kind", "since", "until"] as const) {
    const value = query[key];
    if (value !== undefined) pairs.push([key, value]);
  }
  if (query.before !== undefined) pairs.push(["before", String(query.before)]);
  if (query.limit !== undefined) pairs.push(["limit", String(query.limit)]);
  return new URLSearchParams(pairs).toString();
}

/** Whether the listing would return this event for the query: the engine's rule. The agent in any letter case
 * (`toLowerCase`, as Python's `lower`), the note's exact path, any of the kinds, `since` included and `until` not
 * (ISO times compared as text, as the engine stores them: the UI sends `toISOString`'s form), older than `before`. */
export function matches(event: VaultEvent, query: EventQuery): boolean {
  if (query.agent && event.agent.toLowerCase() !== query.agent.toLowerCase())
    return false;
  if (query.note && event.note !== query.note) return false;
  const kinds = kindsOf(query.kind);
  if (kinds.length > 0 && !kinds.includes(event.kind)) return false;
  if (query.since && event.ts < query.since) return false;
  if (query.until && event.ts >= query.until) return false;
  return query.before === undefined || event.seq < query.before;
}

// --- the address -------------------------------------------------------------------------------------------------
export const PATH = "/app/activity";

const isRange = (value: string | null): value is RangeId =>
  RANGES.some((r) => r.id === value);

/** The filters a URL's query string names; what it doesn't name is the default. */
export function filtersFromSearch(search: string): LogFilters {
  const params = new URLSearchParams(search);
  const range = params.get("range");
  return {
    agent: params.get("agent") || null,
    note: params.get("note") || null,
    kinds: kindsOf(params.get("kind")),
    range: isRange(range) ? range : DEFAULT_RANGE,
  };
}

/** The log's URL for the filters, defaults left out. */
export function logUrl(filters: LogFilters): string {
  const pairs: [string, string][] = [];
  if (filters.agent !== null) pairs.push(["agent", filters.agent]);
  if (filters.note !== null) pairs.push(["note", filters.note]);
  if (filters.kinds.length > 0) pairs.push(["kind", filters.kinds.join(",")]);
  if (filters.range !== DEFAULT_RANGE) pairs.push(["range", filters.range]);
  return pairs.length === 0
    ? PATH
    : `${PATH}?${new URLSearchParams(pairs).toString()}`;
}

let last: LogFilters = DEFAULT_FILTERS;

const onLog = (): boolean => location.pathname.replace(/\/+$/u, "") === PATH;

/** The filters the log starts with: the URL's, when it names the log, else the last ones used here. */
export function initialFilters(): LogFilters {
  if (onLog() && location.search !== "")
    last = filtersFromSearch(location.search);
  return last;
}

/** Keep the filters, and put them in the URL while the log is the screen the URL names. */
export function rememberFilters(filters: LogFilters): void {
  last = filters;
  if (!onLog()) return;
  const url = logUrl(filters);
  if (location.pathname + location.search !== url)
    history.replaceState(null, "", url);
}

/** Where the rail goes back to: the log with the filters it shows. */
export function logPath(): string {
  return logUrl(last);
}

/** For tests: forget the filters. */
export function resetFilters(): void {
  last = DEFAULT_FILTERS;
}

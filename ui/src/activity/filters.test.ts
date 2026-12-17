import { afterEach, describe, expect, test } from "vitest";
import shared from "../../../tests/fixtures/events/filters.json";
import type { NoteVersion } from "../api.ts";
import type { VaultEvent } from "../event.ts";
import { fillLink, linksFor, revisionAt } from "./details.ts";
import {
  DEFAULT_FILTERS,
  type EventQuery,
  eventsQuery,
  filtersFromSearch,
  initialFilters,
  kindsOf,
  logPath,
  logUrl,
  matches,
  queryOf,
  rememberFilters,
  resetFilters,
  sinceOf,
} from "./filters.ts";

interface Shared {
  n: number;
  ts: string;
  agent: string;
  kind: string;
  note: string | null;
}

const EVENTS: VaultEvent[] = (shared.events as Shared[]).map((e) => ({
  v: 1,
  seq: e.n,
  ts: e.ts,
  agent: e.agent,
  role: "vault",
  session: "s1",
  kind: e.kind,
  note: e.note,
  section: null,
  detail: {},
}));

describe("the live tail keeps what the listing returns (the engine's cases)", () => {
  test.each(shared.cases as { query: EventQuery; found: number[] }[])(
    "$query",
    ({ query, found }) => {
      const kept = EVENTS.filter((event) => matches(event, query))
        .sort((a, b) => b.seq - a.seq)
        .map((event) => event.seq);
      expect(kept).toEqual(found);
    },
  );
});

describe("the filters as a query", () => {
  const now = Date.parse("2026-11-24T14:30:00.000Z");
  test("each range starts where it says", () => {
    expect(sinceOf("15m", now)).toBe("2026-11-24T14:15:00.000Z");
    expect(sinceOf("1h", now)).toBe("2026-11-24T13:30:00.000Z");
    expect(sinceOf("7d", now)).toBe("2026-11-17T14:30:00.000Z");
    expect(sinceOf("30d", now)).toBe("2026-10-25T14:30:00.000Z");
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0); // the browser's own midnight
    expect(sinceOf("today", now)).toBe(midnight.toISOString());
  });
  test("only what is set is asked for, kinds comma-separated", () => {
    expect(queryOf(DEFAULT_FILTERS, now)).toEqual({
      since: sinceOf("today", now),
    });
    const query = queryOf(
      {
        agent: "Iris",
        note: "Home.md",
        kinds: ["lease", "release"],
        range: "1h",
      },
      now,
    );
    expect(query).toEqual({
      agent: "Iris",
      note: "Home.md",
      kind: "lease,release",
      since: "2026-11-24T13:30:00.000Z",
    });
    expect(eventsQuery({ ...query, before: 42, limit: 200 })).toBe(
      "agent=Iris&note=Home.md&kind=lease%2Crelease&since=2026-11-24T13%3A30%3A00.000Z&before=42&limit=200",
    );
  });
  test("kinds split as the engine splits them", () => {
    expect(kindsOf(" append, ,supersede ")).toEqual(["append", "supersede"]);
    expect(kindsOf(null)).toEqual([]);
  });
});

describe("the filters in the address", () => {
  afterEach(() => {
    resetFilters();
    history.replaceState(null, "", "/");
  });
  test("defaults are left out, and a URL gives the filters back", () => {
    expect(logUrl(DEFAULT_FILTERS)).toBe("/app/activity");
    const filters = {
      agent: "Łukasz",
      note: "Knowledge/SQLite engine.md",
      kinds: ["append", "write"],
      range: "7d" as const,
    };
    const url = logUrl(filters);
    expect(url).toBe(
      "/app/activity?agent=%C5%81ukasz&note=Knowledge%2FSQLite+engine.md&kind=append%2Cwrite&range=7d",
    );
    expect(filtersFromSearch(url.slice(url.indexOf("?")))).toEqual(filters);
    expect(filtersFromSearch("?range=forever&agent=")).toEqual(DEFAULT_FILTERS); // unknown or empty: the default
  });
  test("the log's filters follow the URL while it is the screen, and the rail goes back to them", () => {
    history.replaceState(null, "", "/app/activity?agent=Iris");
    expect(initialFilters()).toEqual({ ...DEFAULT_FILTERS, agent: "Iris" });
    rememberFilters({ ...DEFAULT_FILTERS, agent: "Iris", range: "1h" });
    expect(location.search).toBe("?agent=Iris&range=1h");
    history.replaceState(null, "", "/app/search");
    rememberFilters({ ...DEFAULT_FILTERS, agent: "Finch" });
    expect(location.pathname).toBe("/app/search"); // another screen's URL is left alone
    expect(logPath()).toBe("/app/activity?agent=Finch");
  });
});

const event = (over: Partial<VaultEvent> = {}): VaultEvent => ({
  v: 1,
  seq: 4182,
  ts: "2026-11-24T14:02:11.483Z",
  agent: "Iris",
  role: "fleet manager",
  session: "task-42/3",
  kind: "append",
  note: "Knowledge/Vault recall.md",
  section: null,
  detail: { hash: "h2" },
  ...over,
});

describe("links out", () => {
  test("each placeholder is filled in, encoded", () => {
    const url = fillLink(
      "https://hub:8080/runs/{session}?a={agent}&r={role}&n={note}&s={seq}&t={ts}&x={{y}}",
      event(),
    );
    expect(url).toBe(
      "https://hub:8080/runs/task-42%2F3?a=Iris&r=fleet%20manager&n=Knowledge%2FVault%20recall.md&s=4182&t=2026-11-24T14%3A02%3A11.483Z&x={y}",
    );
    const at = Date.parse("2026-11-24T14:02:11.483Z");
    expect(fillLink("http://g/d?from={from}&to={to}", event())).toBe(
      `http://g/d?from=${String(at - 300_000)}&to=${String(at + 300_000)}`,
    );
    expect(fillLink("http://g/{note}", event({ note: null }))).toBe(
      "http://g/",
    );
  });
  test("an agent's name can't make a link that isn't the web", () => {
    expect(
      fillLink("{agent}", event({ agent: "javascript:alert(1)" })),
    ).toBeNull();
    expect(fillLink("https://h/{agent}", event({ agent: "../../x?y#z" }))).toBe(
      "https://h/..%2F..%2Fx%3Fy%23z",
    );
  });
  test("L3: a link named like a built-in of every object keeps its own name", () => {
    const links = linksFor([{ name: "constructor", template: "https://r/{seq}" }], event());
    expect(links.map((l) => l.label)).toEqual(["constructor"]);
  });
  test("L4: a value of dots can't move a link to another path on its host: such a link is left out", () => {
    const run = "https://h/runs/{session}/view";
    for (const session of [".", ".."])
      expect(fillLink(run, event({ session })), session).toBeNull();
    expect(fillLink(run, event({ session: "%2E%2E" }))).toBe("https://h/runs/%252E%252E/view"); // its own text
    expect(fillLink(run, event({ session: "..x" }))).toBe("https://h/runs/..x/view");
    expect(fillLink("https://h/runs?s={session}", event({ session: ".." }))).toBe("https://h/runs?s=..");
  });

  test("known links get their names, others keep theirs, in order", () => {
    const links = linksFor(
      [
        { name: "grafana", template: "http://g/{seq}" },
        { name: "run", template: "https://r/{session}" },
        { name: "traces", template: "https://t/{seq}" },
      ],
      event(),
    );
    expect(links.map((l) => l.label)).toEqual([
      "Grafana",
      "Run record",
      "traces",
    ]);
  });
});

const version = (revision: number, hash: string, ts: string): NoteVersion => ({
  seq: revision,
  ts,
  op: "append",
  hash,
  parent: null,
  agent: "Iris",
  role: null,
  session: null,
  review: false,
  path: "Knowledge/Vault recall.md",
  revision,
});

describe("the revision an event saw", () => {
  const versions = [
    version(4, "h1", "2026-11-24T15:00:00.000Z"), // the text came back later
    version(3, "h2", "2026-11-24T14:02:11.480Z"),
    version(2, "h1", "2026-11-24T13:00:00.000Z"),
    version(1, "h0", "2026-11-24T12:00:00.000Z"),
  ];
  test("a write is the version it stored, the nearest in time when a text came back", () => {
    expect(revisionAt(versions, event())).toBe(3);
    expect(
      revisionAt(
        versions,
        event({ ts: "2026-11-24T13:00:00.010Z", detail: { hash: "h1" } }),
      ),
    ).toBe(2);
    expect(
      revisionAt(versions, event({ detail: { hash: "gone" } })),
    ).toBeNull();
  });
  test("anything else is the newest version at or before it", () => {
    expect(revisionAt(versions, event({ kind: "wait", detail: {} }))).toBe(3);
    expect(
      revisionAt(
        versions,
        event({ kind: "read", ts: "2026-11-24T11:00:00.000Z", detail: {} }),
      ),
    ).toBeNull();
  });
});

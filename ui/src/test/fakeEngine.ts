// A stand-in for the engine behind `fetch`: canned answers by method and path, and a log of what was asked.
import { vi } from "vitest";
import type {
  AgentProfile,
  AgentSeen,
  Backlink,
  Health,
  Mention,
  NoteLeases,
  NoteRendered,
  NoteSummary,
  NoteVersion,
  SearchResult,
  SyncStatus,
  VaultGraph,
} from "../api.ts";
import { type EventQuery, matches } from "../activity/filters.ts";
import type { VaultEvent } from "../event.ts";

export const HEALTH: Health = {
  version: "0.0.1",
  vault: "devVault",
  pid: 4242,
  started: "2026-12-06T10:00:00Z",
  listening: ["http://127.0.0.1:7341"],
  waiting: [],
  git_sync: false,
};

export const SYNC_OFF: SyncStatus = { enabled: false };

type Answer = { status: number; body: unknown } | "network-error";

export interface FakeEngine {
  signedIn: boolean;
  token: string;
  health: Answer;
  sync: Answer;
  events: VaultEvent[] | "network-error"; // newest first, as `GET /events` lists them
  agents: AgentSeen[];
  profiles: AgentProfile[];
  graph: VaultGraph | "network-error"; // what GET /graph answers: an empty vault unless set
  graphGate: Promise<void> | null; // when set, GET /graph answers only once it resolves (with `graph` as it is then)
  graphAsked: (string | null)[]; // each GET /graph's If-None-Match (null without one); it answers 304 when it matches
  summaries: Record<string, NoteSummary>; // GET /notes?path=…&tier=summary, by path (else 404)
  notes: Record<string, NoteRendered>; // GET /notes?path=…&tier=full&render=1, by path (else 404)
  leases: Record<string, NoteLeases>; // GET /leases?note=…, by path (else none held, none waiting)
  versions: Record<string, NoteVersion[]>; // GET /versions/{note}, by path, newest first (else none)
  backlinks: Record<string, { linked: Backlink[]; unlinked: Mention[] }>; // GET /notes/{note}/backlinks (else none)
  calls: string[];
  behindMs: number; // how far the engine's clock is behind the browser's, as its Date header shows
  signOut: Answer | null; // what DELETE /session answers instead of signing out, when set
  search: (params: URLSearchParams) => Answer; // GET /search (Task 3f): no results unless set
}

export function fakeEngine(signedIn = false): FakeEngine {
  const engine: FakeEngine = {
    signedIn,
    token: "prae_test",
    health: { status: 200, body: HEALTH },
    sync: { status: 200, body: SYNC_OFF },
    events: [],
    agents: [],
    profiles: [],
    graph: { nodes: [], edges: [] },
    graphGate: null,
    graphAsked: [],
    summaries: {},
    notes: {},
    leases: {},
    versions: {},
    backlinks: {},
    calls: [],
    behindMs: 0,
    signOut: null,
    search: () => ({
      status: 200,
      body: { results: [], printed: "No results." },
    }),
  };
  const reply = (answer: Answer): Response => {
    if (answer === "network-error") throw new TypeError("Failed to fetch");
    const date = new Date(Date.now() - engine.behindMs).toUTCString();
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { Date: date },
    });
  };
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    engine.calls.push(`${method} ${input}`);
    const unauthorized = {
      status: 401,
      body: { error: "unauthorized", message: "Sign in." },
    };
    switch (`${method} ${input}`) {
      case "GET /session":
        return Promise.resolve(
          reply({
            status: 200,
            body: { signed_in: engine.signedIn, expires: null },
          }),
        );
      case "POST /session": {
        const { token } = JSON.parse(init?.body as string) as { token: string };
        if (token !== engine.token) return Promise.resolve(reply(unauthorized));
        engine.signedIn = true;
        return Promise.resolve(
          reply({
            status: 201,
            body: { signed_in: true, expires: "2027-01-05T10:00:00Z" },
          }),
        );
      }
      case "DELETE /session":
        if (engine.signOut !== null)
          return Promise.resolve(reply(engine.signOut));
        engine.signedIn = false;
        return Promise.resolve(
          reply({ status: 200, body: { signed_in: false, expires: null } }),
        );
      case "GET /health":
        return Promise.resolve(
          engine.signedIn ? reply(engine.health) : reply(unauthorized),
        );
      case "GET /leases": {
        // every lease and waiter (Task 3g's agent pages): the notes' put together
        if (!engine.signedIn) return Promise.resolve(reply(unauthorized));
        const all = Object.values(engine.leases);
        return Promise.resolve(
          reply({
            status: 200,
            body: {
              leases: all.flatMap((l) => l.leases),
              waiting: all.flatMap((l) => l.waiting),
            },
          }),
        );
      }
      case "GET /sync":
        return Promise.resolve(
          engine.signedIn ? reply(engine.sync) : reply(unauthorized),
        );
      case "GET /agents":
        return Promise.resolve(
          engine.signedIn
            ? reply({
                status: 200,
                body: { agents: engine.agents, profiles: engine.profiles },
              })
            : reply(unauthorized),
        );
      case "GET /graph":
        if (!engine.signedIn) return Promise.resolve(reply(unauthorized));
        {
          const asked = new Headers(init?.headers).get("If-None-Match");
          engine.graphAsked.push(asked);
          const answer = () => {
            if (engine.graph === "network-error") return reply(engine.graph);
            const text = JSON.stringify(engine.graph);
            let hash = 7;
            for (let i = 0; i < text.length; i += 1)
              hash = (hash * 31 + text.charCodeAt(i)) | 0;
            const tag = `"${String(text.length)}-${String(hash)}"`;
            const headers = {
              Date: new Date(Date.now() - engine.behindMs).toUTCString(),
              ETag: tag,
            };
            if (asked === tag)
              return new Response(null, { status: 304, headers });
            return new Response(text, { status: 200, headers });
          };
          return engine.graphGate === null
            ? Promise.resolve(answer())
            : engine.graphGate.then(answer);
        }
      default:
        if (
          method === "GET" &&
          (input.startsWith("/notes?") || input.startsWith("/leases?"))
        ) {
          if (!engine.signedIn) return Promise.resolve(reply(unauthorized));
          const params = new URLSearchParams(
            input.slice(input.indexOf("?") + 1),
          );
          if (input.startsWith("/leases?")) {
            const held = engine.leases[params.get("note") ?? ""] ?? {
              leases: [],
              waiting: [],
            };
            return Promise.resolve(reply({ status: 200, body: held }));
          }
          const summary =
            params.get("tier") === "full" && params.get("render") === "1"
              ? engine.notes[params.get("path") ?? ""]
              : params.get("tier") === "summary"
                ? engine.summaries[params.get("path") ?? ""]
                : undefined;
          if (summary === undefined) {
            return Promise.resolve(
              reply({
                status: 404,
                body: { error: "not_found", message: "No note matches." },
              }),
            );
          }
          return Promise.resolve(reply({ status: 200, body: summary }));
        }
        if (
          method === "GET" &&
          (input.startsWith("/versions/") ||
            /^\/notes\/[^?/]+\/backlinks/.test(input))
        ) {
          if (!engine.signedIn) return Promise.resolve(reply(unauthorized));
          const [route, search = ""] = input.split("?");
          const path = decodeURIComponent((route ?? "").split("/")[2] ?? "");
          if (input.startsWith("/versions/")) {
            return Promise.resolve(
              reply({
                status: 200,
                body: { note: path, versions: engine.versions[path] ?? [] },
              }),
            );
          }
          const found = engine.backlinks[path] ?? { linked: [], unlinked: [] };
          const unlinked =
            new URLSearchParams(search).get("unlinked") === "1"
              ? found.unlinked
              : [];
          return Promise.resolve(
            reply({
              status: 200,
              body: { note: path, linked: found.linked, unlinked },
            }),
          );
        }
        if (method === "GET" && input.startsWith("/search?")) {
          if (!engine.signedIn) return Promise.resolve(reply(unauthorized));
          return Promise.resolve(
            reply(
              engine.search(
                new URLSearchParams(input.slice("/search?".length)),
              ),
            ),
          );
        }
        if (method === "GET" && input.startsWith("/events?")) {
          // the listing with its filters (Task 3g), by the engine's rule as the UI keeps it (activity/filters.ts)
          if (!engine.signedIn) return Promise.resolve(reply(unauthorized));
          const params = new URLSearchParams(input.slice("/events?".length));
          const events = engine.events;
          if (events === "network-error") return Promise.resolve(reply(events));
          const before = params.get("before");
          const query: EventQuery = {
            agent: params.get("agent") ?? undefined,
            note: params.get("note") ?? undefined,
            kind: params.get("kind") ?? undefined,
            since: params.get("since") ?? undefined,
            until: params.get("until") ?? undefined,
            before: before === null ? undefined : Number(before),
          };
          const limit = Number(params.get("limit") ?? "50");
          const found = events
            .filter((event) => matches(event, query))
            .slice(0, limit);
          return Promise.resolve(
            reply({ status: 200, body: { events: found } }),
          );
        }
        return Promise.resolve(
          reply({
            status: 404,
            body: { error: "not_found", message: "No such endpoint." },
          }),
        );
    }
  });
  return engine;
}

/** A profile as `GET /agents` gives it: only `name` is needed, the rest is null unless given. */
export function agentProfile(
  name: string,
  fields: Partial<AgentProfile> = {},
): AgentProfile {
  return {
    name,
    path: `Agents/${name}.md`,
    role: null,
    title: null,
    summary: null,
    status: null,
    active: true,
    color: null,
    avatar: null,
    avatar_version: null,
    reports_to: null,
    ...fields,
  };
}

/** A note as the reading view reads it: `text` as given, its outline from its headings, links resolved as given. */
export function renderedNote(
  path: string,
  text: string,
  resolved: Record<string, string | null> = {},
): NoteRendered {
  const outline = text
    .split("\n")
    .map((line, i) => ({ line: i + 1, match: /^(#{1,6})\s+(.*)$/.exec(line) }))
    .filter((row) => row.match !== null)
    .map(({ line, match }) => ({
      heading: match?.[2] ?? "",
      level: match?.[1]?.length ?? 1,
      line,
      tokens: 10,
    }));
  return {
    note: path,
    hash: `h-${String(text.length)}`,
    tokens: 100,
    text,
    tier: "full",
    properties: {},
    outline,
    resolved,
    lease: null,
  };
}

/** A search result as `GET /search?why=1` gives it: a bullet of `note` unless given otherwise. */
export function searchResult(
  note: string,
  text: string,
  fields: Partial<SearchResult> = {},
): SearchResult {
  return {
    unit: "bullet",
    note,
    section: "",
    line: 1,
    block: null,
    score: 1,
    tokens: 10,
    text,
    match: [],
    ...fields,
  };
}

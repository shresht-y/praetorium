// A stand-in for the engine, for the UI's browser tests: plain Node, no Python. It serves the built UI (`ui_dist`)
// under /app/ and answers what the UI asks for (docs/http-api.md): signing in and out with a cookie, /health,
// /sync, /graph (the real engine's answer for eval/vault, e2e/fixtures/graph.json, made by
// tools/record_events/record_graph.py, which records each note's summary tier for /notes beside it), /leases (from the
// events played so far), /agents (with the profiles in e2e/fixtures/profiles.json), /files (their
// avatars), /versions (the notes the events played so far wrote), /notes/{note}/backlinks (recorded beside the
// graph: e2e/fixtures/backlinks.json), /search (the same recorder's search.json, Task 3f) and /events, the last as a list or as an event stream. The events are a
// recording of the real engine's stream (e2e/fixtures/events.json, made by tools/record_events/record_events.py),
// replayed as if they were happening now: new `seq` and `ts`, at the recorded pace.
//
//   node e2e/fake-engine.ts [--port 4719] [--speed 1]
//
// `POST /__fake/reset` signs everyone out, clears the events and starts the replay again: each test starts there
// (`?play=0`: without the replay).
// `POST /__fake/replay` plays the recording once more on top, sessions and streams kept, its events numbered on from
// the last: a test that needs the scene from its start, once the screen is up, asks for it.
// `POST /__fake/graph` (a `/graph` answer) changes the vault's graph until the next reset, and `POST /__fake/event`
// (an event's fields; the rest filled in) records one event now: a test plays a write with the two.
// `POST /__fake/note` (`{path, text}`) serves a note with that text in the reading view until the next reset: a test
// shows the real renderer something the fixture vaults shouldn't hold (hostile diagrams, Task 3e audit L6).
// `POST /__fake/burst` (`{rate, events}`) plays those events at `rate` a second, paced here rather than by the test:
// the performance test's load. A reset stops it.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { type EventQuery, matches } from "../src/activity/filters.ts";
import type { VaultEvent } from "../src/event.ts";
import type { AgentProfile, VaultGraph } from "../src/api.ts";
import { GRAPH_KINDS } from "../src/graph/kinds.ts";
import { presence } from "../src/presence.ts";
import { profileFor } from "../src/profiles.ts";
import { FAKE_PORT, FAKE_TOKEN, FAKE_VAULT } from "./constants.ts";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: String(FAKE_PORT) },
    speed: { type: "string", default: "1" },
  },
});
const PORT = Number(values.port);
const SPEED = Number(values.speed);
const LEAD_MS = 500; // the first recorded event comes this long after a reset
const COOKIE = `praetorium_session_${String(PORT)}`; // per port, as the engine names it (audit M1)
// the engine's own policy (server.UI_CSP; tests/test_ui_fixtures.py keeps the two equal), so the browser tests run
// the bundle under what protects it in use (audit L4)
const ENGINE_HEADERS = JSON.parse(
  readFileSync(join(import.meta.dirname, "fixtures", "csp.json"), "utf-8"),
) as {
  content_security_policy: string;
  file_headers: Record<string, string>; // server.FILE_HEADERS, kept equal the same way (audit 3b L6)
};
const CSP = ENGINE_HEADERS.content_security_policy;
const UI_DIST = resolve(
  import.meta.dirname,
  "..",
  "..",
  "src",
  "praetorium",
  "ui_dist",
);
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

const fixtures = JSON.parse(
  readFileSync(join(import.meta.dirname, "fixtures", "profiles.json"), "utf-8"),
) as {
  profiles: AgentProfile[];
  files: Record<string, string>; // vault path -> fixture file
};
const recordedGraph = JSON.parse(
  readFileSync(join(import.meta.dirname, "fixtures", "graph.json"), "utf-8"),
) as VaultGraph;
// each note's summary tier, recorded with the graph (tools/record_events/record_graph.py): what the side panel shows
const summaries = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "fixtures", "summaries.json"),
    "utf-8",
  ),
) as Record<string, unknown>;
// and each note as the reading view reads it (full, with render; Task 3e)
const notes = JSON.parse(
  readFileSync(join(import.meta.dirname, "fixtures", "notes.json"), "utf-8"),
) as Record<string, unknown>;
// and the render fixture vault's notes (tests/fixtures/render, recorded beside the rendering tests), opened by their
// URLs: code blocks, embeds and an image for the browser tests. They aren't in the graph, so the tree doesn't list them
const RENDER_VAULT = join(
  import.meta.dirname,
  "..",
  "..",
  "tests",
  "fixtures",
  "render",
);
const renderNotes = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "..", "src", "notes", "fixtures", "render.json"),
    "utf-8",
  ),
) as Record<string, unknown>;
// and the search screen's searches, as the engine answered them (Task 3f; the same recorder)
const searches = JSON.parse(
  readFileSync(join(import.meta.dirname, "fixtures", "search.json"), "utf-8"),
) as Record<string, { status: number; body: unknown }>;
// and each note's backlinks, linked and unlinked (the reading view's right column; the same recorder)
const backlinks = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "fixtures", "backlinks.json"),
    "utf-8",
  ),
) as Record<string, { linked: unknown[]; unlinked: unknown[] }>;
// the engine's headers for a vault file (docs/http-api.md, "Vault files")
const FILE_HEADERS = ENGINE_HEADERS.file_headers;

interface Recorded {
  at_ms: number;
  event: VaultEvent;
}
const recording = (
  JSON.parse(
    readFileSync(join(import.meta.dirname, "fixtures", "events.json"), "utf-8"),
  ) as { events: Recorded[] }
).events;

interface Stream {
  res: ServerResponse;
  session: string;
}

const state = {
  sessions: new Set<string>(),
  events: [] as VaultEvent[], // oldest first
  streams: new Set<Stream>(),
  timers: [] as NodeJS.Timeout[],
  graph: recordedGraph, // what GET /graph answers: the recording's, until a test sets another
  notes: new Map<string, unknown>(), // what POST /__fake/note set: a note's full tier, until the next reset
};

function play(): void {
  state.timers.push(
    ...recording.map(({ at_ms, event }) =>
      setTimeout(
        () => {
          happen(event);
        },
        LEAD_MS + at_ms / SPEED,
      ),
    ),
  );
}

function reset(replay = true): void {
  for (const timer of state.timers) clearTimeout(timer);
  for (const stream of state.streams) stream.res.end();
  state.sessions.clear();
  state.events = [];
  state.streams.clear();
  state.timers = [];
  state.graph = recordedGraph;
  state.notes.clear();
  if (replay) play();
}

function happen(recorded: VaultEvent): void {
  const event = {
    ...recorded,
    seq: state.events.length + 1,
    ts: new Date().toISOString(),
  };
  state.events.push(event);
  for (const stream of state.streams) send(stream.res, event);
}

function send(res: ServerResponse, event: VaultEvent): void {
  res.write(`id: ${String(event.seq)}\ndata: ${JSON.stringify(event)}\n\n`);
}

/** `GET /leases?note=` as the events so far tell it: a `lease` holds until its `release` or `expire`, and a
 * `wait` queues its writer until one with an `outcome` ends it. */
/** The leases held and waited for on a note, or on every note (`GET /leases` without one, Task 3g). */
function leasesOn(note: string | null): {
  leases: object[];
  waiting: object[];
} {
  const held = new Map<string, VaultEvent>();
  const waiting = new Map<string, { ticket: number; event: VaultEvent }>();
  for (const event of state.events) {
    if (event.note === null || (note !== null && event.note !== note)) continue;
    const who = `${event.agent}/${event.session}/${event.note}`;
    if (event.kind === "lease") held.set(who, event);
    if (event.kind === "release" || event.kind === "expire") held.delete(who);
    if (event.kind === "wait" && "outcome" in event.detail) waiting.delete(who);
    else if (event.kind === "wait" && !waiting.has(who))
      waiting.set(who, { ticket: event.seq, event });
  }
  const scope = (event: VaultEvent) =>
    typeof event.detail.scope === "string"
      ? event.detail.scope
      : (event.note ?? "");
  return {
    leases: [...held.values()].map((event) => ({
      lease: `lease-${String(event.seq)}`,
      note: event.note,
      scope: scope(event),
      section: event.section,
      block: null,
      agent: event.agent,
      role: event.role,
      session: event.session,
      since: event.ts,
      expires: new Date(Date.parse(event.ts) + 10 * 60_000).toISOString(),
    })),
    waiting: [...waiting.values()].map(({ ticket, event }) => ({
      ticket,
      note: event.note,
      scope: scope(event),
      agent: event.agent,
      session: event.session,
      since: event.ts,
    })),
  };
}

function json(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function sessionOf(req: IncomingMessage): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === COOKIE) {
      const secret = rest.join("=");
      return state.sessions.has(secret) ? secret : null;
    }
  }
  return null;
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf-8")) as unknown;
  } catch {
    return null;
  }
}

function serveUi(res: ServerResponse, path: string): void {
  const rest = decodeURIComponent(path.replace(/^\/app\/?/, ""));
  let file = resolve(UI_DIST, rest);
  // as the engine does: a path that isn't a built file is a screen's path (`/app/notes/Knowledge/Git.md`), and the page
  // routes it; only a missing asset is 404
  if (
    !file.startsWith(UI_DIST + sep) ||
    rest === "" ||
    !existsSync(file) ||
    !statSync(file).isFile()
  ) {
    if (rest.startsWith("assets/")) {
      json(res, 404, { error: "not_found", message: "No such file." });
      return;
    }
    file = join(UI_DIST, "index.html"); // the app's own routes
  }
  try {
    const data = readFileSync(file);
    const page =
      extname(file) === ".html"
        ? { "Content-Security-Policy": CSP, "X-Frame-Options": "DENY" }
        : {};
    res.writeHead(200, {
      "Content-Type":
        CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      ...page,
    });
    res.end(data);
  } catch {
    json(res, 404, { error: "not_found", message: "No such file." });
  }
}

function agents(): unknown[] {
  const latest = new Map<string, VaultEvent>();
  for (const event of state.events) latest.set(event.agent, event);
  const now = Date.now();
  return [...latest.values()].reverse().map((e) => ({
    agent: e.agent,
    role: e.role,
    session: e.session,
    state: presence(e.kind, e.detail, (now - Date.parse(e.ts)) / 1000),
    kind: e.kind,
    note: e.note,
    section: e.section,
    ts: e.ts,
    ...(() => {
      const match = profileFor(fixtures.profiles, e.agent, e.role);
      return {
        profile: match?.profile.name ?? null,
        profile_by: match?.by ?? null,
      };
    })(),
  }));
}

function serveFile(res: ServerResponse, path: string): void {
  const vaultPath = decodeURIComponent(path.replace(/^\/files\//, ""));
  if (vaultPath === "Diagram.svg") {
    res.writeHead(200, {
      "Content-Type": CONTENT_TYPES[".svg"] ?? "image/svg+xml",
      ...FILE_HEADERS,
    });
    res.end(readFileSync(join(RENDER_VAULT, vaultPath)));
    return;
  }
  const fixture = fixtures.files[vaultPath];
  if (fixture === undefined) {
    json(res, 404, {
      error: "not_found",
      message: "No such image in the vault (/files serves images only).",
    });
    return;
  }
  res.writeHead(200, {
    "Content-Type":
      CONTENT_TYPES[extname(fixture)] ?? "application/octet-stream",
    ...FILE_HEADERS,
  });
  res.end(readFileSync(join(import.meta.dirname, "fixtures", fixture)));
}

function stream(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  session: string,
): void {
  const resume =
    req.headers["last-event-id"] ?? url.searchParams.get("last_id");
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.write("retry: 2000\n\n");
  if (typeof resume === "string" && resume !== "") {
    for (const event of state.events.filter((e) => e.seq > Number(resume)))
      send(res, event);
  }
  const entry = { res, session };
  state.streams.add(entry);
  req.on("close", () => state.streams.delete(entry));
}

const UNAUTHORIZED = {
  error: "unauthorized",
  message: "Sign in with a token.",
};

const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? "/", "http://fake");
    const route = `${req.method ?? "GET"} ${url.pathname}`;
    if (url.pathname === "/") {
      res.writeHead(302, { Location: "/app/" });
      res.end();
      return;
    }
    if (url.pathname === "/app" || url.pathname.startsWith("/app/")) {
      serveUi(res, url.pathname);
      return;
    }
    if (route === "POST /__fake/reset") {
      reset(url.searchParams.get("play") !== "0"); // ?play=0: a quiet engine, until /__fake/replay
      json(res, 200, { reset: true });
      return;
    }
    if (route === "POST /__fake/replay") {
      play();
      json(res, 200, { replay: true });
      return;
    }
    if (route === "POST /__fake/burst") {
      void body(req).then((sent) => {
        const { rate, events } = (sent ?? {}) as {
          rate?: unknown;
          events?: unknown;
        };
        if (typeof rate !== "number" || rate <= 0 || !Array.isArray(events)) {
          json(res, 400, { error: "bad_request" });
          return;
        }
        const blank = {
          v: 1,
          seq: 0,
          ts: "",
          agent: "guest",
          role: "",
          session: "",
          kind: "read",
          note: null,
        };
        events.forEach((fields: Partial<VaultEvent>, i) => {
          state.timers.push(
            setTimeout(
              () => {
                happen({ ...blank, section: null, detail: {}, ...fields });
              },
              (i * 1000) / rate,
            ),
          );
        });
        json(res, 200, { burst: events.length });
      });
      return;
    }
    if (route === "POST /__fake/note") {
      void body(req).then((sent) => {
        const { path, text } = (sent ?? {}) as {
          path?: unknown;
          text?: unknown;
        };
        if (typeof path !== "string" || typeof text !== "string") {
          json(res, 400, { error: "bad_request" });
          return;
        }
        const hash = createHash("sha256")
          .update(text)
          .digest("hex")
          .slice(0, 12);
        state.notes.set(path, {
          note: path,
          hash,
          tokens: Math.ceil(text.length / 4),
          text,
          properties: {},
          outline: [],
          resolved: {},
          tier: "full",
          lease: null,
        });
        json(res, 200, { note: path });
      });
      return;
    }
    if (route === "POST /__fake/graph" || route === "POST /__fake/event") {
      void body(req).then((sent) => {
        if (sent === null || typeof sent !== "object") {
          json(res, 400, { error: "bad_request" });
        } else if (route === "POST /__fake/graph") {
          state.graph = sent as VaultGraph;
          json(res, 200, { graph: true });
        } else {
          const blank = {
            v: 1,
            seq: 0,
            ts: "",
            agent: "guest",
            role: "",
            session: "",
            kind: "read",
            note: null,
          };
          happen({
            ...blank,
            section: null,
            detail: {},
            ...(sent as Partial<VaultEvent>),
          });
          json(res, 200, { event: true });
        }
      });
      return;
    }
    const session = sessionOf(req);
    switch (route) {
      case "GET /session":
        json(res, 200, { signed_in: session !== null, expires: null });
        return;
      case "POST /session": {
        const sent = (await body(req)) as { token?: unknown } | null;
        if (sent?.token !== FAKE_TOKEN) {
          json(res, 401, UNAUTHORIZED);
          return;
        }
        const secret = randomBytes(24).toString("base64url");
        state.sessions.add(secret);
        const cookie = `${COOKIE}=${secret}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`;
        json(
          res,
          201,
          { signed_in: true, expires: null },
          { "Set-Cookie": cookie },
        );
        return;
      }
      case "DELETE /session":
        if (session !== null) {
          state.sessions.delete(session);
          for (const s of state.streams) if (s.session === session) s.res.end(); // as the engine: the stream ends
        }
        json(
          res,
          200,
          { signed_in: false, expires: null },
          {
            "Set-Cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`,
          },
        );
        return;
    }
    if (session === null) {
      json(res, 401, UNAUTHORIZED);
      return;
    }
    switch (route) {
      case "GET /health":
        json(res, 200, {
          version: "0.0.0-fake",
          vault: FAKE_VAULT,
          pid: process.pid,
          started: new Date().toISOString(),
          listening: [`http://127.0.0.1:${String(PORT)}`],
          waiting: [],
          git_sync: false,
          // link-outs (Task 3g), to pages on the fake engine itself: the log's detail panel links to them
          links: [
            {
              name: "run",
              template: `http://127.0.0.1:${String(PORT)}/runs/{session}?agent={agent}`,
            },
            {
              name: "grafana",
              template: `http://127.0.0.1:${String(PORT)}/grafana?from={from}&to={to}`,
            },
          ],
        });
        return;
      case "GET /sync":
        json(res, 200, { enabled: false });
        return;
      case "GET /agents":
        json(res, 200, { agents: agents(), profiles: fixtures.profiles });
        return;
      case "GET /graph": {
        // as the engine: an ETag from the body, and a bodiless 304 when If-None-Match names it (audit M3)
        const text = JSON.stringify(state.graph);
        const tag = `"${createHash("sha256").update(text).digest("hex").slice(0, 32)}"`;
        const asked = (req.headers["if-none-match"] ?? "")
          .split(",")
          .map((t) => t.trim());
        if (asked.includes(tag)) {
          res.writeHead(304, { "Cache-Control": "no-store", ETag: tag });
          res.end();
        } else {
          json(res, 200, state.graph, { ETag: tag });
        }
        return;
      }
      case "GET /notes": {
        const path = url.searchParams.get("path") ?? "";
        const tier = url.searchParams.get("tier");
        const answer =
          tier === "summary"
            ? summaries[path]
            : tier === "full" && url.searchParams.get("render") === "1"
              ? (state.notes.get(path) ?? notes[path] ?? renderNotes[path])
              : undefined;
        if (answer === undefined) {
          json(res, 404, { error: "not_found", message: "No note matches." });
        } else {
          json(res, 200, answer);
        }
        return;
      }
      case "GET /leases":
        json(res, 200, leasesOn(url.searchParams.get("note")));
        return;
      case "GET /events":
        if (req.headers.accept?.includes("text/event-stream")) {
          stream(req, res, url, session);
        } else {
          // the listing with its filters (Task 3g), by the engine's rule as the UI keeps it (activity/filters.ts)
          const q = (name: string) => url.searchParams.get(name) ?? undefined;
          const before = q("before");
          const query: EventQuery = {
            agent: q("agent"),
            note: q("note"),
            kind: q("kind"),
            since: q("since"),
            until: q("until"),
            before: before === undefined ? undefined : Number(before),
          };
          const limit = Number(q("limit") ?? "50");
          json(res, 200, {
            events: [...state.events]
              .reverse()
              .filter((event) => matches(event, query))
              .slice(0, limit),
          });
        }
        return;
      default:
        if (req.method === "GET" && url.pathname.startsWith("/versions/")) {
          // the note's versions, as the events played so far wrote it: newest first
          const path = decodeURIComponent(
            url.pathname.slice("/versions/".length),
          );
          const versions = state.events
            .filter(
              (event) => event.note === path && GRAPH_KINDS.has(event.kind),
            )
            .reverse()
            .map((event) => ({
              seq: event.seq,
              ts: event.ts,
              op: event.kind,
              hash:
                typeof event.detail.hash === "string"
                  ? event.detail.hash
                  : `h${String(event.seq)}`, // as the engine: the write's own hash
              parent: null,
              agent: event.agent,
              role: event.role,
              session: event.session,
              review: false,
              path,
            }))
            .map((version, i, all) => ({
              ...version,
              revision: all.length - i,
            })); // 1-based, oldest first
          json(res, 200, { note: path, versions });
          return;
        }
        if (
          req.method === "GET" &&
          /^\/notes\/[^/]+\/backlinks$/.test(url.pathname)
        ) {
          const path = decodeURIComponent(url.pathname.split("/")[2] ?? "");
          const found = backlinks[path] ?? { linked: [], unlinked: [] };
          const unlinked =
            url.searchParams.get("unlinked") === "1" ? found.unlinked : [];
          json(res, 200, { note: path, linked: found.linked, unlinked });
          return;
        }
        if (req.method === "GET" && url.pathname === "/search") {
          // recorded by the engine itself, keyed by the request's parameters, sorted (record_graph.search_key)
          const key = JSON.stringify(
            [...url.searchParams.entries()].sort(([a], [b]) =>
              a.localeCompare(b),
            ),
          );
          const answer = searches[key];
          if (answer === undefined)
            json(res, 404, {
              error: "not_found",
              message: `No search recorded for ${key}.`,
            });
          else json(res, answer.status, answer.body);
          return;
        }
        if (req.method === "GET" && url.pathname.startsWith("/files/")) {
          serveFile(res, url.pathname);
          return;
        }
        json(res, 404, {
          error: "not_found",
          message: "The fake engine doesn't answer that.",
        });
    }
  })();
});

reset();
server.listen(PORT, "127.0.0.1", () => {
  console.log(
    `fake engine: ${String(recording.length)} recorded events, on http://127.0.0.1:${String(PORT)}/app/`,
  );
});

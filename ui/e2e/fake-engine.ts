// A stand-in for the engine, for the UI's browser tests: plain Node, no Python. It serves the built UI (`ui_dist`)
// under /app/ and answers what the UI asks for (docs/http-api.md): signing in and out with a cookie, /health,
// /sync, /agents (with the profiles in e2e/fixtures/profiles.json), /files (their avatars) and /events, the last as
// a list or as an event stream. The events are a recording of the real
// engine's stream (e2e/fixtures/events.json, made by tools/record_events/record_events.py), replayed as if they
// were happening now: new `seq` and `ts`, at the recorded pace.
//
//   node e2e/fake-engine.ts [--port 4719] [--speed 1]
//
// `POST /__fake/reset` signs everyone out, clears the events and starts the replay again: each test starts there.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import type { VaultEvent } from "../src/event.ts";
import type { AgentProfile } from "../src/api.ts";
import { presence } from "../src/presence.ts";
import { profileFor } from "../src/profiles.ts";
import { FAKE_PORT, FAKE_TOKEN, FAKE_VAULT } from "./constants.ts";

const { values } = parseArgs({ options: { port: { type: "string", default: String(FAKE_PORT) }, speed: { type: "string", default: "1" } } });
const PORT = Number(values.port);
const SPEED = Number(values.speed);
const LEAD_MS = 500; // the first recorded event comes this long after a reset
const COOKIE = `praetorium_session_${String(PORT)}`; // per port, as the engine names it (audit M1)
// the engine's own policy (server.UI_CSP; tests/test_ui_fixtures.py keeps the two equal), so the browser tests run
// the bundle under what protects it in use (audit L4)
const ENGINE_HEADERS = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "csp.json"), "utf-8")) as {
  content_security_policy: string;
  file_headers: Record<string, string>; // server.FILE_HEADERS, kept equal the same way (audit 3b L6)
};
const CSP = ENGINE_HEADERS.content_security_policy;
const UI_DIST = resolve(import.meta.dirname, "..", "..", "src", "praetorium", "ui_dist");
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

const fixtures = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "profiles.json"), "utf-8")) as {
  profiles: AgentProfile[];
  files: Record<string, string>; // vault path -> fixture file
};
// the engine's headers for a vault file (docs/http-api.md, "Vault files")
const FILE_HEADERS = ENGINE_HEADERS.file_headers;

interface Recorded {
  at_ms: number;
  event: VaultEvent;
}
const recording = (
  JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "events.json"), "utf-8")) as { events: Recorded[] }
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
};

function reset(): void {
  for (const timer of state.timers) clearTimeout(timer);
  for (const stream of state.streams) stream.res.end();
  state.sessions.clear();
  state.events = [];
  state.streams.clear();
  state.timers = recording.map(({ at_ms, event }) =>
    setTimeout(
      () => {
        happen(event);
      },
      LEAD_MS + at_ms / SPEED,
    ),
  );
}

function happen(recorded: VaultEvent): void {
  const event = { ...recorded, seq: state.events.length + 1, ts: new Date().toISOString() };
  state.events.push(event);
  for (const stream of state.streams) send(stream.res, event);
}

function send(res: ServerResponse, event: VaultEvent): void {
  res.write(`id: ${String(event.seq)}\ndata: ${JSON.stringify(event)}\n\n`);
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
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
  if (!file.startsWith(UI_DIST + sep) || rest === "" || extname(rest) === "") {
    if (rest.startsWith("assets/")) {
      json(res, 404, { error: "not_found", message: "No such file." });
      return;
    }
    file = join(UI_DIST, "index.html"); // the app's own routes
  }
  try {
    const data = readFileSync(file);
    const page = extname(file) === ".html" ? { "Content-Security-Policy": CSP, "X-Frame-Options": "DENY" } : {};
    res.writeHead(200, {
      "Content-Type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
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
      return { profile: match?.profile.name ?? null, profile_by: match?.by ?? null };
    })(),
  }));
}

function serveFile(res: ServerResponse, path: string): void {
  const fixture = fixtures.files[decodeURIComponent(path.replace(/^\/files\//, ""))];
  if (fixture === undefined) {
    json(res, 404, { error: "not_found", message: "No such image in the vault (/files serves images only)." });
    return;
  }
  res.writeHead(200, { "Content-Type": CONTENT_TYPES[extname(fixture)] ?? "application/octet-stream", ...FILE_HEADERS });
  res.end(readFileSync(join(import.meta.dirname, "fixtures", fixture)));
}

function stream(req: IncomingMessage, res: ServerResponse, url: URL, session: string): void {
  const resume = req.headers["last-event-id"] ?? url.searchParams.get("last_id");
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
  res.write("retry: 2000\n\n");
  if (typeof resume === "string" && resume !== "") {
    for (const event of state.events.filter((e) => e.seq > Number(resume))) send(res, event);
  }
  const entry = { res, session };
  state.streams.add(entry);
  req.on("close", () => state.streams.delete(entry));
}

const UNAUTHORIZED = { error: "unauthorized", message: "Sign in with a token." };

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
      reset();
      json(res, 200, { reset: true });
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
        json(res, 201, { signed_in: true, expires: null }, { "Set-Cookie": cookie });
        return;
      }
      case "DELETE /session":
        if (session !== null) {
          state.sessions.delete(session);
          for (const s of state.streams) if (s.session === session) s.res.end(); // as the engine: the stream ends
        }
        json(res, 200, { signed_in: false, expires: null }, { "Set-Cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict` });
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
        });
        return;
      case "GET /sync":
        json(res, 200, { enabled: false });
        return;
      case "GET /agents":
        json(res, 200, { agents: agents(), profiles: fixtures.profiles });
        return;
      case "GET /events":
        if (req.headers.accept?.includes("text/event-stream")) {
          stream(req, res, url, session);
        } else {
          const limit = Number(url.searchParams.get("limit") ?? "50");
          json(res, 200, { events: [...state.events].reverse().slice(0, limit) });
        }
        return;
      default:
        if (req.method === "GET" && url.pathname.startsWith("/files/")) {
          serveFile(res, url.pathname);
          return;
        }
        json(res, 404, { error: "not_found", message: "The fake engine doesn't answer that." });
    }
  })();
});

reset();
server.listen(PORT, "127.0.0.1", () => {
  console.log(`fake engine: ${String(recording.length)} recorded events, on http://127.0.0.1:${String(PORT)}/app/`);
});

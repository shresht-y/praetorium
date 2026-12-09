// The engine's HTTP API, as the browser uses it (docs/http-api.md). The page and the API share an origin, so the
// sign-in cookie goes with every request; it opens reads only, and the UI makes none of the writes in Phase 3.
import type { VaultEvent } from "./event.ts";

/** The engine said 401: not signed in, or the session ended (signed out, expired, its token revoked). */
export class SignedOut extends Error {
  constructor() {
    super("Not signed in");
    this.name = "SignedOut";
  }
}

/** The engine couldn't be reached, or answered with an error other than 401. */
export class EngineError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null) {
    super(message);
    this.name = "EngineError";
    this.status = status;
  }
}

let skewMs = 0;

/** How far the browser's clock runs ahead of the engine's, in milliseconds, from the `Date` header of the engine's
 * latest answer (0 until one comes). Presence reads it: an agent is idle 20 s after its last event in the engine's
 * time. The answers come at least every `STATUS_EVERY_MS`, so a clock corrected on either side is followed. (Not from
 * events' times: a replayed event is late, and would make idle agents look active; audit M2.) */
export function engineSkewMs(): number {
  return skewMs;
}

function noteClock(date: string | null, sent: number, received: number): void {
  const engine = Date.parse(date ?? "");
  if (!Number.isFinite(engine)) return;
  // the header holds whole seconds, rounded down: the engine's time was within that second when it answered
  skewMs = (sent + received) / 2 - (engine + 500);
}

async function request(method: string, path: string, body?: unknown): Promise<unknown> {
  let response: Response;
  const sent = Date.now();
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? null : JSON.stringify(body),
    });
  } catch {
    throw new EngineError("Can't reach the engine.", null);
  }
  noteClock(response.headers.get("Date"), sent, Date.now());
  if (response.status === 401) {
    throw new SignedOut();
  }
  const payload: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = (payload as { message?: unknown }).message;
    throw new EngineError(typeof message === "string" ? message : `HTTP ${String(response.status)}`, response.status);
  }
  return payload;
}

export interface Session {
  signed_in: boolean;
  expires: string | null;
}

export interface Health {
  version: string;
  vault: string;
  pid: number;
  started: string;
  listening: string[];
  waiting: string[];
  git_sync: boolean;
}

export interface SyncStep {
  outcome: string;
  ts: string;
}

export type SyncStatus =
  | { enabled: false }
  | {
      enabled: true;
      branch: string;
      remote: string;
      halted: { files: string[]; since: string } | null;
      last_commit: string | null;
      last_push: string | null;
      last: Partial<Record<"pull" | "commit" | "push", SyncStep>>;
    };

export interface AgentSeen {
  agent: string;
  role: string;
  session: string;
  state: "reading" | "editing" | "waiting" | "idle";
  kind: string;
  note: string | null;
  section: string | null;
  ts: string;
  profile: string | null; // the name of its profile (docs/http-api.md, "Agent profiles")
  profile_by: "name" | "role" | null; // how that profile was found
}

/** An agent's profile, a note with `type: agent` (usually `Agents/<Name>.md`), with the values the engine checked;
 * anything else is null. */
export interface AgentProfile {
  name: string;
  path: string;
  role: string | null;
  title: string | null;
  summary: string | null;
  status: string | null;
  active: boolean; // false for a retired profile: found by its name, not by its role
  color: string | null; // #rgb or #rrggbb
  avatar: string | null; // the vault path of an image GET /files serves
  avatar_version: string | null; // that image's version tag, so a replaced one gets a new URL
  reports_to: string | null; // another profile's name
}

export interface Agents {
  agents: AgentSeen[];
  profiles: AgentProfile[];
}

export const api = {
  session: () => request("GET", "/session") as Promise<Session>,
  signIn: (token: string) => request("POST", "/session", { token }) as Promise<Session>,
  signOut: () => request("DELETE", "/session") as Promise<Session>,
  health: () => request("GET", "/health") as Promise<Health>,
  sync: () => request("GET", "/sync") as Promise<SyncStatus>,
  events: (limit: number) => request("GET", `/events?limit=${String(limit)}`) as Promise<{ events: VaultEvent[] }>,
  agents: () => request("GET", "/agents") as Promise<Agents>,
};

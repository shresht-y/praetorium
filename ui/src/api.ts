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

async function request(method: string, path: string, body?: unknown): Promise<unknown> {
  let response: Response;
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
}

export const api = {
  session: () => request("GET", "/session") as Promise<Session>,
  signIn: (token: string) => request("POST", "/session", { token }) as Promise<Session>,
  signOut: () => request("DELETE", "/session") as Promise<Session>,
  health: () => request("GET", "/health") as Promise<Health>,
  sync: () => request("GET", "/sync") as Promise<SyncStatus>,
  events: (limit: number) => request("GET", `/events?limit=${String(limit)}`) as Promise<{ events: VaultEvent[] }>,
  agents: () => request("GET", "/agents") as Promise<{ agents: AgentSeen[] }>,
};

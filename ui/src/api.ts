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

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return {};
  }
}

interface RequestOptions {
  headers?: Record<string, string>;
  decode?: (text: string, response: Response) => unknown; // an answer's body (a 304's is empty) into its value
}

async function request(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<unknown> {
  let response: Response;
  const sent = Date.now();
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...options.headers },
      body: body === undefined ? null : JSON.stringify(body),
    });
  } catch {
    throw new EngineError("Can't reach the engine.", null);
  }
  noteClock(response.headers.get("Date"), sent, Date.now());
  if (response.status === 401) {
    lastGraph = null; // nothing of the vault outlives the session
    throw new SignedOut();
  }
  const text = await response.text().catch(() => "");
  if (!response.ok && response.status !== 304) {
    const message = (parseJson(text) as { message?: unknown }).message;
    throw new EngineError(typeof message === "string" ? message : `HTTP ${String(response.status)}`, response.status);
  }
  return (options.decode ?? parseJson)(text, response);
}

// The last `/graph` answer: its tag, its text and its value. The live graph asks again after every write, and most
// answers come back the same. The next request names the tag (`If-None-Match`): an unchanged graph is a bodiless 304
// (audit M3), and one that comes back whole but the same is handed back as the same object, unparsed. Either way the
// screen rebuilds nothing; at thousands of notes, parsing and rebuilding an unchanged graph cost dropped frames
// (Task 3c, increment 7). Kept in memory only, and dropped at sign-out (audit L8).
let lastGraph: { tag: string | null; text: string; graph: VaultGraph } | null = null;

function decodeGraph(text: string, response: Response): VaultGraph {
  const tag = response.headers.get("ETag");
  if (response.status === 304) {
    if (lastGraph === null) throw new EngineError("The graph came back unchanged, but none is kept.", 304);
    return lastGraph.graph;
  }
  if (lastGraph?.text === text) {
    lastGraph = { ...lastGraph, tag };
    return lastGraph.graph;
  }
  const graph = parseJson(text) as VaultGraph;
  lastGraph = { tag, text, graph };
  return graph;
}

function askGraph(): Promise<VaultGraph> {
  const tag = lastGraph?.tag ?? null;
  return request("GET", "/graph", undefined, {
    headers: tag === null ? {} : { "If-None-Match": tag },
    decode: decodeGraph,
  }) as Promise<VaultGraph>;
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

/** A note in the vault graph (`GET /graph`). */
export interface GraphNote {
  path: string;
  id: string | null;
  title: string;
  type: string | null;
  status: string | null;
  tokens: number;
  updated: string | null; // its `updated` property as written, usually YYYY-MM-DD
  tags: string[];
  aliases: string[]; // for the quick switcher (Task 3e)
}

/** A link target no note has (yet): a node of its own, as in Obsidian. */
export interface GraphUnresolved {
  path: null;
  target: string;
}

/** The links from one note to another (or to an unresolved target, `dest` null), `links` of them. */
export interface GraphEdge {
  src: string;
  dest: string | null;
  target: string;
  links: number;
}

export interface VaultGraph {
  nodes: (GraphNote | GraphUnresolved)[];
  edges: GraphEdge[];
}

/** A note's summary tier (`GET /notes?path=…&tier=summary`): its props and outline, not its text. */
export interface NoteSummary {
  note: string;
  hash: string;
  tokens: number;
  type: string | null;
  status: string | null;
  updated: string | null;
  summary: string | null;
  aliases: string[];
  links: string[];
  outline: { heading: string; level: number; line: number; tokens: number }[];
}

/** A heading of a note's outline, with its section's token cost (subsections included). */
export interface OutlineEntry {
  heading: string;
  level: number;
  line: number; // 1-based
  tokens: number;
}

/** A note as the reading view reads it (`GET /notes?path=…&tier=full&render=1`, Task 3e): its text, its frontmatter,
 * its outline, and where each link target written in it leads (a vault path, or null when it leads nowhere). */
export interface NoteRendered {
  note: string;
  hash: string;
  tokens: number;
  text: string;
  tier: "full";
  properties: Record<string, string | string[]>;
  outline: OutlineEntry[];
  resolved: Record<string, string | null>;
  lease: LeaseHeld | null;
}

/** One stored version of a note (`GET /versions/{note}`, newest first): who wrote it, when, and how. */
export interface NoteVersion {
  seq: number;
  ts: string;
  op: string; // append, supersede, write, rename, baseline …
  hash: string;
  parent: string | null;
  agent: string | null;
  role: string | null;
  session: string | null;
  review: boolean;
  path: string;
}

/** A link to a note from another (`GET /notes/{note}/backlinks`): where it is, and the block it sits in. */
export interface Backlink {
  note: string;
  line: number;
  kind: string;
  embed: boolean;
  heading: string | null;
  block: string | null;
  text: string;
}

/** A note's name written in another without a link (`?unlinked=1`). */
export interface Mention {
  note: string;
  line: number;
  text: string;
}

export interface Backlinks {
  note: string;
  linked: Backlink[];
  unlinked: Mention[];
}

/** A lease as others see it (`GET /leases`): its token only for its holder, so never here. */
export interface LeaseHeld {
  lease: string;
  note: string;
  scope: string;
  section: string | null;
  block: string | null;
  agent: string;
  role: string;
  session: string;
  since: string;
  expires: string;
}

export interface LeaseWaiter {
  ticket: number;
  note: string;
  scope: string;
  agent: string;
  session: string;
  since: string;
}

export interface NoteLeases {
  leases: LeaseHeld[];
  waiting: LeaseWaiter[];
}

const query = (params: Record<string, string>) => new URLSearchParams(params).toString();

export const api = {
  session: () => request("GET", "/session") as Promise<Session>,
  signIn: (token: string) => request("POST", "/session", { token }) as Promise<Session>,
  signOut: () => {
    lastGraph = null;
    return request("DELETE", "/session") as Promise<Session>;
  },
  health: () => request("GET", "/health") as Promise<Health>,
  sync: () => request("GET", "/sync") as Promise<SyncStatus>,
  events: (limit: number) => request("GET", `/events?limit=${String(limit)}`) as Promise<{ events: VaultEvent[] }>,
  agents: () => request("GET", "/agents") as Promise<Agents>,
  graph: askGraph,
  // the browser sign-in's reads aren't logged: opening a note here doesn't make the reader an agent reading it
  summary: (path: string) => request("GET", `/notes?${query({ path, tier: "summary" })}`) as Promise<NoteSummary>,
  leases: (path: string) => request("GET", `/leases?${query({ note: path })}`) as Promise<NoteLeases>,
  note: (path: string) =>
    request("GET", `/notes?${query({ path, tier: "full", render: "1" })}`) as Promise<NoteRendered>,
  // the path as one segment (`/` encoded): the engine decodes each segment after splitting the URL
  versions: (path: string) =>
    request("GET", `/versions/${encodeURIComponent(path)}?limit=200`) as Promise<{ note: string; versions: NoteVersion[] }>,
  backlinks: (path: string) => request("GET", `/notes/${encodeURIComponent(path)}/backlinks`) as Promise<Backlinks>,
  mentions: (path: string) =>
    request("GET", `/notes/${encodeURIComponent(path)}/backlinks?unlinked=1`) as Promise<Backlinks>,
};

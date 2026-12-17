// Presence, worked out in the browser from the event stream: the same rule as the engine's `presence`
// (src/praetorium/api.py; docs/events.md, "Presence"), checked against the same cases
// (tests/fixtures/presence/cases.json).
import type { VaultEvent } from "./event.ts";

export const PRESENCE_S = 20; // an agent's latest event decides its state for this long; after that it is idle
export const AGENTS_WINDOW_S = 3600; // agents seen this recently are listed, as `GET /agents` does
export const EDITING: ReadonlySet<string> = new Set([
  "lease",
  "append",
  "supersede",
  "set-props",
  "write",
  "create",
  "draft",
  "rename",
]);

export type PresenceState = "reading" | "editing" | "waiting" | "idle";
export type ActiveState = Exclude<PresenceState, "idle">;

/** Each active state in words. */
export const STATE_TEXT: Record<ActiveState, string> = {
  reading: "Reading",
  editing: "Editing",
  waiting: "Waiting for access",
};

export function presence(kind: string, detail: Record<string, unknown>, ageSeconds: number): PresenceState {
  if (ageSeconds > PRESENCE_S) return "idle";
  if (kind === "wait" && !("outcome" in detail)) return "waiting"; // a wait that has ended logs its outcome
  return EDITING.has(kind) ? "editing" : "reading";
}

/** An agent's latest event, kept for presence: `active` is the state it means while it is recent. */
export interface Sighting {
  agent: string;
  role: string;
  session: string;
  kind: string;
  note: string | null;
  section: string | null;
  ts: string; // the engine's clock
  active: ActiveState;
}

export interface AgentPresence extends Sighting {
  state: PresenceState;
}

export function sightingOf(event: VaultEvent): Sighting {
  const { agent, role, session, kind, note, section, ts } = event;
  return { agent, role, session, kind, note, section, ts, active: presence(kind, event.detail, 0) as ActiveState };
}

/** Keep `sighting` if it is the agent's newest. Returns whether it was. */
export function sight(sightings: Map<string, Sighting>, sighting: Sighting): boolean {
  const seen = sightings.get(sighting.agent);
  if (seen !== undefined && seen.ts > sighting.ts) return false; // ISO times in UTC, same shape: they sort as text
  sightings.set(sighting.agent, sighting);
  return true;
}

/** Each agent's state at `now` (the browser's clock), newest first, for agents seen in the last hour. `skewMs` is
 * how far the browser's clock runs ahead of the engine's: a phone's clock a little off mustn't make everyone idle. */
export function presenceOf(sightings: Iterable<Sighting>, now: number, skewMs = 0): AgentPresence[] {
  return [...sightings]
    .map((sighting) => ({ sighting, age: (now - skewMs - Date.parse(sighting.ts)) / 1000 }))
    .filter(({ age }) => age <= AGENTS_WINDOW_S)
    .sort((a, b) => (a.sighting.ts < b.sighting.ts ? 1 : a.sighting.ts > b.sighting.ts ? -1 : 0))
    .map(({ sighting, age }) => ({ ...sighting, state: age > PRESENCE_S ? "idle" : sighting.active }));
}

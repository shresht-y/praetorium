// Presence on the graph (Task 3c): which notes get a ring, in which state, and which edges pulse. Pure, from the
// event stream's snapshot and a clock, so the rules are tested with a fake one.
//
// - A ring follows the presence rule (docs/events.md): an agent's latest event puts it on that event's note while the
//   event is under PRESENCE_S old; then the ring fades over RING_FADE_S. Several agents on one note make one ring, in
//   the strongest of their states (editing, then waiting, then reading), with the number of agents on it.
// - An agent walks an edge when, in one session, it reads or writes note A and then, within PRESENCE_S, note B,
//   and A links to B or B to A. The edge pulses once, for PULSE_MS, from A to B.
import type { VaultEvent } from "../event.ts";
import { type ActiveState, EDITING, PRESENCE_S, type Sighting } from "../presence.ts";

export const RING_FADE_S = 1;
export const PULSE_MS = 1_200;

/** Reading a note or writing it: what counts as a step on a walk (not a lease, a wait, a search or a refusal). */
export const WALK_KINDS: ReadonlySet<string> = new Set([...EDITING].filter((kind) => kind !== "lease").concat("read"));

/** The names Praetorium records its own doings under (identity.py, RESERVED_AGENTS): changes made outside it
 * (`external`), its git sync (`praetorium`) and the hub's browser sign-in (`hub`). None is an agent at work, so none
 * gets a ring or a place under "Agents at work" (audit L5): an edit in Obsidian isn't an agent reading. */
export const OWN_NAMES: ReadonlySet<string> = new Set(["external", "praetorium", "hub"]);

/** Whether `agent` is an agent at work, not one of Praetorium's own names (any letter case, as the engine checks). */
export function atWork(agent: string): boolean {
  return !OWN_NAMES.has(agent.toLowerCase());
}

export const RANK: Record<ActiveState, number> = { reading: 1, waiting: 2, editing: 3 }; // the strongest wins a ring

export interface Ring {
  note: string; // the note's path: its node in the graph
  state: ActiveState;
  agents: string[]; // on the note now, by name
  since: number; // browser time (ms) of the newest event among them: the ring fades from this + PRESENCE_S
}

/** The engine's time of an event, as the browser's clock reads it. */
function local(ts: string, skewMs: number): number {
  return Date.parse(ts) + skewMs;
}

/** How visible a ring is at `now`: 1 while its newest event is recent, then down to 0 over RING_FADE_S. */
export function ringAlpha(since: number, now: number): number {
  const age = (now - since) / 1000;
  if (age <= PRESENCE_S) return 1;
  return Math.max(0, 1 - (age - PRESENCE_S) / RING_FADE_S);
}

/** The rings at `now`: one per note an agent is on (or just left, while it fades). `skewMs` is how far the browser's
 * clock runs ahead of the engine's (api.ts, engineSkewMs). */
export function rings(sightings: Iterable<Sighting>, now: number, skewMs = 0): Ring[] {
  const byNote = new Map<string, { live: Sighting[]; fading: Sighting[] }>();
  for (const sighting of sightings) {
    if (sighting.note === null || !atWork(sighting.agent)) continue;
    const age = (now - local(sighting.ts, skewMs)) / 1000;
    if (age > PRESENCE_S + RING_FADE_S) continue;
    let entry = byNote.get(sighting.note);
    if (entry === undefined) {
      entry = { live: [], fading: [] };
      byNote.set(sighting.note, entry);
    }
    (age <= PRESENCE_S ? entry.live : entry.fading).push(sighting);
  }
  const out: Ring[] = [];
  for (const [note, { live, fading }] of byNote) {
    const on = live.length > 0 ? live : fading; // an agent still there outweighs one that has left
    const state = on.reduce<ActiveState>((best, s) => (RANK[s.active] > RANK[best] ? s.active : best), "reading");
    const since = Math.max(...on.map((s) => local(s.ts, skewMs)));
    out.push({ note, state, agents: on.map((s) => s.agent).sort(), since });
  }
  return out.sort((a, b) => a.note.localeCompare(b.note));
}

export interface Walk {
  seq: number; // the second step's event
  agent: string;
  role: string;
  from: string;
  to: string;
  at: number; // browser time (ms) of the second step
}

/** Every walk in `events` (newest first, as the stream keeps them), oldest first. `linked` says whether two notes
 * are joined by an edge, either way round. */
export function walks(
  events: readonly VaultEvent[],
  linked: (a: string, b: string) => boolean,
  skewMs = 0,
): Walk[] {
  const last = new Map<string, { note: string; at: number }>(); // by agent and session
  const out: Walk[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event === undefined || event.note === null || !WALK_KINDS.has(event.kind) || !atWork(event.agent)) continue;
    const who = `${event.agent}\u0000${event.session}`;
    const at = local(event.ts, skewMs);
    const before = last.get(who);
    if (
      before !== undefined &&
      before.note !== event.note &&
      at - before.at <= PRESENCE_S * 1000 &&
      linked(before.note, event.note)
    ) {
      out.push({ seq: event.seq, agent: event.agent, role: event.role, from: before.note, to: event.note, at });
    }
    last.set(who, { note: event.note, at });
  }
  return out;
}

export const ARRIVAL_WINDOW_MS = 5_000;

/** Each walk timed from when the browser first saw it (`seen`, by seq, kept between calls), so a pulse plays from its
 * start when it arrives: the engine's clock is only known to about a second (api.ts, engineSkewMs), and a walk that
 * looks a little in the future would otherwise start late. A walk already old when first seen (the backlog loaded at
 * the start) keeps its own time, so it doesn't pulse. `seen` keeps only the walks in `all` (which come from the
 * stream's bounded feed), so it doesn't grow for the life of the page (audit L8). */
export function arrived(all: readonly Walk[], seen: Map<number, number>, now: number): Walk[] {
  const timed = all.map((walk) => {
    let at = seen.get(walk.seq);
    if (at === undefined) {
      at = Math.abs(now - walk.at) <= ARRIVAL_WINDOW_MS ? now : walk.at;
      seen.set(walk.seq, at);
    }
    return at === walk.at ? walk : { ...walk, at };
  });
  if (seen.size > all.length) {
    const current = new Set(all.map((walk) => walk.seq));
    for (const seq of seen.keys()) if (!current.has(seq)) seen.delete(seq);
  }
  return timed;
}

/** The walks still pulsing at `now`, with how far along each is (0 to 1). */
export function pulses(all: readonly Walk[], now: number): (Walk & { progress: number })[] {
  return all
    .filter((walk) => now >= walk.at && now - walk.at < PULSE_MS)
    .map((walk) => ({ ...walk, progress: (now - walk.at) / PULSE_MS }));
}

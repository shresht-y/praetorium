// Presence on the graph (Task 3c, and the living graph of Task 3h below): which notes get a ring, in which state, and
// how agents move between notes. Pure, from the event stream's snapshot and a clock, so the rules are tested with a
// fake one.
//
// - A ring follows the presence rule (docs/events.md): an agent's latest event puts it on that event's note while the
//   event is under PRESENCE_S old; then the ring fades over RING_FADE_S. Several agents on one note make one ring, in
//   the strongest of their states (editing, then waiting, then reading), with the number of agents on it.
import type { VaultEvent } from "../event.ts";
import { type ActiveState, EDITING, PRESENCE_S, type Sighting } from "../presence.ts";

export const RING_FADE_S = 1;

/** Reading a note or writing it: what counts as a step (not a lease, a wait, a search or a refusal). */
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

export const ARRIVAL_WINDOW_MS = 5_000;

/** Each step (or revision) timed from when the browser first saw it (`seen`, by seq, kept between calls; one map per
 * kind of item), so it plays from its start when it arrives: the engine's clock is only known to about a second
 * (api.ts, engineSkewMs), and a step that looks a little in the future would otherwise start late. One already old
 * when first seen keeps its own time, so it is drawn as already played. One from the backlog the page started from
 * (seq up to `backlog`) is too, however recent: it is timed ARRIVAL_WINDOW_MS before the page saw it at the latest, so a
 * page reloaded just after a save doesn't flash it again, or show a hop still on its way (audit L1). `seen` keeps
 * only the items in `all` (which come from the stream's bounded feed), so it doesn't grow for the life of the page
 * (audit L8). */
export function arrived<T extends { seq: number; at: number }>(
  all: readonly T[],
  seen: Map<number, number>,
  now: number,
  backlog = 0,
): T[] {
  const timed = all.map((item) => {
    let at = seen.get(item.seq);
    if (at === undefined) {
      if (item.seq <= backlog) at = Math.min(item.at, now - ARRIVAL_WINDOW_MS);
      else at = Math.abs(now - item.at) <= ARRIVAL_WINDOW_MS ? now : item.at;
      seen.set(item.seq, at);
    }
    return at === item.at ? item : { ...item, at };
  });
  if (seen.size > all.length) {
    const current = new Set(all.map((item) => item.seq));
    for (const seq of seen.keys()) if (!current.has(seq)) seen.delete(seq);
  }
  return timed;
}

// The living graph (Task 3h): agents travel the links, touched notes glow and cool, saves flash. Every rule is a pure
// function of the stream and a clock. Times are the browser's (ms); an event's time is the engine's, moved by the skew.
//
// - A step is an agent moving from one note to the next in one session, within PRESENCE_S: a hop along a link, or a
//   jump when the two notes aren't linked. The first note of a session, or one after a longer gap, is an appearance
//   (no `from`): the badge shows there with no motion.
// - Steps queue per agent and session (`schedule`): a hop starts when the one before it ends, and plays faster the
//   more hops wait behind it, so the badge never falls far behind and never skips one. The schedule depends only on
//   when each step arrived, so a tab that was hidden finds it already played and shows where the agent is now.
// - A trail is an agent's last TRAIL_HOPS hops and jumps; each fades over AFTERGLOW_MS from when it ended, so the
//   oldest goes first. With more than CROWD agents moving, the trails of those that moved longest ago are dimmed.
// - Afterglow: a note an agent at work read or wrote glows, fading over AFTERGLOW_MS from its newest touch.
// - Flash: a note flashes once, for FLASH_MS, when a revision of it lands (any write, an outside edit included).

export const TRAIL_HOPS = 5;
export const HOP_MS = 600; // a hop with nothing queued behind it
export const MIN_HOP_MS = 120; // the fastest a hop plays while the badge catches up
export const AFTERGLOW_MS = 5 * 60_000;
export const FLASH_MS = 900;
export const CROWD = 3; // this many trails show at full strength; older ones dim
export const CROWD_DIM = 0.25; // each trail past CROWD is this much dimmer than the one before...
export const CROWD_FLOOR = 0.25; // ...down to this

/** Writes that leave a new revision of their note: what flashes. */
export const REVISION_KINDS: ReadonlySet<string> = new Set([
  "append",
  "supersede",
  "set-props",
  "write",
  "create",
  "draft",
  "rename",
  "migration",
  "external_change",
]);

export interface Step {
  seq: number; // the event that made it
  agent: string;
  role: string;
  session: string;
  from: string | null; // null: an appearance
  to: string;
  linked: boolean; // a hop along a link; false for a jump (or an appearance)
  at: number; // browser time of the event
}

function who(item: { agent: string; session: string }): string {
  return `${item.agent}\u0000${item.session}`;
}

/** Every step in `events` (newest first, as the stream keeps them), oldest first. A note read or written again
 * makes no step, but keeps the agent there. `linked` says whether two notes are joined by an edge, either way round. */
export function steps(events: readonly VaultEvent[], linked: (a: string, b: string) => boolean, skewMs = 0): Step[] {
  const last = new Map<string, { note: string; at: number }>();
  const out: Step[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event === undefined || event.note === null || !WALK_KINDS.has(event.kind) || !atWork(event.agent)) continue;
    const key = who(event);
    const at = local(event.ts, skewMs);
    const before = last.get(key);
    last.set(key, { note: event.note, at });
    if (before !== undefined && before.note === event.note) continue;
    const near = before !== undefined && at - before.at <= PRESENCE_S * 1000;
    const from = near ? before.note : null;
    const { seq, agent, role, session } = event;
    out.push({ seq, agent, role, session, from, to: event.note, linked: from !== null && linked(from, event.note), at });
  }
  return out;
}

export interface Hop extends Step {
  start: number; // when it plays: from start to end (equal for an appearance, or under reduced motion)
  end: number;
}

/** When each step plays, given when it arrived (its `at`, after `arrived`). Steps keep their order per agent and
 * session; a hop takes HOP_MS divided by one more than the hops waiting behind it when it starts, but never less than
 * MIN_HOP_MS. Under reduced motion every step takes no time: the badge moves straight to the note. */
export function schedule(all: readonly Step[], reduced = false): Hop[] {
  const byWho = new Map<string, Step[]>();
  for (const step of all) {
    const key = who(step);
    const list = byWho.get(key);
    if (list === undefined) byWho.set(key, [step]);
    else list.push(step);
  }
  const out: Hop[] = [];
  for (const list of byWho.values()) {
    let free = -Infinity; // when the badge is free to take the next step
    let ahead = 0; // the first step that hadn't arrived when the current one started
    for (let i = 0; i < list.length; i++) {
      const step = list[i] as Step;
      const start = Math.max(step.at, free);
      ahead = Math.max(ahead, i + 1);
      while (ahead < list.length && (list[ahead] as Step).at <= start) ahead++;
      const waiting = ahead - i - 1;
      const ms = reduced || step.from === null ? 0 : Math.max(MIN_HOP_MS, HOP_MS / (1 + waiting));
      out.push({ ...step, start, end: start + ms });
      free = start + ms;
    }
  }
  return out.sort((a, b) => a.start - b.start || a.seq - b.seq);
}

/** Smooth start and stop, as Obsidian's graph moves: t in 0…1. */
export function ease(t: number): number {
  const x = Math.min(1, Math.max(0, t));
  return x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2;
}

/** How strong something that ended at `since` still is at `now`: 1, down to 0 over AFTERGLOW_MS. */
export function afterglowAlpha(since: number, now: number): number {
  return Math.min(1, Math.max(0, 1 - (now - since) / AFTERGLOW_MS));
}

export interface TrailSegment {
  from: string;
  to: string;
  linked: boolean; // false: a jump, drawn as a dotted arc
  progress: number; // 0 to 1, eased: how far the badge has come along it (1 once done)
  alpha: number;
}

export interface Trail {
  agent: string;
  role: string;
  session: string;
  segments: TrailSegment[]; // oldest first
  badge: { from: string | null; to: string; linked: boolean; progress: number; alpha: number }; // between two notes while it moves
  dim: number; // 1, or less when crowded
}

/** Each agent's trail and badge at `now`, the newest movers first. `lastSeen` is the browser time of an agent's latest
 * event of any kind: its badge stays while that is recent, then fades with its ring (`ringAlpha`). */
export function trails(hops: readonly Hop[], now: number, lastSeen: (agent: string) => number | undefined): Trail[] {
  const byWho = new Map<string, Hop[]>();
  for (const hop of hops) {
    if (hop.start > now) continue; // still queued
    const key = who(hop);
    const list = byWho.get(key);
    if (list === undefined) byWho.set(key, [hop]);
    else list.push(hop);
  }
  const out: { trail: Trail; latest: number }[] = [];
  for (const list of byWho.values()) {
    list.sort((a, b) => a.start - b.start || a.seq - b.seq);
    const current = list[list.length - 1] as Hop;
    const progressOf = (hop: Hop) => (hop.end <= now ? 1 : ease((now - hop.start) / (hop.end - hop.start)));
    const segments = list
      .filter((hop): hop is Hop & { from: string } => hop.from !== null)
      .slice(-TRAIL_HOPS)
      .map((hop) => ({
        from: hop.from,
        to: hop.to,
        linked: hop.linked,
        progress: progressOf(hop),
        alpha: hop.end <= now ? afterglowAlpha(hop.end, now) : 1,
      }))
      .filter((segment) => segment.alpha > 0);
    const seen = Math.max(current.end, lastSeen(current.agent) ?? -Infinity);
    const badge = {
      from: current.from,
      to: current.to,
      linked: current.linked,
      progress: current.from === null ? 1 : progressOf(current),
      alpha: current.end > now ? 1 : ringAlpha(seen, now),
    };
    if (segments.length === 0 && badge.alpha <= 0) continue;
    const { agent, role, session } = current;
    out.push({ trail: { agent, role, session, segments, badge, dim: 1 }, latest: current.start });
  }
  out.sort((a, b) => b.latest - a.latest || a.trail.agent.localeCompare(b.trail.agent));
  return out.map(({ trail }, rank) => ({
    ...trail,
    dim: rank < CROWD ? 1 : Math.max(CROWD_FLOOR, 1 - CROWD_DIM * (rank - CROWD + 1)),
  }));
}

export interface Touch {
  at: number; // browser time of the newest read or write
  wrote: boolean; // written while it has been glowing
}

/** Fold the events newer than `after` (a seq) into `record`, each note's newest touch by an agent at work; returns
 * the newest seq folded. The record outlives the stream's bounded feed, so a busy run's glows last their full time. */
export function recordTouches(
  record: Map<string, Touch>,
  events: readonly VaultEvent[],
  after: number,
  skewMs = 0,
): number {
  let newest = after;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event === undefined || event.seq <= after) continue;
    newest = Math.max(newest, event.seq);
    if (event.note === null || !WALK_KINDS.has(event.kind) || !atWork(event.agent)) continue;
    const at = local(event.ts, skewMs);
    const was = record.get(event.note);
    const wrote = event.kind !== "read";
    if (was === undefined || was.at <= at) record.set(event.note, { at, wrote: wrote || (was?.wrote ?? false) });
    else if (wrote) was.wrote = true;
  }
  return newest;
}

/** The notes glowing at `now`, with how strongly; a glow that has gone out is dropped from `record`. */
export function glows(record: Map<string, Touch>, now: number): { note: string; alpha: number; wrote: boolean }[] {
  const out: { note: string; alpha: number; wrote: boolean }[] = [];
  for (const [note, touch] of record) {
    const alpha = afterglowAlpha(touch.at, now); // capped at 1: an engine clock a little ahead doesn't brighten it
    if (alpha <= 0) record.delete(note);
    else out.push({ note, alpha, wrote: touch.wrote });
  }
  return out.sort((a, b) => a.note.localeCompare(b.note));
}

export interface Revision {
  seq: number;
  note: string;
  at: number; // browser time of the event; through `arrived`, when it was first seen
}

/** Every revision in `events`, oldest first: a write of a note, by anyone (an edit in Obsidian too), not a deletion. */
export function revisions(events: readonly VaultEvent[], skewMs = 0): Revision[] {
  const out: Revision[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event === undefined || event.note === null || !REVISION_KINDS.has(event.kind)) continue;
    if (event.detail.deleted === true) continue;
    out.push({ seq: event.seq, note: event.note, at: local(event.ts, skewMs) });
  }
  return out;
}

/** The notes flashing at `now`, with how far along each flash is (0 to 1). None under reduced motion. */
export function flashes(all: readonly Revision[], now: number, reduced = false): { note: string; progress: number }[] {
  if (reduced) return [];
  return all
    .filter((revision) => now >= revision.at && now - revision.at < FLASH_MS)
    .map((revision) => ({ note: revision.note, progress: (now - revision.at) / FLASH_MS }));
}

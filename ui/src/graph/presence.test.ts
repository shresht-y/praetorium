import { describe, expect, test } from "vitest";
import type { VaultEvent } from "../event.ts";
import { PRESENCE_S, type Sighting, sightingOf } from "../presence.ts";
import {
  AFTERGLOW_MS,
  ARRIVAL_WINDOW_MS,
  arrived,
  atWork,
  CROWD,
  ease,
  FLASH_MS,
  flashes,
  glows,
  HOP_MS,
  MIN_HOP_MS,
  recordTouches,
  revisions,
  RING_FADE_S,
  ringAlpha,
  rings,
  schedule,
  steps,
  type Touch,
  TRAIL_HOPS,
  trails,
  WALK_KINDS,
} from "./presence.ts";

const T0 = Date.parse("2026-12-09T10:00:00.000Z");

function event(seq: number, agent: string, kind: string, note: string | null, atS: number, detail = {}): VaultEvent {
  return {
    v: 1,
    seq,
    ts: new Date(T0 + atS * 1000).toISOString(),
    agent,
    role: "dev",
    session: `${agent}-1`,
    kind,
    note,
    section: null,
    detail,
  };
}

function seen(...events: VaultEvent[]): Sighting[] {
  return events.map(sightingOf);
}

describe("rings", () => {
  test("each agent's latest event rings its note in that event's state", () => {
    const got = rings(
      seen(
        event(1, "moss", "read", "A.md", 0),
        event(2, "finch", "lease", "B.md", 0),
        event(3, "iris", "wait", "C.md", 0, { scope: "C.md", queue_position: 1 }),
        event(4, "tide", "search", null, 0),
      ),
      T0 + 5_000,
    );
    expect(got.map(({ note, state, agents }) => [note, state, agents])).toEqual([
      ["A.md", "reading", ["moss"]],
      ["B.md", "editing", ["finch"]],
      ["C.md", "waiting", ["iris"]],
    ]);
  });

  test("several agents on a note make one ring in the strongest state, with all of them", () => {
    const sightings = seen(
      event(1, "iris", "wait", "Webhook.md", 0, { scope: "Webhook.md", queue_position: 1 }),
      event(2, "moss", "read", "Webhook.md", 1),
      event(3, "finch", "append", "Webhook.md", 2),
    );
    expect(rings(sightings, T0 + 3_000)).toEqual([
      { note: "Webhook.md", state: "editing", agents: ["finch", "iris", "moss"], since: T0 + 2_000 },
    ]);
    expect(rings(sightings.slice(0, 2), T0 + 3_000)[0]?.state).toBe("waiting"); // waiting outranks reading
  });

  test("a ring holds for PRESENCE_S, fades over RING_FADE_S, then goes", () => {
    const sightings = seen(event(1, "moss", "read", "A.md", 0));
    expect(rings(sightings, T0 + PRESENCE_S * 1000)).toHaveLength(1);
    expect(ringAlpha(T0, T0 + PRESENCE_S * 1000)).toBe(1);
    expect(ringAlpha(T0, T0 + (PRESENCE_S + RING_FADE_S / 2) * 1000)).toBeCloseTo(0.5);
    expect(rings(sightings, T0 + (PRESENCE_S + RING_FADE_S / 2) * 1000)).toHaveLength(1);
    expect(rings(sightings, T0 + (PRESENCE_S + RING_FADE_S) * 1000 + 1)).toHaveLength(0);
    expect(ringAlpha(T0, T0 + 60_000)).toBe(0);
  });

  test("an agent still on a note decides its ring over one whose ring is fading", () => {
    const got = rings(
      seen(event(1, "finch", "append", "A.md", 0), event(2, "moss", "read", "A.md", 15)),
      T0 + (PRESENCE_S + 0.5) * 1000,
    );
    expect(got).toEqual([{ note: "A.md", state: "reading", agents: ["moss"], since: T0 + 15_000 }]);
  });

  test("the browser's clock running ahead of the engine's doesn't age the rings", () => {
    const sightings = seen(event(1, "moss", "read", "A.md", 0));
    expect(rings(sightings, T0 + 30_000, 25_000)).toHaveLength(1); // 30 s on the browser's clock, 5 s on the engine's
  });
});

describe("steps (3c's walks, kept as hops)", () => {
  const edges = new Set(["Home.md|A.md", "A.md|B.md"]);
  const linked = (a: string, b: string) => edges.has(`${a}|${b}`) || edges.has(`${b}|${a}`);
  const moves = (events: VaultEvent[]) =>
    steps(events, linked)
      .filter((s) => s.from !== null)
      .map(({ seq, from, to, linked: hop }) => [seq, from, to, hop]);

  test("reading or writing another note within PRESENCE_S of the last, in one session, is a step: a hop if linked", () => {
    const events = [
      event(1, "moss", "read", "Home.md", 0),
      event(2, "moss", "read", "A.md", 2), // Home → A
      event(3, "moss", "append", "B.md", 3), // A → B, a write
      event(4, "moss", "read", "Home.md", 4), // B → Home: no edge, a jump
    ].reverse(); // the stream keeps them newest first
    expect(moves(events)).toEqual([
      [2, "Home.md", "A.md", true],
      [3, "A.md", "B.md", true],
      [4, "B.md", "Home.md", false],
    ]);
  });

  test("no step: another agent's read, the same note again, too late, or a lease, wait or search", () => {
    const events = [
      event(1, "moss", "read", "Home.md", 0),
      event(2, "tide", "read", "A.md", 1), // another agent
      event(3, "moss", "read", "Home.md", 2), // the same note
      event(4, "moss", "lease", "A.md", 3), // a lease isn't a step...
      event(5, "moss", "search", null, 4), // ...nor a search
      event(6, "moss", "read", "A.md", 2 + PRESENCE_S + 1), // too long after Home: an appearance
    ].reverse();
    expect(moves(events)).toEqual([]);
    expect(WALK_KINDS.has("read") && WALK_KINDS.has("append") && !WALK_KINDS.has("lease")).toBe(true);
    expect(WALK_KINDS.has("wait") || WALK_KINDS.has("neighbors")).toBe(false);
  });

  test("the same agent in two sessions moves in each on its own", () => {
    const other = { ...event(2, "moss", "read", "A.md", 1), session: "moss-2" };
    expect(moves([other, event(1, "moss", "read", "Home.md", 0)])).toEqual([]);
  });

  test("a step plays from when it arrives, even if the engine's clock seems a little ahead; the backlog is played", () => {
    const [step] = steps([event(7, "moss", "read", "A.md", 0.8), event(6, "moss", "read", "Home.md", 0)], linked)
      .filter((s) => s.from !== null); // looks 0.8 s ahead
    expect(step).toBeDefined();
    if (step === undefined) return;
    const seen = new Map<number, number>();
    const [now] = arrived([step], seen, T0);
    expect(now?.at).toBe(T0);
    expect(schedule(now === undefined ? [] : [now])[0]?.start).toBe(T0); // starts at once
    expect(arrived([step], seen, T0 + 500)[0]?.at).toBe(T0); // the first sight holds
    const old = { ...step, seq: 8, at: T0 - ARRIVAL_WINDOW_MS - 1 };
    expect(arrived([old], seen, T0)[0]).toBe(old); // from the backlog: its own time, long past
    expect(schedule([old]).every((hop) => hop.end < T0)).toBe(true);
  });

  test("audit l1: the backlog the page started from is drawn as already played however recent, and what follows it plays", () => {
    const step = { seq: 5, agent: "moss", role: "dev", session: "moss-1", from: "Home.md", to: "A.md", linked: true, at: T0 - 2_000 };
    const seen = new Map<number, number>();
    // reloaded 2 s after the step: it is in the backlog (newest seq 5), so it is drawn as already played
    const [old] = arrived([step], seen, T0, 5);
    expect(old?.at).toBe(T0 - ARRIVAL_WINDOW_MS);
    expect(schedule(old === undefined ? [] : [old]).every((hop) => hop.end < T0)).toBe(true);
    // a step after the backlog, as recent, plays from when it arrived
    const next = { ...step, seq: 6 };
    expect(arrived([{ ...step, seq: 3, at: T0 - 60_000 }], new Map(), T0, 5)[0]?.at).toBe(T0 - 60_000); // an old one keeps its time
    expect(arrived([step, next], seen, T0, 5)[1]?.at).toBe(T0);
    // and a revision of the backlog doesn't flash
    const saved = { seq: 4, note: "A.md", at: T0 - 300 }; // a reload 0.3 s after the save, mid-flash
    expect(flashes(arrived([saved], new Map(), T0, 5), T0)).toEqual([]);
    expect(flashes(arrived([saved], new Map(), T0), T0)).toHaveLength(1); // not from the backlog: it would flash
  });

  test("audit L8: the steps remembered are only those still in the feed, so the memory doesn't grow", () => {
    const seen = new Map<number, number>();
    for (let seq = 1; seq <= 2_000; seq += 1) {
      const feed = [seq - 1, seq].filter((n) => n > 0); // the feed moves on: older steps fall out of it
      arrived(
        feed.map((n) => ({ seq: n, agent: "moss", role: "dev", session: "moss-1", from: "Home.md", to: "A.md", linked: true, at: T0 + n })),
        seen,
        T0 + seq,
      );
    }
    expect([...seen.keys()]).toEqual([1_999, 2_000]);
  });
});

// Task 3h: trails, afterglow and flash, on a fake clock (T0 plus milliseconds)
const CHAIN = ["Home.md", "A.md", "B.md", "C.md", "D.md", "E.md"];
const chainLinked = (a: string, b: string) => Math.abs(CHAIN.indexOf(a) - CHAIN.indexOf(b)) === 1 && CHAIN.includes(a);

/** Events at `ms` after T0, newest first as the stream keeps them. */
function stream(...items: [seq: number, agent: string, kind: string, note: string | null, ms: number][]): VaultEvent[] {
  return items.map(([seq, agent, kind, note, ms]) => event(seq, agent, kind, note, ms / 1000)).reverse();
}

/** Five linked reads in quick succession, after the agent shows up on Home: the acceptance stream. */
function fiveQuickReads(): VaultEvent[] {
  return stream(...CHAIN.map((note, i): [number, string, string, string, number] => [i + 1, "moss", "read", note, i * 200]));
}

const noOne = () => undefined;

describe("steps and their schedule", () => {
  test("acceptance: five quick linked reads play as five hops in order, each starting when the last one ends", () => {
    const hops = schedule(steps(fiveQuickReads(), chainLinked));
    expect(hops.map((hop) => [hop.from, hop.to, hop.linked])).toEqual([
      [null, "Home.md", false], // the agent shows up: no motion
      ["Home.md", "A.md", true],
      ["A.md", "B.md", true],
      ["B.md", "C.md", true],
      ["C.md", "D.md", true],
      ["D.md", "E.md", true],
    ]);
    for (let i = 2; i < hops.length; i++) expect(hops[i]?.start).toBe(hops[i - 1]?.end); // queued, none skipped
    // the queue speeds hops up while others wait, and never below MIN_HOP_MS
    const lengths = hops.slice(1).map((hop) => hop.end - hop.start);
    expect(lengths[0]).toBe(HOP_MS); // nothing waiting yet
    expect(Math.min(...lengths)).toBeGreaterThanOrEqual(MIN_HOP_MS);
    expect(lengths.slice(1, 4).every((ms) => ms < HOP_MS)).toBe(true);
    expect(lengths[4]).toBe(HOP_MS); // the last one, with nothing behind it
    // so the badge ends close behind the agent: well under five full hops after the last read
    expect((hops[5]?.end ?? 0) - (T0 + 1_000)).toBeLessThan(2 * HOP_MS);
  });

  test("acceptance: the badge visits the five notes in order, easing along each edge, and rests on the last", () => {
    const hops = schedule(steps(fiveQuickReads(), chainLinked));
    const visited: string[] = [];
    let last = { to: "", progress: 0 };
    for (let ms = 0; ms <= 2_500; ms += 10) {
      const [trail] = trails(hops, T0 + ms, noOne);
      if (trail === undefined) continue;
      const { to, progress } = trail.badge;
      if (visited[visited.length - 1] !== to) visited.push(to);
      else expect(progress).toBeGreaterThanOrEqual(last.progress); // never backwards along an edge
      last = { to, progress };
    }
    expect(visited).toEqual(CHAIN);
    expect(last).toEqual({ to: "E.md", progress: 1 });
  });

  test("acceptance: the trail keeps the hops in the agent's order and fades on the afterglow timer, oldest first", () => {
    const hops = schedule(steps(fiveQuickReads(), chainLinked));
    const done = hops[hops.length - 1]?.end ?? 0;
    const [now] = trails(hops, done, noOne);
    expect(now?.segments.map((s) => `${s.from}>${s.to}`)).toEqual([
      "Home.md>A.md",
      "A.md>B.md",
      "B.md>C.md",
      "C.md>D.md",
      "D.md>E.md",
    ]);
    const [later] = trails(hops, done + AFTERGLOW_MS / 2, noOne);
    const alphas = later?.segments.map((s) => s.alpha) ?? [];
    expect(alphas[4]).toBeCloseTo(0.5);
    for (let i = 1; i < alphas.length; i++) expect(alphas[i]).toBeGreaterThan(alphas[i - 1] ?? 1); // older is fainter
    expect(trails(hops, done + AFTERGLOW_MS + 1, noOne)).toEqual([]); // all gone, the badge too (its agent is idle)
  });

  test("acceptance: a read of an unlinked note is a jump, drawn in the trail", () => {
    const events = [event(7, "moss", "read", "Elsewhere.md", 1.2), ...fiveQuickReads()];
    const hops = schedule(steps(events, chainLinked));
    const jump = hops[hops.length - 1];
    expect([jump?.from, jump?.to, jump?.linked]).toEqual(["E.md", "Elsewhere.md", false]);
    const [trail] = trails(hops, (jump?.end ?? 0) + 1, noOne);
    expect(trail?.segments.at(-1)).toMatchObject({ from: "E.md", to: "Elsewhere.md", linked: false, progress: 1 });
  });

  test("a note after more than PRESENCE_S is an appearance, not a jump; the same note again is no step", () => {
    const events = stream(
      [1, "moss", "read", "Home.md", 0],
      [2, "moss", "append", "Home.md", 1_000],
      [3, "moss", "read", "A.md", 1_000 + PRESENCE_S * 1000 + 1],
    );
    expect(steps(events, chainLinked).map((s) => [s.from, s.to])).toEqual([
      [null, "Home.md"],
      [null, "A.md"],
    ]);
  });

  test("the gap counts from the agent's latest event on a note, a repeat included", () => {
    const events = stream(
      [1, "moss", "read", "Home.md", 0],
      [2, "moss", "read", "Home.md", 15_000],
      [3, "moss", "read", "A.md", 30_000],
    );
    expect(steps(events, chainLinked).map((s) => s.from)).toEqual([null, "Home.md"]);
  });

  test("each agent and session queues on its own; Praetorium's own names make no steps", () => {
    const events = stream(
      [1, "moss", "read", "Home.md", 0],
      [2, "tide", "read", "C.md", 0],
      [3, "moss", "read", "A.md", 100],
      [4, "tide", "read", "D.md", 100],
      [5, "external", "external_change", "B.md", 100],
      [6, "hub", "read", "E.md", 100],
    );
    const hops = schedule(steps(events, chainLinked));
    expect(hops.filter((h) => h.from !== null).map((h) => [h.agent, h.start])).toEqual([
      ["moss", T0 + 100], // neither waits for the other
      ["tide", T0 + 100],
    ]);
  });

  test("a trail keeps only the last TRAIL_HOPS hops", () => {
    const notes = ["Home.md", "A.md", "B.md", "C.md", "D.md", "E.md", "D.md", "C.md", "B.md"];
    const events = stream(...notes.map((note, i): [number, string, string, string, number] => [i + 1, "moss", "read", note, i * 1000]));
    const hops = schedule(steps(events, chainLinked));
    const [trail] = trails(hops, T0 + 20_000, noOne);
    expect(trail?.segments).toHaveLength(TRAIL_HOPS);
    expect(trail?.segments.map((s) => `${s.from}>${s.to}`)).toEqual([
      "C.md>D.md",
      "D.md>E.md",
      "E.md>D.md",
      "D.md>C.md",
      "C.md>B.md",
    ]);
  });

  test("reduced motion: every step takes no time, so the badge is straight on the note", () => {
    const hops = schedule(steps(fiveQuickReads(), chainLinked), true);
    expect(hops.every((hop) => hop.start === hop.end)).toBe(true);
    expect(hops.map((hop) => hop.start)).toEqual(CHAIN.map((_, i) => T0 + i * 200)); // nothing queues
    const [trail] = trails(hops, T0 + 450, noOne);
    expect(trail?.badge).toMatchObject({ from: "A.md", to: "B.md", progress: 1 });
    expect(trail?.segments.every((s) => s.progress === 1)).toBe(true); // drawn still
  });

  test("a tab hidden through a burst finds it played: the badge is on the last note, the trail drawn", () => {
    const hops = schedule(steps(fiveQuickReads(), chainLinked));
    const [trail] = trails(hops, T0 + 60_000, noOne); // a minute later, the first frame since
    expect(trail?.badge.to).toBe("E.md");
    expect(trail?.badge.progress).toBe(1);
    expect(trail?.segments).toHaveLength(5);
  });

  test("a reloaded page rebuilds trails from the backlog, still: old steps keep their own times", () => {
    const now = T0 + 60_000;
    const timed = arrived(steps(fiveQuickReads(), chainLinked), new Map(), now); // all older than ARRIVAL_WINDOW_MS
    const hops = schedule(timed);
    expect(hops.every((hop) => hop.end <= now)).toBe(true); // nothing left to play
    expect(trails(hops, now, noOne)[0]?.segments.map((s) => s.progress)).toEqual([1, 1, 1, 1, 1]);
  });

  test("the badge stays while its agent is present, then fades with its ring; the trail outlasts it", () => {
    const hops = schedule(steps(fiveQuickReads(), chainLinked));
    const done = hops[hops.length - 1]?.end ?? 0;
    const lastSeen = () => T0 + 10_000; // its latest event, of any kind
    expect(trails(hops, T0 + 25_000, lastSeen)[0]?.badge.alpha).toBe(1);
    expect(trails(hops, T0 + 10_000 + (PRESENCE_S + RING_FADE_S / 2) * 1000, lastSeen)[0]?.badge.alpha).toBeCloseTo(0.5);
    const [gone] = trails(hops, done + (PRESENCE_S + RING_FADE_S) * 1000 + 1, noOne);
    expect(gone?.badge.alpha).toBe(0);
    expect(gone?.segments).toHaveLength(5);
  });

  test("crowding: past CROWD trails, those that moved longest ago dim first", () => {
    const agents = ["a1", "a2", "a3", "a4", "a5"];
    const events = stream(
      ...agents.flatMap((agent, i): [number, string, string, string, number][] => [
        [i * 2 + 1, agent, "read", "Home.md", i * 1000],
        [i * 2 + 2, agent, "read", "A.md", i * 1000 + 100],
      ]),
    );
    const got = trails(schedule(steps(events, chainLinked)), T0 + 10_000, noOne);
    expect(got.map((t) => t.agent)).toEqual(["a5", "a4", "a3", "a2", "a1"]); // newest movers first
    expect(got.map((t) => t.dim)).toEqual([1, 1, 1, 0.75, 0.5]);
    expect(got.slice(0, CROWD).every((t) => t.dim === 1)).toBe(true);
  });

  test("ease starts and stops gently and stays in 0…1", () => {
    expect([ease(-1), ease(0), ease(0.5), ease(1), ease(2)]).toEqual([0, 0, 0.5, 1, 1]);
    expect(ease(0.1)).toBeLessThan(0.1);
    expect(ease(0.9)).toBeGreaterThan(0.9);
  });
});

describe("afterglow", () => {
  test("a note read or written glows from its newest touch, fading over AFTERGLOW_MS", () => {
    const record = new Map<string, Touch>();
    const newest = recordTouches(record, stream([1, "moss", "read", "A.md", 0], [2, "moss", "append", "B.md", 60_000]), 0);
    expect(newest).toBe(2);
    expect(glows(record, T0 + 60_000)).toEqual([
      { note: "A.md", alpha: 0.8, wrote: false },
      { note: "B.md", alpha: 1, wrote: true },
    ]);
    expect(glows(record, T0 + AFTERGLOW_MS / 2)[0]?.alpha).toBeCloseTo(0.5);
    expect(glows(record, T0 + AFTERGLOW_MS + 1).map((g) => g.note)).toEqual(["B.md"]);
    expect(record.has("A.md")).toBe(false); // gone out: dropped
  });

  test("audit l5: a write that arrives after a newer read still marks the note written, and keeps the read's time", () => {
    const record = new Map<string, Touch>();
    // the read (seq 1) is stamped later than the write (seq 2): two agents' clocks, or a write's slow commit
    recordTouches(record, stream([1, "moss", "read", "A.md", 1_000], [2, "wren", "append", "A.md", 500]), 0);
    expect(record.get("A.md")).toEqual({ at: T0 + 1_000, wrote: true });
  });

  test("the record outlives the feed, folds each event once, and keeps a write's mark while it glows", () => {
    const record = new Map<string, Touch>();
    let after = recordTouches(record, stream([1, "moss", "append", "A.md", 0]), 0);
    after = recordTouches(record, stream([1, "moss", "append", "A.md", 0], [2, "moss", "read", "A.md", 1_000]), after);
    expect(after).toBe(2);
    expect(record.get("A.md")).toEqual({ at: T0 + 1_000, wrote: true }); // read after a write: still marked written
    expect(recordTouches(record, [], after)).toBe(2); // the feed moved on without them
    const [glow] = glows(record, T0 + 2_000);
    expect(glow?.note).toBe("A.md");
    expect(glow?.wrote).toBe(true);
    expect(glow?.alpha).toBeCloseTo(1, 2);
  });

  test("leases, searches and Praetorium's own names don't glow; an engine clock ahead doesn't brighten a glow", () => {
    const record = new Map<string, Touch>();
    recordTouches(
      record,
      stream(
        [1, "moss", "lease", "A.md", 0],
        [2, "moss", "search", null, 0],
        [3, "external", "external_change", "B.md", 0],
        [4, "moss", "read", "C.md", 5_000],
      ),
      0,
    );
    expect(glows(record, T0).map((g) => [g.note, g.alpha])).toEqual([["C.md", 1]]);
  });
});

describe("flash on save", () => {
  test("a revision flashes once, for FLASH_MS, from when it arrives; a read or a deletion doesn't", () => {
    const events = stream(
      [1, "moss", "read", "A.md", 0],
      [2, "moss", "append", "B.md", 0],
      [3, "external", "external_change", "C.md", 0],
      [4, "external", "external_change", "D.md", 0],
    );
    events[0] = { ...(events[0] as VaultEvent), detail: { hash: null, deleted: true } }; // D.md was deleted
    const all = arrived(revisions(events), new Map(), T0 + 100);
    expect(all.map((r) => r.note)).toEqual(["B.md", "C.md"]);
    expect(flashes(all, T0 + 100)).toEqual([
      { note: "B.md", progress: 0 },
      { note: "C.md", progress: 0 },
    ]);
    expect(flashes(all, T0 + 100 + FLASH_MS / 2)[0]?.progress).toBeCloseTo(0.5);
    expect(flashes(all, T0 + 100 + FLASH_MS)).toEqual([]);
    expect(flashes(all, T0 + 100, true)).toEqual([]); // reduced motion: none
  });

  test("the backlog loaded at the start doesn't flash", () => {
    const all = arrived(revisions(stream([1, "moss", "write", "A.md", 0])), new Map(), T0 + 60_000);
    expect(flashes(all, T0 + 60_000)).toEqual([]);
  });
});

describe("audit L5: Praetorium's own names aren't agents at work", () => {
  test("an outside edit, a git sync or the hub rings no note and takes no step, in any letter case", () => {
    const got = rings(
      seen(
        event(1, "external", "external_change", "A.md", 0),
        event(2, "praetorium", "sync", "B.md", 0),
        event(3, "Hub", "read", "C.md", 0),
        event(4, "moss", "read", "D.md", 0),
      ),
      T0 + 1_000,
    );
    expect(got.map(({ note, agents }) => [note, agents])).toEqual([["D.md", ["moss"]]]);
    const linked = () => true;
    const hub = [event(5, "HUB", "read", "A.md", 1), event(6, "HUB", "read", "B.md", 2)].reverse();
    expect(steps(hub, linked)).toEqual([]);
    expect(["external", "PRAETORIUM", "hub", "moss", "hubert"].map(atWork)).toEqual([false, false, false, true, true]);
  });
});

import { describe, expect, test } from "vitest";
import type { VaultEvent } from "../event.ts";
import { PRESENCE_S, type Sighting, sightingOf } from "../presence.ts";
import {
  ARRIVAL_WINDOW_MS,
  arrived,
  atWork,
  PULSE_MS,
  pulses,
  RING_FADE_S,
  ringAlpha,
  rings,
  WALK_KINDS,
  walks,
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

describe("walks and pulses", () => {
  const edges = new Set(["Home.md|A.md", "A.md|B.md"]);
  const linked = (a: string, b: string) => edges.has(`${a}|${b}`) || edges.has(`${b}|${a}`);

  test("reading or writing a linked note within PRESENCE_S of the last, in one session, walks the edge", () => {
    const events = [
      event(1, "moss", "read", "Home.md", 0),
      event(2, "moss", "read", "A.md", 2), // Home → A
      event(3, "moss", "append", "B.md", 3), // A → B, a write
      event(4, "moss", "read", "Home.md", 4), // B → Home: no edge
    ].reverse(); // the stream keeps them newest first
    expect(walks(events, linked).map(({ seq, from, to }) => [seq, from, to])).toEqual([
      [2, "Home.md", "A.md"],
      [3, "A.md", "B.md"],
    ]);
  });

  test("not a walk: another agent's step, the same note again, too late, or a lease, wait or search between", () => {
    const events = [
      event(1, "moss", "read", "Home.md", 0),
      event(2, "tide", "read", "A.md", 1), // another agent
      event(3, "moss", "read", "Home.md", 2), // the same note
      event(4, "moss", "lease", "A.md", 3), // a lease isn't a step...
      event(5, "moss", "search", null, 4), // ...nor a search
      event(6, "moss", "read", "A.md", 2 + PRESENCE_S + 1), // too long after Home
    ].reverse();
    expect(walks(events, linked)).toEqual([]);
    expect(WALK_KINDS.has("read") && WALK_KINDS.has("append") && !WALK_KINDS.has("lease")).toBe(true);
    expect(WALK_KINDS.has("wait") || WALK_KINDS.has("neighbors")).toBe(false);
  });

  test("the same agent in two sessions walks in each on its own", () => {
    const other = { ...event(2, "moss", "read", "A.md", 1), session: "moss-2" };
    expect(walks([other, event(1, "moss", "read", "Home.md", 0)], linked)).toEqual([]);
  });

  test("a walk pulses once, for PULSE_MS, with its progress", () => {
    const [walk] = walks([event(2, "moss", "read", "A.md", 1), event(1, "moss", "read", "Home.md", 0)], linked);
    expect(walk).toBeDefined();
    if (walk === undefined) return;
    expect(pulses([walk], walk.at - 1)).toEqual([]);
    expect(pulses([walk], walk.at + PULSE_MS / 4)[0]?.progress).toBeCloseTo(0.25);
    expect(pulses([walk], walk.at + PULSE_MS)).toEqual([]);
  });

  test("a walk pulses from when it arrives, even if the engine's clock seems a little ahead; the backlog doesn't", () => {
    const walk = { seq: 7, agent: "moss", role: "dev", from: "Home.md", to: "A.md", at: T0 + 800 }; // looks 0.8 s ahead
    const seen = new Map<number, number>();
    const [now] = arrived([walk], seen, T0);
    expect(now?.at).toBe(T0);
    expect(pulses(now === undefined ? [] : [now], T0)[0]?.progress).toBe(0); // starts at once
    expect(arrived([walk], seen, T0 + 500)[0]?.at).toBe(T0); // the first sight holds
    const old = { ...walk, seq: 8, at: T0 - ARRIVAL_WINDOW_MS - 1 };
    expect(arrived([old], seen, T0)[0]).toBe(old); // from the backlog: its own time, long past
    expect(pulses([old], T0)).toEqual([]);
  });

  test("audit L8: the walks remembered are only those still in the feed, so the memory doesn't grow", () => {
    const seen = new Map<number, number>();
    for (let seq = 1; seq <= 2_000; seq += 1) {
      const feed = [seq - 1, seq].filter((n) => n > 0); // the feed moves on: older walks fall out of it
      arrived(
        feed.map((n) => ({ seq: n, agent: "moss", role: "dev", from: "Home.md", to: "A.md", at: T0 + n })),
        seen,
        T0 + seq,
      );
    }
    expect([...seen.keys()]).toEqual([1_999, 2_000]);
  });
});

describe("audit L5: Praetorium's own names aren't agents at work", () => {
  test("an outside edit, a git sync or the hub rings no note and walks no edge, in any letter case", () => {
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
    const steps = [event(5, "HUB", "read", "A.md", 1), event(6, "HUB", "read", "B.md", 2)].reverse();
    expect(walks(steps, linked)).toEqual([]);
    expect(["external", "PRAETORIUM", "hub", "moss", "hubert"].map(atWork)).toEqual([false, false, false, true, true]);
  });
});

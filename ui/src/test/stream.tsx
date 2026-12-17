// The event stream as a screen reads it (`EventsContext`), driven by the test, and events to push into it.
import { act, render } from "@testing-library/react";
import type { ReactNode } from "react";
import type { VaultEvent } from "../event.ts";
import { type EventClient, type EventsSnapshot, FEED_SIZE } from "../events.ts";
import { EventsContext } from "../live.ts";
import { type Sighting, sight, sightingOf } from "../presence.ts";

/** The event stream as the screen reads it, set by the test: `push` adds events, newest last, and keeps the latest
 * `FEED_SIZE`, as the shell's feed does. */
export function stream() {
  let snapshot: EventsSnapshot = {
    connection: "live",
    events: [],
    sightings: new Map(),
    profiles: [],
    backlog: 0,
  };
  const listeners = new Set<() => void>();
  const client = {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
  } as unknown as EventClient;
  return {
    client,
    connect(connection: EventsSnapshot["connection"]) {
      snapshot = { ...snapshot, connection };
      act(() => {
        for (const listener of listeners) listener();
      });
    },
    /** The vault's agent profiles, as the stream keeps them (`GET /agents`). */
    profiles(profiles: EventsSnapshot["profiles"]) {
      snapshot = { ...snapshot, profiles };
      act(() => {
        for (const listener of listeners) listener();
      });
    },
    push(...events: VaultEvent[]) {
      const sightings = new Map<string, Sighting>(snapshot.sightings);
      for (const event of events) sight(sightings, sightingOf(event));
      snapshot = {
        ...snapshot,
        events: [...events].reverse().concat(snapshot.events).slice(0, FEED_SIZE),
        sightings,
      };
      act(() => {
        for (const listener of listeners) listener();
      });
    },
  };
}

export function show(ui: ReactNode, events = stream()) {
  return {
    ...render(<EventsContext value={events.client}>{ui}</EventsContext>),
    events,
  };
}

let seq = 0;
export function event(agent: string, kind: string, note: string | null, detail: Record<string, unknown> = {}): VaultEvent {
  seq += 1;
  const ts = new Date(Date.now() - 5_000 + seq).toISOString(); // one ms apart: the newest is the last pushed
  return {
    v: 1,
    seq,
    ts,
    agent,
    role: "dev",
    session: `${agent}-1`,
    kind,
    note,
    section: null,
    detail,
  };
}

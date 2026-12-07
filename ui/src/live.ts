// How screens reach the one event stream: the shell owns the `EventClient` and hands it down in `EventsContext`.
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { engineSkewMs } from "./api.ts";
import type { EventClient, EventsSnapshot } from "./events.ts";
import { type AgentPresence, presenceOf } from "./presence.ts";

export const EventsContext = createContext<EventClient | null>(null);

export function useEvents(): EventsSnapshot {
  const client = useContext(EventsContext);
  if (client === null) throw new Error("useEvents needs an EventsContext");
  return useSyncExternalStore(client.subscribe, client.getSnapshot);
}

export const TICK_MS = 1_000;

/** The time now, again every `everyMs`: presence turns idle as time passes, with no new event. */
export function useNow(everyMs: number = TICK_MS): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, everyMs);
    return () => {
      window.clearInterval(timer);
    };
  }, [everyMs]);
  return now;
}

/** Each agent seen in the last hour, newest first, with its state now in the engine's time. */
export function usePresence(): AgentPresence[] {
  const { sightings } = useEvents();
  const now = useNow();
  return useMemo(() => presenceOf(sightings.values(), now, engineSkewMs()), [sightings, now]);
}

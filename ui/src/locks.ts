// Every edit lock held and every wait queued (`GET /leases` without a note), asked again whenever a lock changes hands
// anywhere (a lease, release, expire or wait event): for the agent pages and the palette's live leases dialog (Task 3g).
// A lock whose holder died lapses with no event until something purges it, so the locks are also asked for again when
// the soonest one runs out (`GET /leases` purges it); and their time left is counted on the engine's clock, which
// a phone or another machine may not share (3g audit L5).
import { useEffect, useState } from "react";
import { api, engineSkewMs, type LeaseHeld, type LeaseWaiter } from "./api.ts";
import { useEvents } from "./live.ts";

export const LOCK_KINDS: ReadonlySet<string> = new Set([
  "lease",
  "release",
  "expire",
  "wait",
]);

export interface Locks {
  held: LeaseHeld[];
  waiting: LeaseWaiter[];
}

export const LAPSED_RETRY_MS = 5_000; // a lock past its time that the engine still lists: asked about again after this

/** How long a lock has left, in ms, at the browser's time `now`: on the engine's clock. */
export function timeLeft(expires: string, now: number): number {
  return Date.parse(expires) - (now - engineSkewMs());
}

/** The locks now, or null until the engine answers (and after a failure, until the next change). */
export function useLocks(): Locks | null {
  const { events } = useEvents();
  const changed = events.find((event) => LOCK_KINDS.has(event.kind))?.seq ?? 0;
  const [lapsed, setLapsed] = useState(0); // how many times the soonest lock ran out
  const [locks, setLocks] = useState<Locks | null>(null);
  useEffect(() => {
    if (locks === null || locks.held.length === 0) return;
    const soonest = Math.min(...locks.held.map((lease) => timeLeft(lease.expires, Date.now())));
    if (!Number.isFinite(soonest)) return;
    const timer = window.setTimeout(
      () => {
        setLapsed((n) => n + 1);
      },
      soonest > 0 ? soonest + 500 : LAPSED_RETRY_MS,
    );
    return () => {
      window.clearTimeout(timer);
    };
  }, [locks]);
  useEffect(() => {
    let live = true;
    api.allLeases().then(
      ({ leases, waiting }) => {
        if (live) setLocks({ held: leases, waiting });
      },
      () => undefined, // say nothing rather than something wrong
    );
    return () => {
      live = false;
    };
  }, [changed, lapsed]);
  return locks;
}

// The newest change to the vault, once changes pause (Task 3e): what the tree and the backlinks are asked again after,
// so a burst of writes is one fetch. With `kinds`, only events of those kinds count: the reading view reads a note
// again after the vault's shape changes (`SHAPE_KINDS`), since a note created, renamed or deleted elsewhere can
// change where its links lead without any event naming it (audit M2).
import { useEffect, useMemo, useState } from "react";
import type { VaultEvent } from "../event.ts";
import { GRAPH_KINDS, REFETCH_DEBOUNCE_MS } from "../graph/refresh.ts";
import { useEvents } from "../live.ts";

/** Notes coming, going or moving: a create or draft, a rename, a change made outside Praetorium (a file added or
 * deleted there, among others). */
export const SHAPE_KINDS: ReadonlySet<string> = new Set(["create", "draft", "rename", "external_change"]);

/** The seq of the newest event of one of `kinds`, or 0. */
export function latestOf(events: readonly VaultEvent[], kinds: ReadonlySet<string>): number {
  let latest = 0;
  for (const event of events) if (kinds.has(event.kind) && event.seq > latest) latest = event.seq;
  return latest;
}

export function useSettledChange(kinds: ReadonlySet<string> = GRAPH_KINDS): number {
  const { events } = useEvents();
  const change = useMemo(() => latestOf(events, kinds), [events, kinds]);
  const [settled, setSettled] = useState(change);
  useEffect(() => {
    if (change === settled) return;
    const timer = window.setTimeout(() => {
      setSettled(change);
    }, REFETCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [change, settled]);
  return settled;
}

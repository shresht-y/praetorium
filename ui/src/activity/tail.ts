// A screen's own rows of the event log, kept current from the stream (3g audit M2): one `GET /events` answer, then
// each newer event the stream brings that the screen wants, on top. The rows are the screen's to keep: the shell's
// feed holds only the vault's latest FEED_SIZE events, so rows read from it vanished once that many more had come.
// If the stream brought more than the feed kept between two looks, some wanted event may have gone by unseen: the
// screen asks the engine again rather than guess.
import { useCallback, useContext, useEffect, useState } from "react";
import type { VaultEvent } from "../event.ts";
import { FEED_SIZE } from "../events.ts";
import { EventsContext } from "../live.ts";

export interface Caught {
  rows: VaultEvent[]; // newest first
  seen: number; // the newest seq looked at
  trimmed: boolean; // older rows were let go to stay within the cap
  gap: boolean; // the feed no longer reaches back to `seen`: events in between went by unseen
}

/** `rows` brought up to date with the feed (newest first): the feed's events after `seen` that `wants` takes go on
 * top. New rows never grow the list past `cap` (or past its length, if pages asked for already made it longer): the
 * oldest go instead. `gap` is checked only once the rows have looked at the feed before. */
export function absorb(
  rows: VaultEvent[],
  seen: number,
  feed: readonly VaultEvent[],
  wants: (event: VaultEvent) => boolean,
  cap: number,
  checkGap = true,
): Caught {
  let newest = 0;
  let oldest = Infinity;
  for (const { seq } of feed) {
    newest = Math.max(newest, seq);
    oldest = Math.min(oldest, seq);
  } // by seq, not place: nothing here relies on the feed's order
  if (newest <= seen) return { rows, seen, trimmed: false, gap: false };
  const gap = checkGap && feed.length >= FEED_SIZE && oldest > seen + 1;
  const top = Math.max(seen, rows[0]?.seq ?? 0); // shown once, whatever the feed repeats
  const added = feed
    .filter((event) => event.seq > top && wants(event))
    .sort((a, b) => b.seq - a.seq);
  if (added.length === 0) return { rows, seen: newest, trimmed: false, gap };
  const all = [...added, ...rows];
  const limit = Math.max(cap, rows.length);
  return {
    rows: all.length > limit ? all.slice(0, limit) : all,
    seen: newest,
    trimmed: all.length > limit,
    gap,
  };
}

export type LiveRows =
  | { status: "loading" }
  | { status: "failed"; message: string }
  | { status: "ready"; rows: VaultEvent[]; full: boolean }; // full: older rows exist that aren't here

interface State<K> {
  key: K;
  asked: number; // how many times the engine was asked again after a gap
  seen: number;
  rows: LiveRows;
}

/** The rows for `key`: `load(key)` asks the engine (at most `limit` rows), `wants(event, key)` says whether a newer
 * event joins them (the engine's rule for the same query), and `cap` bounds what new events grow them to. Pass
 * `load` and `wants` from the module's top level: a new function asks again. `extend` adds an older page. */
export function useLiveRows<K>(
  key: K,
  load: (key: K) => Promise<VaultEvent[]>,
  wants: (event: VaultEvent, key: K) => boolean,
  limit: number,
  cap: number,
): { rows: LiveRows; extend: (older: VaultEvent[], full: boolean) => void } {
  const client = useContext(EventsContext);
  if (client === null) throw new Error("useLiveRows needs an EventsContext");
  const [state, setState] = useState<State<K> | null>(null);
  const asked = state?.key === key ? state.asked : 0;

  useEffect(() => {
    let live = true;
    load(key).then(
      (events) => {
        if (!live) return;
        // events the stream brought while the engine answered join now; there is nothing earlier to have missed
        const caught = absorb(
          events,
          events[0]?.seq ?? 0,
          client.getSnapshot().events,
          (event) => wants(event, key),
          cap,
          false,
        );
        setState({
          key,
          asked,
          seen: caught.seen,
          rows: {
            status: "ready",
            rows: caught.rows,
            full: events.length >= limit || caught.trimmed,
          },
        });
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (live) setState({ key, asked, seen: 0, rows: { status: "failed", message } });
      },
    );
    return () => {
      live = false;
    };
  }, [client, key, asked, load, wants, limit, cap]);

  useEffect(
    () =>
      client.subscribe(() => {
        const feed = client.getSnapshot().events;
        setState((s) => {
          if (s?.key !== key || s.rows.status !== "ready") return s;
          const caught = absorb(s.rows.rows, s.seen, feed, (event) => wants(event, key), cap);
          if (caught.gap) return { ...s, asked: s.asked + 1, seen: caught.seen }; // ask again; the rows stay till then
          if (caught.seen === s.seen) return s;
          return {
            ...s,
            seen: caught.seen,
            rows: { status: "ready", rows: caught.rows, full: s.rows.full || caught.trimmed },
          };
        });
      }),
    [client, key, wants, cap],
  );

  const extend = useCallback(
    (older: VaultEvent[], full: boolean) => {
      setState((s) =>
        s?.key === key && s.rows.status === "ready"
          ? { ...s, rows: { status: "ready", rows: [...s.rows.rows, ...older], full } }
          : s,
      );
    },
    [key],
  );

  const rows: LiveRows = state?.key === key ? state.rows : { status: "loading" };
  return { rows, extend };
}

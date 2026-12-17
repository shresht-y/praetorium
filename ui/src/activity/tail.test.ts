// A screen's own rows, kept current from the stream (3g audit M2): `absorb`'s rules on their own.
import { describe, expect, test } from "vitest";
import type { VaultEvent } from "../event.ts";
import { FEED_SIZE } from "../events.ts";
import { vaultEvent } from "../test/fakeEventSource.ts";
import { absorb } from "./tail.ts";

const reads = (from: number, to: number, agent = "Iris"): VaultEvent[] =>
  Array.from({ length: to - from + 1 }, (_, i) => vaultEvent(to - i, agent, "read")); // newest first
const seqs = (rows: readonly VaultEvent[]) => rows.map((e) => e.seq);
const finch = (e: VaultEvent) => e.agent === "Finch";
const any = () => true;

describe("absorb", () => {
  test("M2: the feed's newer events that are wanted go on top, once", () => {
    const rows = reads(1, 2, "Finch");
    const feed = [vaultEvent(5, "Finch", "append"), vaultEvent(4, "Iris", "read"), ...rows];
    const caught = absorb(rows, 2, feed, finch, 100);
    expect(seqs(caught.rows)).toEqual([5, 2, 1]);
    expect(caught).toMatchObject({ seen: 5, trimmed: false, gap: false });
    expect(absorb(caught.rows, caught.seen, feed, finch, 100).rows).toBe(caught.rows); // nothing new: the same rows
  });

  test("M2: new rows don't grow the list past the cap, or past pages already asked for; the oldest go", () => {
    const caught = absorb(reads(1, 3), 3, reads(1, 6), any, 4);
    expect(seqs(caught.rows)).toEqual([6, 5, 4, 3]);
    expect(caught.trimmed).toBe(true);
    const long = reads(1, 10); // ten rows, the cap four: it stays at ten
    expect(seqs(absorb(long, 10, reads(1, 12), any, 4).rows)).toEqual(seqs(reads(3, 12)));
  });

  test("M2: a gap once the feed no longer reaches back to what was seen; none on the first look", () => {
    const feed = reads(102, 101 + FEED_SIZE); // full, and starting well after 1
    expect(absorb([], 1, feed, any, 1000).gap).toBe(true);
    expect(absorb([], 1, feed, any, 1000, false).gap).toBe(false);
    expect(absorb([], 101, feed, any, 1000).gap).toBe(false); // it starts right after what was seen
  });

  test("by seq, whatever the feed's order", () => {
    const feed = [vaultEvent(3, "Finch", "read"), vaultEvent(5, "Finch", "read"), vaultEvent(4, "Finch", "read")];
    const caught = absorb([], 2, feed, finch, 100);
    expect(seqs(caught.rows)).toEqual([5, 4, 3]);
    expect(caught.seen).toBe(5);
  });
});

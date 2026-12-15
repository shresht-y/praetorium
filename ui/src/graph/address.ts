// A note to pick in the live graph, from another screen (Task 3g: an agent page's "View in graph"). The address names
// it (`/app/graph?note=<path>`); the graph picks and centres it once it is drawn, then drops it from the address, so
// the pick is the reader's again. The graph pane stays mounted, so it is handed over through this store too.
import { useSyncExternalStore } from "react";
import { go, onAddressChange } from "../navigate.ts";

const PATH = "/app/graph";

function fromAddress(): string | null {
  if (location.pathname !== PATH && location.pathname !== `${PATH}/`)
    return null;
  const note = new URLSearchParams(location.search).get("note");
  return note === null || note === "" ? null : note;
}

let pending: string | null = fromAddress();
const listeners = new Set<() => void>();

function set(note: string | null): void {
  if (note === pending) return;
  pending = note;
  for (const listener of listeners) listener();
}

let following: (() => void) | null = null;
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  following ??= onAddressChange(() => {
    const note = fromAddress();
    if (note !== null) set(note);
  });
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      following?.();
      following = null;
    }
  };
}

/** The address of the graph with a note to pick. */
export function graphPathFor(note: string): string {
  return `${PATH}?${new URLSearchParams({ note }).toString()}`;
}

/** Open the live graph with `note` picked and centred. */
export function showInGraph(note: string): void {
  set(note);
  go(graphPathFor(note));
}

/** The note waiting to be picked, or null. */
export function usePendingPick(): string | null {
  return useSyncExternalStore(subscribe, () => pending);
}

/** The graph has picked it: forget it, and take it out of the address. */
export function pickedFromAddress(): void {
  set(null);
  if (location.pathname === PATH && location.search !== "")
    history.replaceState(null, "", PATH);
}

/** For tests: what a fresh page would read. */
export function resetPendingPick(): void {
  set(fromAddress());
}

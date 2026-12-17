// Moving to another screen's address from inside a screen (Task 3g): a step in history, then the navigate event, on
// which the shell brings forward the screen the address names. Screens that stay mounted in their panes (the graph,
// the log, the agents) read what they need from the address on the same event.
import { NAVIGATE_EVENT } from "./notes/current.ts";

export function go(
  url: string,
  { replace = false }: { replace?: boolean } = {},
): void {
  if (location.pathname + location.search + location.hash !== url) {
    if (replace) history.replaceState(null, "", url);
    else history.pushState(null, "", url);
  }
  window.dispatchEvent(new Event(NAVIGATE_EVENT));
}

/** Calls `listener` when the address changes: Back and Forward, or `go`. Returns the unsubscribe. */
export function onAddressChange(listener: () => void): () => void {
  window.addEventListener("popstate", listener);
  window.addEventListener(NAVIGATE_EVENT, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(NAVIGATE_EVENT, listener);
  };
}

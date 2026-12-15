// The agent whose page the Agents screen shows (Task 3g), or null for the list. The address names it while the Agents
// screen is current (`/app/agents/<name>`, the name URL-encoded), so a reload, a link or Back shows it; the pane keeps
// it while another screen is current, and the rail goes back to it.
import { useSyncExternalStore } from "react";
import { go, onAddressChange } from "../navigate.ts";

const LIST = "/app/agents";
const PREFIX = `${LIST}/`;

// A name that is all dots can't be a path segment: the browser resolves `..` (and `%2E%2E`, by the URL standard) to
// the folder above. Those names go in the query instead (3g audit L4).
const DOTS = new Set([".", ".."]);

/** The agent an address names (`/app/agents/Finch`, or `/app/agents?name=..` for a name of dots), or null: the
 * list, a malformed escape or another screen. */
export function agentFromPath(pathname: string, search = ""): string | null {
  const dots = new URLSearchParams(search).get("name");
  if ((pathname === LIST || pathname === PREFIX) && dots !== null && DOTS.has(dots)) return dots;
  if (!pathname.startsWith(PREFIX)) return null;
  const rest = pathname.slice(PREFIX.length).replace(/\/+$/u, "");
  if (rest === "" || rest.includes("/")) return null;
  try {
    return decodeURIComponent(rest);
  } catch {
    return null;
  }
}

/** The address of an agent's page; the list's for null. */
export function pathForAgent(name: string | null): string {
  if (name === null) return LIST;
  return DOTS.has(name) ? `${LIST}?name=${name}` : PREFIX + encodeURIComponent(name);
}

const onAgents = (pathname: string) =>
  pathname === LIST || pathname.startsWith(PREFIX);

let current: string | null = onAgents(location.pathname)
  ? agentFromPath(location.pathname, location.search)
  : null;
const listeners = new Set<() => void>();

function set(name: string | null): void {
  if (name === current) return;
  current = name;
  for (const listener of listeners) listener();
}

let following: (() => void) | null = null;
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  following ??= onAddressChange(() => {
    if (onAgents(location.pathname)) set(agentFromPath(location.pathname, location.search)); // another screen's address: kept
  });
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      following?.();
      following = null;
    }
  };
}

export function currentAgent(): string | null {
  return current;
}

/** The agent whose page is shown, or null for the list. */
export function useCurrentAgent(): string | null {
  return useSyncExternalStore(subscribe, currentAgent);
}

/** Show an agent's page (or the list, for null) and bring the Agents screen forward. */
export function openAgent(name: string | null): void {
  set(name);
  go(pathForAgent(name));
}

/** For tests: forget the agent shown, as a fresh page would. */
export function resetAgent(): void {
  set(onAgents(location.pathname) ? agentFromPath(location.pathname, location.search) : null);
}

// The note open in the Notes screen (Task 3e). The URL names it while the Notes screen is the current one
// (`/app/notes/<vault path>`, each segment URL-encoded), so a reload, a link or Back opens it; the Notes pane keeps it
// while another screen is current, and the browser remembers it for the next visit. Opening a note from anywhere (the
// graph, a link, the quick switcher) goes through `openNote`, which also brings the Notes screen forward.
import { useSyncExternalStore } from "react";
import { rememberOpened } from "./recent.ts";

export const NOTE_KEY = "praetorium.note.v1";
export const NAVIGATE_EVENT = "praetorium:navigate"; // the shell shows the screen the new URL names
const PREFIX = "/app/notes/";

/** The vault path a URL path names (`/app/notes/Knowledge/SQLite.md`), or null for any other path. */
export function notePathFromLocation(pathname: string): string | null {
  if (!pathname.startsWith(PREFIX)) return null;
  const rest = pathname.slice(PREFIX.length).replace(/\/+$/, "");
  if (rest === "") return null;
  try {
    return rest.split("/").map(decodeURIComponent).join("/");
  } catch {
    return null; // a malformed escape
  }
}

/** The URL path that opens a note in the Notes screen; `/app/notes` without one. */
export function pathForNote(path: string | null): string {
  return path === null ? "/app/notes" : PREFIX + path.split("/").map(encodeURIComponent).join("/");
}

function remembered(storage: Storage | undefined): string | null {
  try {
    return storage?.getItem(NOTE_KEY) ?? null;
  } catch {
    return null; // storage refused (a private window, a policy)
  }
}

/** The note open when the app starts: the one the URL names (opened as much as by a click: it counts as recent),
 * else the one this browser had open. */
function initial(): string | null {
  const named = notePathFromLocation(location.pathname);
  if (named !== null) rememberOpened(named);
  return named ?? remembered(globalThis.localStorage);
}

let current: string | null = initial();
const listeners = new Set<() => void>();

function set(path: string | null): void {
  if (path !== null) rememberOpened(path); // the quick switcher's recent notes, even when it was open already
  if (path === current) return;
  current = path;
  try {
    if (path === null) localStorage.removeItem(NOTE_KEY);
    else localStorage.setItem(NOTE_KEY, path);
  } catch {
    // not remembered
  }
  for (const listener of listeners) listener();
}

export function currentNote(): string | null {
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The note open in the Notes screen, or null. */
export function useCurrentNote(): string | null {
  return useSyncExternalStore(subscribe, currentNote);
}

/** Open a note in the Notes screen and bring it forward: a step in history, unless `replace` (a rename followed).
 * `anchor` (a heading's text, or `^id` for a block) is where the reading view scrolls to: the URL's hash. */
export function openNote(
  path: string,
  { replace = false, anchor = null }: { replace?: boolean; anchor?: string | null } = {},
): void {
  set(path);
  const url = pathForNote(path) + (anchor === null ? "" : `#${encodeURIComponent(anchor)}`);
  if (location.pathname + location.hash !== url) {
    if (replace) history.replaceState(null, "", url);
    else history.pushState(null, "", url);
  }
  window.dispatchEvent(new Event(NAVIGATE_EVENT));
}

/** The open note was renamed (an agent's rename): the Notes screen holds it under its new name. Unlike `openNote`, it
 * brings no screen forward and adds no step to history (audit M1): with Notes in front, its URL takes the new name in
 * place, anchor kept; with another screen in front, that screen and its URL stay, and Notes shows the new name when
 * it is picked. */
export function followRename(path: string): void {
  set(path);
  if (notePathFromLocation(location.pathname) !== null) history.replaceState(null, "", pathForNote(path) + location.hash);
}

/** Follow the URL after Back or Forward: a notes URL names the open note. */
export function followLocation(): void {
  const path = notePathFromLocation(location.pathname);
  if (path !== null) set(path);
}

/** Forget the open note (it was deleted): the Notes screen shows the tree alone. */
export function closeNote(): void {
  set(null);
  if (notePathFromLocation(location.pathname) !== null) history.replaceState(null, "", pathForNote(null));
}

/** The anchor the URL names in the open note (its hash, decoded), or null. */
export function anchorFromLocation(hash: string = location.hash): string | null {
  if (hash.length < 2) return null;
  try {
    return decodeURIComponent(hash.slice(1));
  } catch {
    return hash.slice(1);
  }
}

/** For tests: start again from the URL and storage as they are now. */
export function resetCurrentNote(): void {
  current = initial();
  for (const listener of listeners) listener();
}

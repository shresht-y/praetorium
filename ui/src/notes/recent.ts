// The notes opened lately (Task 3e), newest first, for the quick switcher: the last 100, remembered by this browser
// (owner decision 2026-12-10). A note renamed or deleted since is simply skipped where the list is used.
export const RECENT_KEY = "praetorium.recent.v1";
export const RECENT_MAX = 100;

export function recentNotes(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return []; // storage refused, or not ours
  }
}

/** Put a note first in the list. */
export function rememberOpened(path: string): void {
  const list = [path, ...recentNotes().filter((item) => item !== path)].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  } catch {
    // not remembered
  }
}

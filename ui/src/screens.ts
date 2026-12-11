// The screens of the left rail, in the concept art's order (PLAN.md, "UI design"). Each names the task that fills
// it in; until then it shows a placeholder. The inbox belongs to Phase 4 and can't be opened yet.
import { Activity, FileText, Inbox, type LucideIcon, Search, Share2, Users } from "lucide-react";

export type ScreenId = "graph" | "search" | "notes" | "agents" | "inbox" | "activity";

export interface Screen {
  id: ScreenId;
  title: string;
  short: string; // on the phone's tab bar
  icon: LucideIcon;
  builtIn: string; // the task (or phase) that builds its contents
  available: boolean; // false: shown in the rail, but not until a later phase
}

export const SCREENS: readonly Screen[] = [
  { id: "graph", title: "Live graph", short: "Graph", icon: Share2, builtIn: "Task 3c", available: true },
  { id: "search", title: "Search", short: "Search", icon: Search, builtIn: "Task 3f", available: true },
  { id: "notes", title: "Notes", short: "Notes", icon: FileText, builtIn: "Task 3e", available: true },
  { id: "agents", title: "Agents", short: "Agents", icon: Users, builtIn: "Tasks 3b and 3g", available: true },
  { id: "inbox", title: "Inbox", short: "Inbox", icon: Inbox, builtIn: "Phase 4", available: false },
  { id: "activity", title: "Activity log", short: "Activity", icon: Activity, builtIn: "Task 3g", available: true },
];

export const DEFAULT_SCREEN: ScreenId = "graph";

export function screen(id: ScreenId): Screen {
  const found = SCREENS.find((s) => s.id === id);
  if (found === undefined) {
    throw new Error(`No screen ${id}`);
  }
  return found;
}

export function isScreenId(value: unknown): value is ScreenId {
  return SCREENS.some((s) => s.id === value);
}

/** The screen a URL path names: `/app/<screen>/…`; the default screen for anything else (an unavailable one too). */
export function screenFromPath(pathname: string): ScreenId {
  const first = pathname.replace(/^\/app\/?/, "").split("/")[0];
  return isScreenId(first) && screen(first).available ? first : DEFAULT_SCREEN;
}

export function pathFor(id: ScreenId): string {
  return `/app/${id}`;
}

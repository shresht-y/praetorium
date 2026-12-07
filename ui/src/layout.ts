// The desktop pane layout, kept in the browser (localStorage) so a reload or a new visit opens the same panes.
// A saved layout that can't be read (old, damaged, or naming a screen that doesn't exist or isn't built yet) is
// dropped.
import type { SerializedDockview } from "dockview-react";
import { isScreenId, screen } from "./screens.ts";

export const LAYOUT_KEY = "praetorium.layout.v1";

export function loadLayout(storage: Storage = localStorage): SerializedDockview | null {
  let raw: string | null;
  try {
    raw = storage.getItem(LAYOUT_KEY);
  } catch {
    return null; // storage refused (a private window, a policy)
  }
  if (raw === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SerializedDockview> | null;
    const panels = parsed?.panels;
    if (parsed?.grid === undefined || panels === undefined || typeof panels !== "object") {
      return null;
    }
    const ok = Object.values(panels).every((panel) => {
      const id = (panel as { params?: { screen?: unknown } }).params?.screen;
      return isScreenId(id) && screen(id).available; // not a later phase's placeholder (audit L6)
    });
    return ok ? (parsed as SerializedDockview) : null;
  } catch {
    return null;
  }
}

export function saveLayout(layout: SerializedDockview, storage: Storage = localStorage): void {
  try {
    storage.setItem(LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    // full or refused: the layout just isn't remembered
  }
}

export function forgetLayout(storage: Storage = localStorage): void {
  try {
    storage.removeItem(LAYOUT_KEY);
  } catch {
    // nothing to do
  }
}

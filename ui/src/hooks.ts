import { useEffect, useState, useSyncExternalStore } from "react";
import { type Health, type SyncStatus, api, SignedOut } from "./api.ts";

/** Below this width the screens stack and the panes go (owner decision 2026-12-06: readable on a phone). */
export const PHONE_QUERY = "(max-width: 767px)";

export function useIsPhone(): boolean {
  return useSyncExternalStore(
    (notify) => {
      const query = window.matchMedia(PHONE_QUERY);
      query.addEventListener("change", notify);
      return () => {
        query.removeEventListener("change", notify);
      };
    },
    () => window.matchMedia(PHONE_QUERY).matches,
  );
}

/** A mouse or trackpad that can hover: hover previews are for it, never for touch (owner decision, Task 3e). */
export const HOVER_QUERY = "(hover: hover) and (pointer: fine)";

export function useCanHover(): boolean {
  return useSyncExternalStore(
    (notify) => {
      const query = window.matchMedia(HOVER_QUERY);
      query.addEventListener("change", notify);
      return () => {
        query.removeEventListener("change", notify);
      };
    },
    () => window.matchMedia(HOVER_QUERY).matches,
  );
}

/** The reader asked the system for less motion: the graph's agents, flashes and drags then move nothing (Task 3h). */
export const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

export function useReducedMotion(): boolean {
  return useSyncExternalStore(
    (notify) => {
      const query = window.matchMedia(REDUCED_MOTION_QUERY);
      query.addEventListener("change", notify);
      return () => {
        query.removeEventListener("change", notify);
      };
    },
    () => window.matchMedia(REDUCED_MOTION_QUERY).matches,
  );
}

export const STATUS_EVERY_MS = 15_000;

export interface EngineStatus {
  health: Health | null;
  sync: SyncStatus | null;
  reachable: boolean | null; // null until the first answer
}

/** The engine's health and git-sync state, asked for now and every `STATUS_EVERY_MS`. A 401 calls `onSignedOut`. */
export function useEngineStatus(onSignedOut: () => void): EngineStatus {
  const [status, setStatus] = useState<EngineStatus>({ health: null, sync: null, reachable: null });
  useEffect(() => {
    let live = true;
    const poll = async () => {
      try {
        const [health, sync] = await Promise.all([api.health(), api.sync()]);
        if (live) setStatus({ health, sync, reachable: true });
      } catch (error) {
        if (!live) return;
        if (error instanceof SignedOut) {
          onSignedOut();
        } else {
          setStatus((previous) => ({ ...previous, reachable: false }));
        }
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), STATUS_EVERY_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [onSignedOut]);
  return status;
}

/** "12 s ago", "3 min ago", "2 h ago", "4 d ago": for times in the status bar. */
export function ago(iso: string, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${String(seconds)} s ago`;
  if (seconds < 3600) return `${String(Math.floor(seconds / 60))} min ago`;
  if (seconds < 86400) return `${String(Math.floor(seconds / 3600))} h ago`;
  return `${String(Math.floor(seconds / 86400))} d ago`;
}

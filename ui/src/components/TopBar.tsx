import { Command, FileSearch, LogOut } from "lucide-react";
import type { SyncStatus } from "../api.ts";
import type { Connection } from "../events.ts";
import { ago, type EngineStatus } from "../hooks.ts";
import { useEvents } from "../live.ts";
import { useCurrentNote } from "../notes/current.ts";
import { foldersOf, titleOfPath } from "../notes/tree.ts";
import { type ScreenId, screen } from "../screens.ts";
import { ActiveAgents } from "./ActiveAgents.tsx";
import { paletteShortcut } from "../palette/commands.ts";
import { switcherShortcut } from "./QuickSwitcher.tsx";

type Tone = "ok" | "warn" | "error" | "unknown";

/** Git sync in a few words: off, halted on a conflict, the last step failing, or when it last did something. */
export function describeSync(
  sync: SyncStatus | null,
  now: number = Date.now(),
): { text: string; tone: Tone } {
  if (sync === null) return { text: "Git sync …", tone: "unknown" };
  if (!sync.enabled) return { text: "Git sync off", tone: "unknown" };
  if (sync.halted !== null)
    return { text: "Sync halted: conflict", tone: "error" };
  const steps = Object.values(sync.last).sort((a, b) =>
    b.ts.localeCompare(a.ts),
  );
  const latest = steps[0];
  if (latest === undefined) return { text: "Git sync on", tone: "ok" };
  if (latest.outcome === "error")
    return { text: `Sync error ${ago(latest.ts, now)}`, tone: "warn" };
  return { text: `Synced ${ago(latest.ts, now)}`, tone: "ok" };
}

/** The event stream in a word. */
export function describeConnection(connection: Connection): {
  text: string;
  tone: Tone;
} {
  switch (connection) {
    case "live":
      return { text: "Live", tone: "ok" };
    case "connecting":
      return { text: "Connecting …", tone: "unknown" };
    case "reconnecting":
      return { text: "Reconnecting …", tone: "warn" };
    case "signed-out":
      return { text: "Signed out", tone: "error" };
  }
}

/** The breadcrumb bar: the vault's name, then where you are; the agents at work now, the engine's state and sign-out
 * on the right. */
export function TopBar({
  active,
  status,
  onSignOut,
  signOutError = null,
  compact,
  onSwitch,
  onCommands,
}: {
  active: ScreenId;
  status: EngineStatus;
  onSignOut: () => void;
  signOutError?: string | null;
  compact: boolean;
  onSwitch: () => void; // the quick switcher
  onCommands: () => void; // the command palette (Task 3g)
}) {
  const { health, sync, reachable } = status;
  const engine: { text: string; tone: Tone } =
    reachable === null
      ? { text: "Engine …", tone: "unknown" }
      : reachable && health !== null
        ? { text: `Engine ${health.version}`, tone: "ok" }
        : { text: "Engine unreachable", tone: "error" };
  const synced = describeSync(sync);
  const stream = describeConnection(useEvents().connection);
  const note = useCurrentNote();
  // on the Notes screen the breadcrumb follows the open note: its folders, then its title (Task 3e)
  const trail = active === "notes" && note !== null ? foldersOf(note) : null;
  return (
    <header className="topbar">
      <nav aria-label="Breadcrumb" className="crumbs">
        <ol>
          <li className="crumb-vault">{health?.vault ?? "…"}</li>
          {trail === null || note === null ? (
            <li className="crumb-current" aria-current="page">
              {screen(active).title}
            </li>
          ) : (
            <>
              <li>{screen(active).title}</li>
              {trail.map((folder) => (
                <li key={folder}>{folder.split("/").pop()}</li>
              ))}
              <li className="crumb-current" aria-current="page">
                {titleOfPath(note)}
              </li>
            </>
          )}
        </ol>
      </nav>
      <ActiveAgents compact={compact} />
      <div className="status" role="status" aria-live="polite">
        <span
          className={`status-item tone-${engine.tone}`}
          title={health?.listening.join(", ")}
        >
          <span className="dot" aria-hidden="true" />
          {compact ? (
            <span className="visually-hidden">{engine.text}</span>
          ) : (
            engine.text
          )}
        </span>
        <span className={`status-item tone-${synced.tone}`}>
          <span className="dot" aria-hidden="true" />
          {compact ? (
            <span className="visually-hidden">{synced.text}</span>
          ) : (
            synced.text
          )}
        </span>
        <span
          className={`status-item tone-${stream.tone}`}
          title="The live event stream"
        >
          <span className="dot" aria-hidden="true" />
          {compact ? (
            <span className="visually-hidden">{stream.text}</span>
          ) : (
            stream.text
          )}
        </span>
      </div>
      <button
        type="button"
        className="icon-button"
        aria-label="Open a note"
        aria-keyshortcuts="Control+O Meta+O"
        title={`Open a note (${switcherShortcut()})`}
        onClick={onSwitch}
      >
        <FileSearch size={18} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label="Commands"
        aria-keyshortcuts="Control+P Meta+P"
        title={`Commands (${paletteShortcut()})`}
        onClick={onCommands}
      >
        <Command size={18} aria-hidden="true" />
      </button>
      {signOutError !== null && (
        <span className="signout-error" role="alert">
          {signOutError}
        </span>
      )}
      <button
        type="button"
        className="icon-button"
        aria-label="Sign out"
        title="Sign out"
        onClick={onSignOut}
      >
        <LogOut size={18} aria-hidden="true" />
      </button>
    </header>
  );
}

// The command palette (Task 3g): Ctrl+P (⌘P on a Mac), or the top bar's button, opens a box over the screen listing the
// commands that apply now (palette/commands.ts), the ones used lately first; typing finds them by name, fuzzily, and
// Enter runs the one picked. The vault's notes come from `GET /graph`, asked for each time it opens, so a note written
// a moment ago is there; until it answers, the other commands are listed.
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { filtersFromSearch, logPath } from "../activity/filters.ts";
import { useCurrentAgent } from "../agents/current.ts";
import { api, SignedOut } from "../api.ts";
import { usePresence, useProfiles } from "../live.ts";
import { useCurrentNote } from "../notes/current.ts";
import { notesOf } from "../notes/tree.ts";
import {
  type Actions,
  commandsFor,
  type Found,
  find,
  type PaletteContext,
  rememberUsed,
  usedCommands,
} from "../palette/commands.ts";
import type { ScreenId } from "../screens.ts";
import { Marked } from "./QuickSwitcher.tsx";

type Notes =
  | { state: "loading" }
  | { state: "ready"; notes: PaletteContext["notes"] }
  | { state: "failed"; message: string };

/** Every agent known: the profiles and the agents seen lately, each once (any letter case). */
function useAgentNames(): string[] {
  const { profiles } = useProfiles();
  const present = usePresence();
  return useMemo(() => {
    const names = new Map<string, string>();
    for (const name of [
      ...profiles.map((p) => p.name),
      ...present.map((a) => a.agent),
    ]) {
      if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
    return [...names.values()].sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: "base" }),
    );
  }, [profiles, present]);
}

export function CommandPalette({
  screen,
  actions,
  onClose,
}: {
  screen: ScreenId;
  actions: Actions;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState(0);
  const [listing, setListing] = useState<Notes>({ state: "loading" });
  const used = useMemo(() => usedCommands(), []);
  const note = useCurrentNote();
  const agent = useCurrentAgent();
  const agents = useAgentNames();
  const list = useRef<HTMLUListElement | null>(null);
  const ids = useId();

  useEffect(() => {
    let live = true;
    api.graph().then(
      (graph) => {
        if (live)
          setListing({
            state: "ready",
            notes: notesOf(graph).map((n) => ({
              path: n.path,
              title: n.title,
              aliases: n.aliases,
            })),
          });
      },
      (error: unknown) => {
        if (!live || error instanceof SignedOut) return;
        setListing({
          state: "failed",
          message: error instanceof Error ? error.message : String(error),
        });
      },
    );
    return () => {
      live = false;
    };
  }, []);

  // the shell gives the focus back when the last box closes (3g audit M4)

  const commands = useMemo(() => {
    const ctx: PaletteContext = {
      screen,
      note,
      agent: screen === "agents" ? agent : null,
      log: filtersFromSearch(new URL(logPath(), location.origin).search),
      notes: listing.state === "ready" ? listing.notes : [],
      agents,
    };
    return commandsFor(ctx);
  }, [screen, note, agent, listing, agents]);
  const found = useMemo(
    () => find(commands, query, used),
    [commands, query, used],
  );
  const active = Math.min(picked, found.length - 1);
  const optionId = (i: number) => `${ids}-option-${String(i)}`;

  useEffect(() => {
    list.current
      ?.querySelector(".is-active")
      ?.scrollIntoView({ block: "nearest" });
  }, [active, found]);

  const run = (hit: Found | undefined) => {
    if (hit === undefined) return;
    rememberUsed(hit.command.id);
    onClose();
    hit.command.run(actions);
  };

  const key = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    const count = found.length;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        if (count > 0) setPicked((active + 1) % count);
        return;
      case "ArrowUp":
        event.preventDefault();
        if (count > 0) setPicked((active - 1 + count) % count);
        return;
      case "Enter":
        event.preventDefault();
        run(found[active]);
        return;
      case "Escape":
        event.preventDefault();
        onClose();
        return;
      case "Tab":
        event.preventDefault(); // the box is modal: the focus stays in it
        return;
    }
  };

  const status =
    found.length === 0
      ? `No command matches “${query.trim()}”.`
      : listing.state === "loading"
        ? "Reading the vault’s notes…"
        : listing.state === "failed"
          ? `Couldn't list the notes: ${listing.message}`
          : null;

  return (
    <div
      className="switcher-backdrop"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault(); // the click outside mustn't take the focus the box gives back
        onClose();
      }}
    >
      <div
        className="switcher palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onMouseDown={(event) => {
          if (!(event.target instanceof HTMLInputElement))
            event.preventDefault(); // the keys stay in the input
        }}
      >
        <input
          className="switcher-input"
          type="text"
          role="combobox"
          aria-label="Find a command"
          aria-expanded={found.length > 0}
          aria-controls={`${ids}-list`}
          aria-autocomplete="list"
          aria-activedescendant={active >= 0 ? optionId(active) : undefined}
          placeholder="Go to a screen, open a note or an agent, show edit locks…"
          autoComplete="off"
          spellCheck={false}
          autoFocus
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPicked(0);
          }}
          onKeyDown={key}
        />
        <ul
          ref={list}
          id={`${ids}-list`}
          role="listbox"
          aria-label="Commands"
          className="switcher-list"
        >
          {found.map((hit, i) => (
            <li
              key={hit.command.id}
              id={optionId(i)}
              role="option"
              aria-selected={i === active}
              className={
                i === active ? "switcher-option is-active" : "switcher-option"
              }
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={() => {
                run(hit);
              }}
              onMouseMove={() => {
                if (i !== active) setPicked(i);
              }}
            >
              <span className="switcher-title">
                <Marked text={hit.command.title} marks={hit.marks} />
              </span>
              <span className="switcher-path palette-hint">
                {hit.command.hint || hit.command.group}
              </span>
            </li>
          ))}
        </ul>
        {status !== null && (
          <p className="switcher-status" role="status">
            {status}
          </p>
        )}
        <p className="switcher-help" aria-hidden="true">
          <kbd>↑</kbd> <kbd>↓</kbd> to move · <kbd>Enter</kbd> to run ·{" "}
          <kbd>Esc</kbd> to close
        </p>
      </div>
    </div>
  );
}

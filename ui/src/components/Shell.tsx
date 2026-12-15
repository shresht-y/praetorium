import { showInGraph } from "../graph/address.ts";
import { go } from "../navigate.ts";
import { type Actions, isPaletteKey } from "../palette/commands.ts";
import { CommandPalette } from "./CommandPalette.tsx";
import { LeasesDialog } from "./LeasesDialog.tsx";
import { currentAgent, openAgent, pathForAgent } from "../agents/current.ts";
import { logPath } from "../activity/filters.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EventClient } from "../events.ts";
import { useEngineStatus, useIsPhone } from "../hooks.ts";
import { EventsContext } from "../live.ts";
import {
  currentNote,
  followLocation,
  NAVIGATE_EVENT,
  openNote,
  pathForNote,
  useCurrentNote,
} from "../notes/current.ts";
import { searchPath } from "../search/state.ts";
import { titleOfPath } from "../notes/tree.ts";
import { pathFor, type ScreenId, screen, screenFromPath } from "../screens.ts";
import { DockWorkspace } from "./DockWorkspace.tsx";
import { isSwitcherKey, QuickSwitcher } from "./QuickSwitcher.tsx";
import { Rail } from "./Rail.tsx";
import { ScreenView } from "./ScreenView.tsx";
import { TopBar } from "./TopBar.tsx";

type Box = "switcher" | "palette" | "leases";

/** The signed-in app: the rail, the breadcrumb bar, and the screens, in panes on a desktop or stacked on a phone.
 * The URL names the current screen (`/app/<screen>`), so a reload, a link or Back lands on it. The shell keeps the
 * one event stream open for every screen (`EventsContext`). */
export function Shell({
  onSignOut,
  onSignedOut,
  signOutError = null,
}: {
  onSignOut: () => void;
  onSignedOut: () => void;
  signOutError?: string | null;
}) {
  const phone = useIsPhone();
  const status = useEngineStatus(onSignedOut);
  const [active, setActive] = useState<ScreenId>(() =>
    screenFromPath(location.pathname),
  );
  // counts rail clicks, so picking the current screen still reaches the panes: its pane may have been closed (L1)
  const [picks, setPicks] = useState(0);
  const [events] = useState(() => new EventClient());
  useEffect(() => {
    events.start(onSignedOut);
    return () => {
      events.stop();
    };
  }, [events, onSignedOut]);

  const select = useCallback((id: ScreenId) => {
    if (!screen(id).available) return;
    setActive(id);
    setPicks((n) => n + 1);
    // only a change of screen is a step in history: `/app/` already is the graph, and `/app/notes/<note>` the notes;
    // the Notes screen's URL names the note open there (Task 3e)
    if (screenFromPath(location.pathname) !== id) {
      history.pushState(
        null,
        "",
        id === "notes"
          ? pathForNote(currentNote())
          : id === "search"
            ? searchPath()
            : id === "activity"
              ? logPath()
              : id === "agents"
                ? pathForAgent(currentAgent())
                : pathFor(id),
      );
    }
  }, []);

  useEffect(() => {
    const back = () => {
      followLocation(); // a notes URL names the open note
      setActive(screenFromPath(location.pathname));
    };
    const navigated = () => {
      // a note opened from another screen (the graph, a link): the Notes screen comes forward
      setActive(screenFromPath(location.pathname));
      setPicks((n) => n + 1);
    };
    window.addEventListener("popstate", back);
    window.addEventListener(NAVIGATE_EVENT, navigated);
    return () => {
      window.removeEventListener("popstate", back);
      window.removeEventListener(NAVIGATE_EVENT, navigated);
    };
  }, []);

  // the quick switcher, the command palette and its leases dialog (Task 3g), from anywhere: the switcher's and the
  // palette's shortcuts are the browser's "open a file" and "print", taken over here. One box at a time: opening one
  // closes the other. The focus goes back where it was before the first box opened once the last one closes, so a box
  // opened from another keeps the focus it takes (3g audit M4, L1).
  const [box, setBox] = useState<Box | null>(null);
  const returnTo = useRef<Element | null>(null);
  const open = useCallback((next: Box) => {
    setBox((was) => {
      // a box that closes as another opens (the palette's "Show edit locks") keeps what the first one will go back to
      if (was === null && returnTo.current === null) returnTo.current = document.activeElement;
      return next;
    });
  }, []);
  const close = useCallback(() => {
    setBox(null);
  }, []);
  useEffect(() => {
    if (box !== null) return;
    const back = returnTo.current;
    returnTo.current = null;
    if (back instanceof HTMLElement && back.isConnected) back.focus();
  }, [box]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (isSwitcherKey(event)) {
        event.preventDefault();
        open("switcher");
      } else if (isPaletteKey(event)) {
        event.preventDefault();
        open("palette");
      }
    };
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
    };
  }, [open]);
  const actions: Actions = useMemo(
    () => ({
      select,
      openNote,
      openAgent,
      showInGraph,
      go,
      showLeases: () => {
        open("leases");
      },
    }),
    [select, open],
  );

  const note = useCurrentNote();
  useEffect(() => {
    const where =
      active === "notes" && note !== null
        ? titleOfPath(note)
        : screen(active).title;
    document.title = `${where} · ${status.health?.vault ?? "Praetorium"}`;
  }, [active, note, status.health?.vault]);

  return (
    <EventsContext value={events}>
      <div className={phone ? "shell shell-phone" : "shell"}>
        {!phone && <Rail variant="rail" active={active} onSelect={select} />}
        <TopBar
          active={active}
          status={status}
          onSignOut={onSignOut}
          signOutError={signOutError}
          compact={phone}
          onSwitch={() => {
            open("switcher");
          }}
          onCommands={() => {
            open("palette");
          }}
        />
        <main className="workspace">
          {phone ? (
            <ScreenView id={active} />
          ) : (
            <DockWorkspace active={active} picks={picks} onActivate={select} />
          )}
        </main>
        {phone && <Rail variant="tabbar" active={active} onSelect={select} />}
        {box === "switcher" && <QuickSwitcher onClose={close} />}
        {box === "palette" && (
          <CommandPalette screen={active} actions={actions} onClose={close} />
        )}
        {box === "leases" && <LeasesDialog onClose={close} />}
      </div>
    </EventsContext>
  );
}

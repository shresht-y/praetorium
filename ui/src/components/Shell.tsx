import { useCallback, useEffect, useState } from "react";
import { EventClient } from "../events.ts";
import { useEngineStatus, useIsPhone } from "../hooks.ts";
import { EventsContext } from "../live.ts";
import { currentNote, followLocation, NAVIGATE_EVENT, pathForNote, useCurrentNote } from "../notes/current.ts";
import { searchPath } from "../search/state.ts";
import { titleOfPath } from "../notes/tree.ts";
import { pathFor, type ScreenId, screen, screenFromPath } from "../screens.ts";
import { DockWorkspace } from "./DockWorkspace.tsx";
import { isSwitcherKey, QuickSwitcher } from "./QuickSwitcher.tsx";
import { Rail } from "./Rail.tsx";
import { ScreenView } from "./ScreenView.tsx";
import { TopBar } from "./TopBar.tsx";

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
  const [active, setActive] = useState<ScreenId>(() => screenFromPath(location.pathname));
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
      history.pushState(null, "", id === "notes" ? pathForNote(currentNote()) : id === "search" ? searchPath() : pathFor(id));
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

  // the quick switcher, from anywhere: its shortcut is the browser's "open a file", taken over here
  const [switching, setSwitching] = useState(false);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (!isSwitcherKey(event)) return;
      event.preventDefault();
      setSwitching(true);
    };
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
    };
  }, []);
  const openSwitcher = useCallback(() => {
    setSwitching(true);
  }, []);
  const closeSwitcher = useCallback(() => {
    setSwitching(false);
  }, []);

  const note = useCurrentNote();
  useEffect(() => {
    const where = active === "notes" && note !== null ? titleOfPath(note) : screen(active).title;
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
          onSwitch={openSwitcher}
        />
        <main className="workspace">
          {phone ? <ScreenView id={active} /> : <DockWorkspace active={active} picks={picks} onActivate={select} />}
        </main>
        {phone && <Rail variant="tabbar" active={active} onSelect={select} />}
        {switching && <QuickSwitcher onClose={closeSwitcher} />}
      </div>
    </EventsContext>
  );
}

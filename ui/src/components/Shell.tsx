import { useCallback, useEffect, useState } from "react";
import { EventClient } from "../events.ts";
import { useEngineStatus, useIsPhone } from "../hooks.ts";
import { EventsContext } from "../live.ts";
import { pathFor, type ScreenId, screen, screenFromPath } from "../screens.ts";
import { DockWorkspace } from "./DockWorkspace.tsx";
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
    // only a change of screen is a step in history: `/app/` already is the graph, and `/app/notes/<note>` the notes
    if (screenFromPath(location.pathname) !== id) history.pushState(null, "", pathFor(id));
  }, []);

  useEffect(() => {
    const back = () => {
      setActive(screenFromPath(location.pathname));
    };
    window.addEventListener("popstate", back);
    return () => {
      window.removeEventListener("popstate", back);
    };
  }, []);

  useEffect(() => {
    document.title = `${screen(active).title} · ${status.health?.vault ?? "Praetorium"}`;
  }, [active, status.health?.vault]);

  return (
    <EventsContext value={events}>
      <div className={phone ? "shell shell-phone" : "shell"}>
        {!phone && <Rail variant="rail" active={active} onSelect={select} />}
        <TopBar active={active} status={status} onSignOut={onSignOut} signOutError={signOutError} compact={phone} />
        <main className="workspace">
          {phone ? <ScreenView id={active} /> : <DockWorkspace active={active} picks={picks} onActivate={select} />}
        </main>
        {phone && <Rail variant="tabbar" active={active} onSelect={select} />}
      </div>
    </EventsContext>
  );
}

import {
  type DockviewApi,
  DockviewReact,
  type DockviewReadyEvent,
  type IDockviewPanelProps,
  themeDark,
} from "dockview-react";
import { useEffect, useRef } from "react";
import { forgetLayout, loadLayout, saveLayout } from "../layout.ts";
import { type ScreenId, screen } from "../screens.ts";
import { ScreenView } from "./ScreenView.tsx";

interface ScreenParams {
  screen: ScreenId;
}

function ScreenPanel({ params }: IDockviewPanelProps<ScreenParams>) {
  return <ScreenView id={params.screen} />;
}

function Empty() {
  return <p className="dock-empty">Pick a screen in the rail.</p>;
}

const components = { screen: ScreenPanel };

/** Open the screen's pane, or bring it to the front if it is open already. */
export function showScreen(dock: DockviewApi, id: ScreenId): void {
  const panel = dock.getPanel(id);
  if (panel !== undefined) {
    if (dock.activePanel?.id !== id) panel.api.setActive();
    return;
  }
  dock.addPanel<ScreenParams>({
    id,
    component: "screen",
    title: screen(id).title,
    params: { screen: id },
  });
}

/** The desktop panes (dockview): one per open screen, in tabs and splits you arrange, remembered in the browser.
 * `active` is the screen the URL names, shown again whenever `picks` changes (a pick of the same screen reopens a
 * closed pane); picking another pane tells `onActivate`. */
export function DockWorkspace({
  active,
  picks = 0,
  onActivate,
}: {
  active: ScreenId;
  picks?: number;
  onActivate: (id: ScreenId) => void;
}) {
  const dockRef = useRef<DockviewApi | null>(null);
  const activateRef = useRef(onActivate);
  useEffect(() => {
    activateRef.current = onActivate;
  }, [onActivate]);

  function ready({ api: dock }: DockviewReadyEvent) {
    dockRef.current = dock;
    const saved = loadLayout();
    if (saved !== null) {
      try {
        dock.fromJSON(saved);
      } catch {
        forgetLayout(); // written by another version, say: start afresh
        dock.clear();
      }
    }
    showScreen(dock, active);
    dock.onDidActivePanelChange((event) => {
      const id = (event.panel?.params as Partial<ScreenParams> | undefined)
        ?.screen;
      if (id !== undefined) activateRef.current(id);
    });
    dock.onDidLayoutChange(() => {
      saveLayout(dock.toJSON());
    });
  }

  useEffect(() => {
    if (dockRef.current !== null) showScreen(dockRef.current, active);
  }, [active, picks]);

  return (
    <div className="dock">
      <DockviewReact
        components={components}
        onReady={ready}
        theme={themeDark}
        watermarkComponent={Empty}
      />
    </div>
  );
}

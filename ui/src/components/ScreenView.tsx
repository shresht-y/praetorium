// A screen's contents. The live graph, the screen the hub opens on, ships with every page; the others are fetched the
// first time they open (owner decision 2026-12-14: screens load lazily rather than the page budget being raised; see
// scripts/check-size.ts). They come from the engine on this machine and are cached by their hashed names, so the
// placeholder shows for a moment at most, once.
//
// A screen whose code can't be fetched (the engine updated under an open tab: its new build has new names, and the old
// ones are gone; or the connection dropped as it first opened) says so in its place, with Reload, rather than taking
// the whole hub down (3g audit M3). `lazy` keeps the failure, so only a reload, which also gets the new build's page,
// can bring it back.
import { Component, type ErrorInfo, lazy, type ReactNode, Suspense } from "react";
import type { ScreenId } from "../screens.ts";
import { GraphScreen } from "./GraphScreen.tsx";
import { Placeholder } from "./Placeholder.tsx";

const ActivityScreen = lazy(() =>
  import("./ActivityScreen.tsx").then((m) => ({ default: m.ActivityScreen })),
);
const AgentsScreen = lazy(() =>
  import("./AgentsScreen.tsx").then((m) => ({ default: m.AgentsScreen })),
);
const NotesScreen = lazy(() =>
  import("./NotesScreen.tsx").then((m) => ({ default: m.NotesScreen })),
);
const SearchScreen = lazy(() =>
  import("./SearchScreen.tsx").then((m) => ({ default: m.SearchScreen })),
);

function screenOf(id: ScreenId) {
  if (id === "activity") return <ActivityScreen />;
  if (id === "agents") return <AgentsScreen />;
  if (id === "graph") return <GraphScreen />;
  if (id === "notes") return <NotesScreen />;
  if (id === "search") return <SearchScreen />;
  return <Placeholder id={id} />;
}

interface BoundaryState {
  failed: Error | null;
}

/** Shows what went wrong in a screen's place, keeping the rest of the hub. */
export class ScreenBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  override state: BoundaryState = { failed: null };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { failed: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error("A screen failed:", error, info.componentStack);
  }

  override render(): ReactNode {
    const { failed } = this.state;
    if (failed === null) return this.props.children;
    return (
      <section className="screen">
        <div className="panel-empty" role="alert">
          <p>
            <strong>This screen couldn't be loaded.</strong> The hub may have been updated since this page opened, or
            the connection dropped. Reloading the page fetches it again.
          </p>
          <p className="screen-note">{failed.message}</p>
          <button
            type="button"
            className="button"
            onClick={() => {
              location.reload();
            }}
          >
            Reload
          </button>
        </div>
      </section>
    );
  }
}

/** A screen's contents: the ones built so far, else a placeholder naming the task that builds it. */
export function ScreenView({ id }: { id: ScreenId }) {
  return (
    <ScreenBoundary key={id}>
      <Suspense
        fallback={
          <section className="screen">
            <p className="panel-empty">Loading…</p>
          </section>
        }
      >
        {screenOf(id)}
      </Suspense>
    </ScreenBoundary>
  );
}

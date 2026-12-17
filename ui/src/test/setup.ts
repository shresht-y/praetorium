// What jsdom lacks and the shell uses: ResizeObserver (dockview), matchMedia (the phone layout) and EventSource
// (the event stream; a fake that tests drive). Each test starts on a desktop-sized window at /app/, with empty
// storage and no note open in the Notes screen.
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";
import { resetCurrentNote } from "../notes/current.ts";
import { FakeEventSource } from "./fakeEventSource.ts";

// jsdom lays nothing out, so there is nothing to scroll into view
Element.prototype.scrollIntoView = function scrollIntoView() {
  // nothing
};

class NoResizeObserver {
  observe(): void {
    // jsdom lays nothing out, so nothing ever resizes
  }
  unobserve(): void {
    // as above
  }
  disconnect(): void {
    // as above
  }
}

// jsdom has no WebGL, which sigma needs as soon as it loads: the graph's renderer is a stand-in in every test, and
// the browser tests (e2e/) draw the real one. GraphScreen.test.tsx replaces it with one that counts calls.
vi.mock("../graph/renderer.ts", () => ({
  graphTheme: () => ({}),
  createRenderer: () => ({
    resize: () => undefined,
    setPresence: () => undefined,
    setSelected: () => undefined,
    centre: () => undefined,
    freeze: () => undefined,
    kill: () => undefined,
  }),
}));

export const media = { phone: false, hover: true };

beforeEach(() => {
  media.phone = false;
  media.hover = true;
  vi.stubGlobal("ResizeObserver", NoResizeObserver);
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal(
    "matchMedia",
    (query: string): MediaQueryList =>
      ({
        matches: query.includes("max-width") ? media.phone : query.includes("hover: hover") ? media.hover : false,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList,
  );
  localStorage.clear();
  history.replaceState(null, "", "/app/");
  resetCurrentNote(); // no note open, as on a first visit
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks(); // spies a test set (scrollIntoView, say) end with it
});

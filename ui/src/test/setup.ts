// What jsdom lacks and the shell uses: ResizeObserver (dockview), matchMedia (the phone layout) and EventSource
// (the event stream; a fake that tests drive). Each test starts on a desktop-sized window at /app/, with empty
// storage.
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";
import { FakeEventSource } from "./fakeEventSource.ts";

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

export const media = { phone: false };

beforeEach(() => {
  media.phone = false;
  vi.stubGlobal("ResizeObserver", NoResizeObserver);
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal(
    "matchMedia",
    (query: string): MediaQueryList =>
      ({
        matches: query.includes("max-width") ? media.phone : false,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList,
  );
  localStorage.clear();
  history.replaceState(null, "", "/app/");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

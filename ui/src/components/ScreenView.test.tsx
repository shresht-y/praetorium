// A lazily loaded screen whose code can't be fetched (3g audit M3): it says so in its place, with Reload, instead of
// unmounting the whole hub.
import { render, screen } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import { ScreenView } from "./ScreenView.tsx";

vi.mock("./ActivityScreen.tsx", () => {
  throw new TypeError("Failed to fetch dynamically imported module"); // what the browser says for a missing chunk
});

describe("a screen that fails to load", () => {
  test("M3: says so in its place, with Reload; what is around it stays", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined); // React reports the error it caught
    render(
      <div>
        <nav aria-label="Screens">the rail</nav>
        <ScreenView id="activity" />
      </div>,
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("This screen couldn't be loaded.");
    expect(screen.getByRole("button", { name: "Reload" })).toBeDefined();
    expect(screen.getByRole("navigation", { name: "Screens" }).textContent).toBe("the rail");
  });
});

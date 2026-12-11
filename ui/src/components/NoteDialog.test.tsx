import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { fakeEngine } from "../test/fakeEngine.ts";
import { NoteDialog, SETTLE_MS } from "./NoteDialog.tsx";

afterEach(() => {
  vi.useRealTimers();
});

describe("Open note's dialog", () => {
  test("a click outside closes it, but not one right after it opened (the opening double click's tail)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fakeEngine(true);
    const onClose = vi.fn();
    render(<NoteDialog path="Git.md" title="Git" onClose={onClose} />);
    const backdrop = screen.getByRole("dialog", { name: "Git" }).parentElement as HTMLElement;
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" })); // focus in the dialog
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(SETTLE_MS));
    fireEvent.click(screen.getByRole("dialog", { name: "Git" })); // inside: stays
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("audit L7: modal, so Tab stays in it: from its last control to its first, and back in from outside", async () => {
    fakeEngine(true);
    render(
      <>
        <button type="button">Behind</button>
        <NoteDialog path="Git.md" title="Git" onClose={vi.fn()} />
      </>,
    );
    const close = screen.getByRole("button", { name: "Close" });
    expect(document.activeElement).toBe(close);
    await userEvent.tab();
    expect(document.activeElement).toBe(close); // its only control: Tab doesn't leave for the page behind
    await userEvent.tab({ shift: true });
    expect(document.activeElement).toBe(close);
    screen.getByRole("button", { name: "Behind" }).focus();
    await userEvent.tab();
    expect(document.activeElement).toBe(close); // from outside, back in
  });
});

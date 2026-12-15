// The agents active now, in the top bar (Task 3f, increment 6): who is reading, editing or waiting, newest first, by
// avatar and name; the rest counted; gone once idle; on a phone, one button that opens the list.
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AgentProfile } from "../api.ts";
import { PRESENCE_S } from "../presence.ts";
import { event, show } from "../test/stream.tsx";
import { ActiveAgents, BAR_AGENTS } from "./ActiveAgents.tsx";

afterEach(() => {
  vi.useRealTimers();
});

const IRIS: AgentProfile = {
  path: "Agents/Iris.md",
  name: "Iris",
  role: "reviewer",
  title: "Reviewer",
  summary: null,
  status: "active",
  active: true,
  color: "#8a63d2",
  avatar: null,
  avatar_version: null,
  reports_to: null,
};

/** An element's text as a screen reader reads it: what is aria-hidden (the avatars' initials) left out. */
function spoken(element: Element | undefined): string {
  const copy = element?.cloneNode(true) as Element | undefined;
  for (const hidden of copy?.querySelectorAll('[aria-hidden="true"]') ?? [])
    hidden.remove();
  return copy?.textContent ?? "";
}

describe("the agents active now", () => {
  test("each agent at work, newest first, by avatar and name, its state in words; the rest counted", () => {
    const { events, container } = show(<ActiveAgents compact={false} />);
    expect(container.textContent).toBe(""); // nobody at work: nothing in the bar
    events.profiles([IRIS]);
    events.push(
      event("moss", "read", "Knowledge/SQLite.md"),
      event("finch", "lease", "Knowledge/Git.md", {
        scope: "Knowledge/Git.md",
      }),
      event("Iris", "wait", "Knowledge/Git.md", {
        scope: "Knowledge/Git.md",
        queue_position: 1,
      }),
      event("tide", "search", null),
      event("sage", "append", "Knowledge/SQLite.md"),
    );
    const bar = screen.getByRole("list", { name: "Agents active now" });
    const rows = within(bar).getAllByRole("listitem");
    expect(rows).toHaveLength(BAR_AGENTS + 1);
    expect(rows.slice(0, BAR_AGENTS).map(spoken)).toEqual([
      "sage, Editing SQLite", // audit 3f L11: the note too, not only in the tooltip
      "tide, Reading",
      "Iris, Waiting for access Git",
      "finch, Editing Git",
    ]);
    expect(rows[2]?.getAttribute("title")).toBe("Iris: Waiting for access Git");
    expect(
      rows[2]
        ?.querySelector(".presence-avatar")
        ?.classList.contains("state-waiting"),
    ).toBe(true);
    expect(rows[2]?.querySelector(".avatar")?.textContent).toBe("I"); // the profile's colour and initial
    expect(rows[BAR_AGENTS]?.textContent).toBe("+1 more: moss, Reading SQLite");
    expect(rows[BAR_AGENTS]?.getAttribute("title")).toBe(
      "moss: Reading SQLite",
    );
  });

  test("an agent leaves the bar once it has gone quiet", () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { events } = show(<ActiveAgents compact={false} />);
    events.push(event("moss", "read", "Knowledge/SQLite.md"));
    expect(
      screen.getByRole("list", { name: "Agents active now" }).textContent,
    ).toContain("moss");
    act(() => {
      vi.advanceTimersByTime(PRESENCE_S * 1000);
    });
    expect(
      screen.queryByRole("list", { name: "Agents active now" }),
    ).toBeNull();
  });

  test("on a phone: one button with the count, that opens the list and closes on Escape or a tap elsewhere", async () => {
    const user = userEvent.setup();
    const { events } = show(
      <>
        <ActiveAgents compact />
        <p>elsewhere</p>
      </>,
    );
    events.push(
      event("moss", "read", "Knowledge/SQLite.md"),
      event("finch", "lease", "Knowledge/Git.md", {
        scope: "Knowledge/Git.md",
      }),
    );
    const button = screen.getByRole("button", { name: "2 agents active now" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("list")).toBeNull();

    await user.click(button);
    const list = screen.getByRole("list", { name: "Agents active now" });
    expect([...list.querySelectorAll(".bar-agents-row")].map(spoken)).toEqual([
      "finchEditing Git",
      "mossReading SQLite",
    ]);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("list")).toBeNull();

    await user.click(button);
    await user.click(screen.getByText("elsewhere"));
    expect(screen.queryByRole("list")).toBeNull();
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });
});

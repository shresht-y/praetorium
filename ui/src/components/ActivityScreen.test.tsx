// The activity log (Task 3g, increment 4): the rows from `GET /events` in words, the filters (asked of the engine,
// kept in the address), the live tail by the same rule, "Load older", and the detail panel.
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test } from "vitest";
import { resetFilters } from "../activity/filters.ts";
import type { NoteVersion } from "../api.ts";
import type { VaultEvent } from "../event.ts";
import { FEED_SIZE } from "../events.ts";
import { go } from "../navigate.ts";
import { fakeEngine, HEALTH } from "../test/fakeEngine.ts";
import { vaultEvent } from "../test/fakeEventSource.ts";
import { show } from "../test/stream.tsx";
import { ActivityScreen, PAGE } from "./ActivityScreen.tsx";

const NOTE = "Knowledge/SQLite.md";

beforeEach(() => {
  history.replaceState(null, "", "/app/activity");
  resetFilters();
});

const rows = () =>
  within(screen.getByRole("table")).getAllByRole("row").slice(1); // the header row aside
const titles = () =>
  rows().map((row) => within(row).getByRole("button").textContent);
const listings = (engine: { calls: string[] }) =>
  engine.calls
    .filter((call) => call.startsWith("GET /events?"))
    .map((call) => new URLSearchParams(call.slice(12)));

function engineWith() {
  const engine = fakeEngine(true);
  engine.events = [
    vaultEvent(3, "Iris", "lease", {
      ageS: 10,
      detail: { scope: `${NOTE}#Gotchas` },
    }),
    vaultEvent(2, "Finch", "wait", {
      ageS: 20,
      detail: { scope: NOTE, read: true },
    }),
    vaultEvent(1, "Finch", "append", {
      ageS: 30,
      detail: { text: "2026-11-25: a bullet.", hash: "h1" },
    }),
  ];
  return engine;
}

describe("the activity log", () => {
  test("lists the events in words, newest first, from the listing with the time filter", async () => {
    const engine = engineWith();
    show(<ActivityScreen />);
    await waitFor(() => {
      expect(titles()).toEqual([
        "Edit lock acquired",
        "Read queued",
        "Bullet added",
      ]);
    });
    const [asked] = listings(engine);
    expect(asked?.get("since")).toMatch(
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u,
    ); // today, from midnight
    expect(asked?.get("limit")).toBe(String(PAGE));
    expect(rows()[0]?.textContent).toContain("Iris");
    expect(rows()[0]?.textContent).toContain("SQLite");
  });

  test("a filter asks the engine again with it, and the address follows", async () => {
    const engine = engineWith();
    const user = userEvent.setup();
    show(<ActivityScreen />);
    await waitFor(() => {
      expect(rows()).toHaveLength(3);
    });
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Agent" }),
      "Finch",
    );
    await waitFor(() => {
      expect(titles()).toEqual(["Read queued", "Bullet added"]);
    });
    expect(listings(engine).at(-1)?.get("agent")).toBe("Finch");
    expect(location.search).toBe("?agent=Finch");
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Kind" }),
      "Writes",
    );
    await waitFor(() => {
      expect(titles()).toEqual(["Bullet added"]);
    });
    expect(listings(engine).at(-1)?.get("kind")).toBe(
      "append,supersede,set-props,create,draft,write,rename,migration",
    );
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Time" }),
      "Last hour",
    );
    expect(location.search).toBe(
      "?agent=Finch&kind=append%2Csupersede%2Cset-props%2Ccreate%2Cdraft%2Cwrite%2Crename%2Cmigration&range=1h",
    );
  });

  test("filters named in the address are used, and nothing that matches says so", async () => {
    history.replaceState(null, "", "/app/activity?agent=Nobody");
    engineWith();
    const user = userEvent.setup();
    show(<ActivityScreen />);
    expect(
      await screen.findByText(/No events match these filters/u),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => {
      expect(rows()).toHaveLength(3);
    });
    expect(location.search).toBe("");
  });

  test("L3: a kind in the address named like a built-in of every object is shown as asked, not as All kinds", async () => {
    history.replaceState(null, "", "/app/activity?kind=constructor");
    engineWith();
    show(<ActivityScreen />);
    await screen.findByText(/No events match these filters/u);
    const kind = screen.getByRole<HTMLSelectElement>("combobox", { name: "Kind" });
    expect(kind.selectedOptions[0]?.textContent).toBe("Kinds: constructor");
  });

  test("events that arrive join at the top when they pass the filters, and only then", async () => {
    history.replaceState(
      null,
      "",
      "/app/activity?kind=lease,wait,release,expire",
    );
    engineWith();
    const { events } = show(<ActivityScreen />);
    await waitFor(() => {
      expect(titles()).toEqual(["Edit lock acquired", "Read queued"]);
    });
    events.push(
      vaultEvent(4, "Finch", "append", {
        detail: { text: "2026-11-25: another." },
      }),
      vaultEvent(5, "Iris", "release", {
        detail: { scope: `${NOTE}#Gotchas` },
      }),
      vaultEvent(2, "Finch", "wait", { detail: { read: true } }), // the backlog again: shown once
    );
    expect(titles()).toEqual([
      "Edit lock released",
      "Edit lock acquired",
      "Read queued",
    ]);
  });

  test("M2: an event shown stays when 500 more arrive from other agents", async () => {
    history.replaceState(null, "", "/app/activity?agent=Finch");
    engineWith();
    const { events } = show(<ActivityScreen />);
    await waitFor(() => {
      expect(titles()).toEqual(["Read queued", "Bullet added"]);
    });
    events.push(vaultEvent(4, "Finch", "append", { detail: { text: "2026-11-25: new." } }));
    expect(titles()).toEqual(["Bullet added", "Read queued", "Bullet added"]);
    for (let batch = 0; batch < FEED_SIZE / 100; batch += 1)
      events.push(
        ...Array.from({ length: 100 }, (_, i) => vaultEvent(5 + batch * 100 + i, "Iris", "read")),
      ); // one at a time in the real feed; a hundred at a time keeps the test quick, and leaves no gap
    expect(titles()).toEqual(["Bullet added", "Read queued", "Bullet added"]); // the shell's feed no longer has it
  });

  test("M2: when the stream brought more than the feed kept between two looks, the log asks the engine again", async () => {
    history.replaceState(null, "", "/app/activity?agent=Finch");
    const engine = engineWith();
    const { events } = show(<ActivityScreen />);
    await waitFor(() => {
      expect(titles()).toEqual(["Read queued", "Bullet added"]);
    });
    expect(listings(engine)).toHaveLength(1);
    const burst = Array.from({ length: FEED_SIZE + 50 }, (_, i) =>
      vaultEvent(4 + i, i === 0 ? "Finch" : "Iris", i === 0 ? "append" : "read"),
    );
    engine.events = [...burst].reverse().concat(engine.events as VaultEvent[]);
    events.push(...burst); // the Finch append fell out of the feed before the log saw it
    await waitFor(() => {
      expect(listings(engine)).toHaveLength(2);
    });
    await waitFor(() => {
      expect(titles()).toEqual(["Bullet added", "Read queued", "Bullet added"]);
    });
  });

  test("open in its pane, the log follows its address: a link from an agent page, then Back", async () => {
    engineWith();
    show(<ActivityScreen />);
    await waitFor(() => {
      expect(rows()).toHaveLength(3);
    });
    act(() => {
      go("/app/activity?agent=Finch&range=30d");
    });
    await waitFor(() => {
      expect(titles()).toEqual(["Read queued", "Bullet added"]);
    });
    expect(screen.getByRole("combobox", { name: "Time" })).toHaveProperty(
      "value",
      "30d",
    );
    act(() => {
      history.back();
    });
    await waitFor(() => {
      expect(rows()).toHaveLength(3);
    });
    expect(location.search).toBe("");
  });

  test("Load older asks for the page before the oldest row", async () => {
    const engine = fakeEngine(true);
    engine.events = Array.from({ length: PAGE + 5 }, (_, i) =>
      vaultEvent(PAGE + 5 - i, "Finch", "read", { ageS: i }),
    );
    const user = userEvent.setup();
    show(<ActivityScreen />);
    await waitFor(() => {
      expect(rows()).toHaveLength(PAGE);
    });
    await user.click(screen.getByRole("button", { name: "Load older" }));
    await waitFor(() => {
      expect(rows()).toHaveLength(PAGE + 5);
    });
    expect(listings(engine).at(-1)?.get("before")).toBe("6"); // the oldest of the first page
    expect(screen.queryByRole("button", { name: "Load older" })).toBeNull(); // a short page: no more
  });

  test("a failed listing says why and can be tried again", async () => {
    const engine = engineWith();
    const events = engine.events;
    engine.events = "network-error";
    const user = userEvent.setup();
    show(<ActivityScreen />);
    expect((await screen.findByRole("alert")).textContent).toContain(
      "The log couldn't be read",
    );
    engine.events = events;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => {
      expect(rows()).toHaveLength(3);
    });
  });
});

const version = (
  revision: number,
  hash: string,
  ageS: number,
): NoteVersion => ({
  seq: revision,
  ts: new Date(Date.now() - ageS * 1000).toISOString(),
  op: "append",
  hash,
  parent: null,
  agent: "Finch",
  role: null,
  session: null,
  review: false,
  path: NOTE,
  revision,
});

describe("the detail panel", () => {
  test("the event in a sentence, the note's revision then, its links out, and Open note", async () => {
    const engine = engineWith();
    engine.events = [
      vaultEvent(9, "Iris", "wait", {
        ageS: 5,
        detail: { scope: NOTE, read: true, waited: 9, outcome: "in" },
      }),
      ...(engine.events as ReturnType<typeof vaultEvent>[]),
    ];
    engine.versions[NOTE] = [version(18, "h18", 60), version(17, "h1", 120)];
    engine.health = {
      status: 200,
      body: {
        ...HEALTH,
        links: [
          { name: "run", template: "https://hub/runs/{session}?agent={agent}" },
          { name: "grafana", template: "http://g/d?from={from}&to={to}" },
        ],
      },
    };
    const user = userEvent.setup();
    show(<ActivityScreen />);
    await user.click(
      await screen.findByRole("button", { name: "Read granted" }),
    );
    const detail = screen.getByRole("region", { name: "Event detail" });
    expect(within(detail).getByRole("heading").textContent).toBe(
      "Read granted",
    );
    expect(detail.textContent).toContain("Iris resumed after 9 seconds.");
    await waitFor(() => {
      expect(detail.textContent).toContain("Revision 18");
    });
    expect(
      within(detail)
        .getByRole("link", { name: "Run record ↗" })
        .getAttribute("href"),
    ).toBe("https://hub/runs/s1?agent=Iris");
    expect(
      within(detail)
        .getByRole("link", { name: "Grafana ↗" })
        .getAttribute("rel"),
    ).toBe("noopener noreferrer");
    await user.click(within(detail).getByRole("button", { name: "Open note" }));
    expect(location.pathname).toBe("/app/notes/Knowledge/SQLite.md");
    await user.click(
      within(detail).getByRole("button", { name: "Iris’s page" }),
    );
    expect(location.pathname).toBe("/app/agents/Iris");
  });

  test("L6: a picked event's detail takes the focus and says which row it belongs to; Escape and Close give it back", async () => {
    engineWith();
    const user = userEvent.setup();
    show(<ActivityScreen />);
    await waitFor(() => {
      expect(rows()).toHaveLength(3);
    });
    const pick = within(rows()[1] as HTMLElement).getByRole("button", { name: "Read queued" });
    expect(pick.getAttribute("aria-expanded")).toBe("false");
    pick.focus();
    await user.keyboard("{Enter}");
    const detail = screen.getByRole("region", { name: "Event detail" });
    expect(pick.getAttribute("aria-expanded")).toBe("true");
    expect(pick.getAttribute("aria-controls")).toBe(detail.id);
    expect(document.activeElement).toBe(within(detail).getByRole("heading", { level: 2 }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("region", { name: "Event detail" })).toBeNull();
    expect(document.activeElement).toBe(pick);
    await user.keyboard("{Enter}");
    await user.click(within(screen.getByRole("region", { name: "Event detail" })).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("region", { name: "Event detail" })).toBeNull();
    expect(document.activeElement).toBe(pick);
  });

  test("a write's revision is the version it stored; Only … narrows the log to its agent or note", async () => {
    const engine = engineWith();
    engine.versions[NOTE] = [version(18, "h18", 5), version(17, "h1", 31)];
    const user = userEvent.setup();
    show(<ActivityScreen />);
    await user.click(
      await screen.findByRole("button", { name: "Bullet added" }),
    );
    const detail = screen.getByRole("region", { name: "Event detail" });
    await waitFor(() => {
      expect(detail.textContent).toContain("Revision 17");
    });
    expect(within(detail).queryByRole("link")).toBeNull(); // no --link templates: no links out
    await user.click(
      within(detail).getByRole("button", { name: "Only this note" }),
    );
    expect(location.search).toBe("?note=Knowledge%2FSQLite.md");
    await user.click(
      within(screen.getByRole("region", { name: "Event detail" })).getByRole(
        "button",
        { name: "Only Finch" },
      ),
    );
    expect(location.search).toBe("?agent=Finch&note=Knowledge%2FSQLite.md");
  });
});

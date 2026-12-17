// The agents screen's pages (Task 3g, increment 5): `/app/agents/<name>` shows who the agent is, what it is doing,
// its locks, its recent sessions and edits; names in the list lead there; profiled, unprofiled and lent profiles.
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test } from "vitest";
import { resetAgent } from "../agents/current.ts";
import type { AgentProfile } from "../api.ts";
import type { VaultEvent } from "../event.ts";
import { FEED_SIZE } from "../events.ts";
import { agentProfile, fakeEngine, HEALTH } from "../test/fakeEngine.ts";
import { vaultEvent } from "../test/fakeEventSource.ts";
import { show, stream } from "../test/stream.tsx";
import { HISTORY, sessionsOf } from "./AgentPage.tsx";
import { AgentsScreen } from "./AgentsScreen.tsx";

const FINCH = agentProfile("Finch", {
  role: "dev",
  title: "Vault maintainer",
  summary: "Keeps notes current.",
  color: "#f5a623",
  reports_to: "Warden",
});
const WARDEN = agentProfile("Warden", { role: "ops", title: "Fleet manager" });
const LUNA = agentProfile("Luna", { role: "test", reports_to: "finch" }); // any letter case

const at = (event: VaultEvent, fields: Partial<VaultEvent>): VaultEvent => ({
  ...event,
  ...fields,
});

function open(path: string, profiles: AgentProfile[] = [FINCH, WARDEN, LUNA]) {
  history.replaceState(null, "", path);
  resetAgent();
  const events = stream();
  const shown = show(<AgentsScreen />, events);
  act(() => {
    events.profiles(profiles);
  });
  return shown;
}

const listings = (engine: { calls: string[] }) =>
  engine.calls
    .filter((call) => call.startsWith("GET /events?"))
    .map((call) => new URLSearchParams(call.slice(12)));

beforeEach(() => {
  history.replaceState(null, "", "/app/agents");
  resetAgent();
});

describe("an agent's page", () => {
  test("who it is: its profile's title, summary, whom it reports to, its color and its note", async () => {
    const engine = fakeEngine(true);
    const user = userEvent.setup();
    open("/app/agents/Finch");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Finch");
    expect(screen.getByText("Vault maintainer")).toBeDefined();
    expect(screen.getByText("Keeps notes current.")).toBeDefined();
    expect(screen.getByText("#f5a623")).toBeDefined();
    const [asked] = listings(engine);
    expect(asked?.get("agent")).toBe("Finch");
    expect(asked?.get("limit")).toBe(String(HISTORY));
    expect(asked?.get("since")).toMatch(/Z$/u); // the last 30 days
    // its team: the profiles that report to it
    const team = await screen.findByRole("region", {
      name: "Reporting to Finch",
    });
    expect(within(team).getByRole("button", { name: /Luna/u })).toBeDefined();
    await user.click(screen.getByRole("button", { name: "Warden" }));
    expect(location.pathname).toBe("/app/agents/Warden");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Warden",
    );
    expect(screen.getByText("Fleet manager")).toBeDefined();
  });

  test("its recent sessions, latest first, and its recent edits in words; a new edit joins at the top", async () => {
    const engine = fakeEngine(true);
    engine.events = [
      vaultEvent(5, "Finch", "append", {
        ageS: 10,
        section: "Gotchas",
        detail: { text: "2026-12-01: a.", hash: "h5" },
      }),
      vaultEvent(4, "Finch", "read", { ageS: 20, note: "Home.md" }),
      at(
        vaultEvent(3, "Finch", "write", {
          ageS: 4000,
          note: "Projects/Hub.md",
        }),
        { session: "s0" },
      ),
      at(vaultEvent(2, "Finch", "search", { ageS: 4100, note: null }), {
        session: "s0",
      }),
      vaultEvent(1, "Iris", "append", { ageS: 5 }), // another agent: not asked for, not shown
    ];
    const { events } = open("/app/agents/Finch");
    const sessions = await screen.findByRole("table", {
      name: "Recent sessions, latest first",
    });
    const rows = within(sessions).getAllByRole("row").slice(1);
    expect(
      rows.map((row) => within(row).getAllByRole("cell")[0]?.textContent),
    ).toEqual(["s1 · dev", "s0 · dev"]);
    expect(rows[0]?.textContent).toContain("2 events · 2 notes · 1 write");
    expect(rows[1]?.textContent).toContain("2 events · 1 note · 1 write");
    const edits = screen.getByRole("region", { name: "Recent edits" });
    expect(
      within(edits)
        .getAllByRole("listitem")
        // the text after the time: an edit from before midnight shows its date, "Dec 16 …", which a pattern for a
        // bare clock time missed (failed from 00:00 to 01:07 each day)
        .map((li) =>
          li.textContent.slice(li.querySelector("time")?.textContent.length),
        ),
    ).toEqual(["Bullet addedSQLite › Gotchas", "Revision savedHub"]);
    events.push(vaultEvent(9, "finch", "create", { note: "Knowledge/New.md" }));
    expect(within(edits).getAllByRole("listitem")[0]?.textContent).toContain(
      "Note createdNew",
    );
  });

  test("what it is doing now: its state, the locks it holds and the waits it is in, asked again as locks change", async () => {
    const engine = fakeEngine(true);
    const expires = new Date(Date.now() + 5 * 60_000).toISOString();
    const lease = (agent: string, note: string) => ({
      lease: `l-${agent}`,
      note,
      scope: `${note}#Gotchas`,
      section: "Gotchas",
      block: null,
      agent,
      role: "dev",
      session: "s1",
      since: new Date().toISOString(),
      expires,
    });
    engine.leases["Knowledge/Git.md"] = {
      leases: [
        lease("Finch", "Knowledge/Git.md"),
        lease("Iris", "Knowledge/Git.md"),
      ],
      waiting: [],
    };
    const { events } = open("/app/agents/Finch");
    events.push(
      vaultEvent(1, "Finch", "lease", {
        note: "Knowledge/Git.md",
        section: "Gotchas",
      }),
    );
    const now = screen.getByRole("region", { name: "Now" });
    expect(now.textContent).toContain("editing on Git › Gotchas");
    await waitFor(() => {
      expect(now.textContent).toContain(
        "Holds the edit lock on Knowledge/Git.md#Gotchas for 5 min more",
      );
    });
    expect(within(now).getAllByRole("listitem")).toHaveLength(1); // Iris's lease isn't Finch's
    engine.leases["Knowledge/Git.md"] = {
      leases: [lease("Iris", "Knowledge/Git.md")],
      waiting: [
        {
          ticket: 7,
          note: "Knowledge/Git.md",
          scope: "Knowledge/Git.md",
          agent: "finch",
          session: "s1",
          since: new Date(Date.now() - 30_000).toISOString(),
        },
      ],
    };
    events.push(
      vaultEvent(2, "Finch", "release", { note: "Knowledge/Git.md" }),
      vaultEvent(3, "Finch", "wait", { note: "Knowledge/Git.md" }),
    );
    await waitFor(() => {
      expect(now.textContent).toContain(
        "Waiting for Knowledge/Git.md for 30 s",
      );
    });
    expect(now.textContent).not.toContain("Holds");
  });

  test("View in graph picks its profile note; All activity opens the log on it; its links out are per session", async () => {
    const engine = fakeEngine(true);
    engine.health = {
      status: 200,
      body: {
        ...HEALTH,
        links: [{ name: "run", template: "https://hub/runs/{session}" }],
      },
    };
    engine.events = [vaultEvent(1, "Finch", "read")];
    const user = userEvent.setup();
    open("/app/agents/Finch");
    const sessions = await screen.findByRole("table", {
      name: "Recent sessions, latest first",
    });
    expect(
      await within(sessions).findByRole("link", { name: "Run record ↗" }),
    ).toHaveProperty("href", "https://hub/runs/s1");
    await user.click(screen.getByRole("button", { name: "View in graph" }));
    expect(location.pathname + location.search).toBe(
      "/app/graph?note=Agents%2FFinch.md",
    );
    history.replaceState(null, "", "/app/agents/Finch"); // back on the page
    await user.click(
      screen.getByRole("button", { name: "All activity in the log" }),
    );
    expect(location.pathname + location.search).toBe(
      "/app/activity?agent=Finch&range=30d",
    );
  });

  test("an agent without a profile gets a page from what it did, saying how to add one", async () => {
    const engine = fakeEngine(true);
    engine.events = [at(vaultEvent(1, "wren", "read"), { role: "scout" })];
    open("/app/agents/wren");
    expect(await screen.findByText(/No profile yet/u)).toBeDefined();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("wren");
    expect(screen.getByText("scout", { selector: "dd" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "View in graph" })).toBeNull(); // no note of its own, not on one now
  });

  test("an agent whose profile was found by its role is shown so, not as that profile's agent (3b L5)", async () => {
    const engine = fakeEngine(true);
    engine.events = [at(vaultEvent(1, "keeper", "append"), { role: "ops" })];
    open("/app/agents/keeper");
    expect(
      await screen.findByText(
        /shown with Warden’s look, found by its role \(ops\)/u,
      ),
    ).toBeDefined();
    expect(screen.getByTitle("keeper, matched by role: Warden")).toBeDefined();
    expect(screen.queryByText("Fleet manager")).toBeNull();
  });

  test("live check (3g): at the cap of events read, the page says its counts start at the oldest one read", async () => {
    const engine = fakeEngine(true);
    const many = (n: number, ageS: number) =>
      Array.from({ length: n }, (_, i) =>
        at(vaultEvent(n - i, "Finch", "read", { ageS: ageS + i }), {
          session: "burst",
        }),
      );
    engine.events = many(HISTORY + 5, 60); // 5 more than the page reads
    open("/app/agents/Finch");
    const sessions = await screen.findByRole("region", {
      name: "Recent sessions",
    });
    expect(sessions.textContent).toContain(
      `Counted from its latest ${HISTORY.toLocaleString()} events, back to`,
    );
    expect(sessions.textContent).toContain(`${String(HISTORY)} events`);
  });

  test("M2: a session's count doesn't drop as the rest of the vault gets busy", async () => {
    const engine = fakeEngine(true);
    engine.events = [vaultEvent(1, "Finch", "read", { ageS: 10 })];
    const { events } = open("/app/agents/Finch");
    const sessions = await screen.findByRole("region", {
      name: "Recent sessions",
    });
    expect(sessions.textContent).toContain("1 events");
    events.push(vaultEvent(2, "Finch", "read", { note: "Home.md" }));
    expect(sessions.textContent).toContain("2 events");
    for (let batch = 0; batch < FEED_SIZE / 100; batch += 1)
      events.push(
        ...Array.from({ length: 100 }, (_, i) =>
          vaultEvent(3 + batch * 100 + i, "Iris", "read"),
        ),
      );
    expect(sessions.textContent).toContain("2 events");
  });

  test("below the cap, no such note", async () => {
    const engine = fakeEngine(true);
    engine.events = [vaultEvent(1, "Finch", "read", { ageS: 10 })];
    open("/app/agents/Finch");
    const sessions = await screen.findByRole("region", {
      name: "Recent sessions",
    });
    expect(sessions.textContent).toContain("1 events");
    expect(sessions.textContent).not.toContain("Counted from its latest");
  });

  test("a name nobody has used says so", async () => {
    fakeEngine(true);
    open("/app/agents/Nobody");
    expect(
      await screen.findByText(
        "No agent called Nobody has done anything in the last 30 days.",
      ),
    ).toBeDefined();
  });
});

describe("the agents list leads to the pages", () => {
  test("a profile's name opens its page, All agents goes back, and so does Back", async () => {
    fakeEngine(true);
    const user = userEvent.setup();
    open("/app/agents");
    const profiles = screen.getByRole("region", { name: "Profiles" });
    await user.click(within(profiles).getByRole("button", { name: "Finch" }));
    expect(location.pathname).toBe("/app/agents/Finch");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Finch");
    await user.click(screen.getByRole("button", { name: "← All agents" }));
    expect(location.pathname).toBe("/app/agents");
    expect(screen.getByRole("region", { name: "Profiles" })).toBeDefined();
    history.pushState(null, "", "/app/agents/Luna");
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Luna");
  });
});

describe("sessionsOf", () => {
  test("groups events by session, latest first, with when, how many, the notes and the writes", () => {
    const events = [
      vaultEvent(4, "Finch", "append", { ageS: 1 }),
      at(vaultEvent(3, "Finch", "read", { ageS: 50, note: "Home.md" }), {
        session: "s0",
      }),
      vaultEvent(2, "Finch", "read", { ageS: 100 }),
      at(vaultEvent(1, "Finch", "search", { ageS: 200, note: null }), {
        session: "s0",
      }),
    ];
    const sessions = sessionsOf(events);
    expect(
      sessions.map((s) => [
        s.session,
        s.events,
        s.notes,
        s.writes,
        s.last.seq,
        s.first,
      ]),
    ).toEqual([
      ["s1", 2, 1, 1, 4, events[2]?.ts], // from its oldest event to its newest
      ["s0", 2, 1, 0, 3, events[3]?.ts],
    ]);
  });
});

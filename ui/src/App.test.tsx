import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import { isSwitcherKey } from "./components/QuickSwitcher.tsx";
import { STATUS_EVERY_MS } from "./hooks.ts";
import { LAYOUT_KEY } from "./layout.ts";
import { resetCurrentNote } from "./notes/current.ts";
import { resetSearch } from "./search/state.ts";
import {
  agentProfile,
  fakeEngine,
  renderedNote,
  searchResult,
} from "./test/fakeEngine.ts";
import { FakeEventSource, vaultEvent } from "./test/fakeEventSource.ts";
import { media } from "./test/setup.ts";

describe("signing in", () => {
  test("the token opens the shell; a wrong one says so", async () => {
    const engine = fakeEngine(false);
    const user = userEvent.setup();
    render(<App />);
    const field = await screen.findByLabelText("Token");
    const button = screen.getByRole("button", { name: "Sign in" });
    expect(button).toHaveProperty("disabled", true); // nothing typed yet

    await user.type(field, "prae_wrong");
    await user.click(button);
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "That token isn't valid.",
    );

    await user.clear(field);
    await user.type(field, ` ${engine.token} `); // pasted with spaces around it
    await user.click(button);
    expect(await screen.findByText("devVault")).toBeDefined(); // the breadcrumb starts with the vault's name
    expect(engine.calls).toContain("POST /session");
  });

  test("L6: a session check answered 401 shows the sign-in, not 'Connecting…' for good", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response("{}", { status: 401 })),
    );
    render(<App />);
    expect(await screen.findByLabelText("Token")).toBeDefined();
  });

  test("an engine that can't be reached is said, and asked again", async () => {
    fakeEngine(true);
    const failing = vi.fn(() =>
      Promise.reject(new TypeError("Failed to fetch")),
    );
    const working = globalThis.fetch;
    vi.stubGlobal("fetch", failing);
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText("Can't reach the engine.")).toBeDefined();
    vi.stubGlobal("fetch", working);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("devVault")).toBeDefined();
  });
});

describe("the shell", () => {
  test("shows where you are, the engine's state and the rail", async () => {
    fakeEngine(true);
    history.replaceState(null, "", "/app/search");
    render(<App />);
    const crumbs = await screen.findByRole("navigation", {
      name: "Breadcrumb",
    });
    await waitFor(() => {
      expect(crumbs.textContent).toBe("devVaultSearch");
    });
    expect(screen.getByText("Engine 0.0.1")).toBeDefined();
    expect(screen.getByText("Git sync off")).toBeDefined();
    const rail = screen.getByRole("navigation", { name: "Screens" });
    expect(
      within(rail)
        .getByRole("button", { name: "Search" })
        .getAttribute("aria-current"),
    ).toBe("page");
    const inbox = within(rail).getByRole("button", { name: "Inbox (Phase 4)" });
    expect(inbox).toHaveProperty("disabled", true);
    expect(document.title).toBe("Search · devVault");
  });

  test("the rail changes the screen and the URL; Back goes back", async () => {
    fakeEngine(true);
    const user = userEvent.setup();
    render(<App />);
    const rail = await screen.findByRole("navigation", { name: "Screens" });
    await user.click(
      within(rail).getByRole("button", { name: "Activity log" }),
    );
    expect(location.pathname).toBe("/app/activity");
    expect(
      screen.getByRole("navigation", { name: "Breadcrumb" }).textContent,
    ).toBe("devVaultActivity log");
    act(() => {
      history.back();
    });
    await waitFor(() => {
      expect(location.pathname).toBe("/app/");
    });
    await waitFor(() => {
      expect(
        screen.getByRole("navigation", { name: "Breadcrumb" }).textContent,
      ).toBe("devVaultLive graph");
    });
  });

  test("Task 3e: the breadcrumb follows the open note; the rail brings it back after another screen", async () => {
    const engine = fakeEngine(true);
    engine.graph = {
      nodes: [
        {
          path: "Knowledge/Tools/SQLite.md",
          id: null,
          title: "SQLite",
          type: null,
          status: null,
          active: true,
          tokens: 9,
          updated: null,
          tags: [],
          aliases: [],
        },
      ],
      edges: [],
    };
    engine.notes["Knowledge/Tools/SQLite.md"] = renderedNote(
      "Knowledge/Tools/SQLite.md",
      "# SQLite\n\nWAL mode.\n",
    );
    history.replaceState(null, "", "/app/notes/Knowledge/Tools/SQLite.md");
    resetCurrentNote();
    const user = userEvent.setup();
    render(<App />);
    const crumbs = await screen.findByRole("navigation", {
      name: "Breadcrumb",
    });
    await waitFor(() => {
      expect(
        [...crumbs.querySelectorAll("li")].map((li) => li.textContent),
      ).toEqual(["devVault", "Notes", "Knowledge", "Tools", "SQLite"]);
    });
    expect(document.title).toBe("SQLite · devVault");
    expect(await screen.findByText(/WAL mode/)).toBeDefined();

    const rail = screen.getByRole("navigation", { name: "Screens" });
    await user.click(
      within(rail).getByRole("button", { name: "Activity log" }),
    );
    expect(location.pathname).toBe("/app/activity");
    expect(crumbs.textContent).toBe("devVaultActivity log");
    await user.click(within(rail).getByRole("button", { name: "Notes" }));
    expect(location.pathname).toBe("/app/notes/Knowledge/Tools/SQLite.md"); // the note open there, not /app/notes
  });

  test("audit 3f M1: back on Search by the rail, the URL names the search again, so a reload or a link shows it", async () => {
    const engine = fakeEngine(true);
    engine.search = () => ({
      status: 200,
      body: {
        results: [searchResult("Knowledge/SQLite.md", "- WAL mode.")],
        tokens: 9,
        printed: "1.",
      },
    });
    history.replaceState(null, "", "/app/search?q=sqlite&unit=section");
    resetSearch();
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText("- WAL mode.")).toBeDefined();
    const rail = screen.getByRole("navigation", { name: "Screens" });
    await user.click(
      within(rail).getByRole("button", { name: "Activity log" }),
    );
    expect(location.pathname).toBe("/app/activity");
    await user.click(within(rail).getByRole("button", { name: "Search" }));
    expect(location.pathname + location.search).toBe(
      "/app/search?q=sqlite&unit=section",
    );
    expect(
      screen.getByRole<HTMLInputElement>("searchbox", {
        name: "Search the vault",
      }).value,
    ).toBe("sqlite");
  });

  test("audit 3e M1: an agent's rename of the note open in Notes keeps the screen in front and its history; Notes follows it", async () => {
    const engine = fakeEngine(true);
    const graph = (path: string) => ({
      nodes: [
        {
          path,
          id: null,
          title: path.replace(/^.*\//u, "").replace(/\.md$/u, ""),
          type: null,
          status: null,
          active: true,
          tokens: 9,
          updated: null,
          tags: [],
          aliases: [],
        },
      ],
      edges: [],
    });
    engine.graph = graph("Knowledge/SQLite.md");
    engine.notes["Knowledge/SQLite.md"] = renderedNote(
      "Knowledge/SQLite.md",
      "WAL mode.\n",
    );
    engine.notes["Knowledge/SQLite engine.md"] = renderedNote(
      "Knowledge/SQLite engine.md",
      "WAL mode.\n",
    );
    history.replaceState(null, "", "/app/notes/Knowledge/SQLite.md");
    resetCurrentNote();
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText(/WAL mode/)).toBeDefined();
    const crumbs = screen.getByRole("navigation", { name: "Breadcrumb" });
    const rail = screen.getByRole("navigation", { name: "Screens" });
    await user.click(
      within(rail).getByRole("button", { name: "Activity log" }),
    );
    expect(location.pathname).toBe("/app/activity");
    const steps = history.length;

    engine.graph = graph("Knowledge/SQLite engine.md");
    act(() => {
      FakeEventSource.latest().send(
        vaultEvent(7, "finch", "rename", {
          note: "Knowledge/SQLite engine.md",
          detail: { renamed_from: "Knowledge/SQLite.md" },
        }),
      );
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(location.pathname).toBe("/app/activity"); // the screen in front stays
    expect(crumbs.textContent).toBe("devVaultActivity log");
    expect(history.length).toBe(steps);
    history.back(); // the step before it is still the note, which shows under its new name
    await waitFor(() => {
      expect(location.pathname).toBe("/app/notes/Knowledge/SQLite%20engine.md");
    });
    expect(history.length).toBe(steps);
    history.forward();
    await waitFor(() => {
      expect(location.pathname).toBe("/app/activity");
    });

    await user.click(within(rail).getByRole("button", { name: "Notes" }));
    expect(location.pathname).toBe("/app/notes/Knowledge/SQLite%20engine.md"); // Notes holds the new name
    expect(crumbs.textContent).toBe("devVaultNotesKnowledgeSQLite engine");
  });

  test("live re-check: back in Notes after renames off-screen, the reader asks only for the last name, never an old one", async () => {
    const engine = fakeEngine(true);
    engine.notes["Knowledge/SQLite.md"] = renderedNote(
      "Knowledge/SQLite.md",
      "WAL mode.\n",
    );
    engine.notes["Knowledge/SQLite WAL.md"] = renderedNote(
      "Knowledge/SQLite WAL.md",
      "WAL mode.\n",
    );
    history.replaceState(null, "", "/app/notes/Knowledge/SQLite.md");
    resetCurrentNote();
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText(/WAL mode/)).toBeDefined();
    const rail = screen.getByRole("navigation", { name: "Screens" });
    await user.click(
      within(rail).getByRole("button", { name: "Activity log" }),
    );
    const from = engine.calls.length;
    act(() => {
      // two renames while the reader is away: SQLite → SQLite engine → SQLite WAL
      FakeEventSource.latest().send(
        vaultEvent(7, "finch", "rename", {
          note: "Knowledge/SQLite engine.md",
          detail: { renamed_from: "Knowledge/SQLite.md" },
        }),
      );
      FakeEventSource.latest().send(
        vaultEvent(8, "finch", "rename", {
          note: "Knowledge/SQLite WAL.md",
          detail: { renamed_from: "Knowledge/SQLite engine.md" },
        }),
      );
    });
    await user.click(within(rail).getByRole("button", { name: "Notes" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "SQLite WAL" }),
    ).toBeDefined();
    await waitFor(() => {
      expect(location.pathname).toBe("/app/notes/Knowledge/SQLite%20WAL.md");
    });
    const asked = engine.calls
      .slice(from)
      .filter((call) => /^GET \/(notes|leases)\?/u.test(call));
    expect(asked.length).toBeGreaterThan(0);
    for (const call of asked) expect(call).toContain("SQLite+WAL.md"); // neither old name, which would be a 404
  });

  test("audit 3e M1: with Notes in front, a rename takes the new name in place, anchor kept, no step in history", async () => {
    const engine = fakeEngine(true);
    engine.notes["A.md"] = renderedNote("A.md", "# Top\n\nText.\n");
    engine.notes["B.md"] = renderedNote("B.md", "# Top\n\nText.\n");
    history.replaceState(null, "", "/app/notes/A.md#Top");
    resetCurrentNote();
    render(<App />);
    expect(await screen.findByText("Text.")).toBeDefined();
    const steps = history.length;
    act(() => {
      FakeEventSource.latest().send(
        vaultEvent(3, "finch", "rename", {
          note: "B.md",
          detail: { renamed_from: "A.md" },
        }),
      );
    });
    await waitFor(() => {
      expect(location.pathname + location.hash).toBe("/app/notes/B.md#Top");
    });
    expect(history.length).toBe(steps);
    expect(
      screen.getByRole("navigation", { name: "Breadcrumb" }).textContent,
    ).toBe("devVaultNotesB");
  });

  test("opens screens as panes and remembers the layout", async () => {
    fakeEngine(true);
    const user = userEvent.setup();
    render(<App />);
    const rail = await screen.findByRole("navigation", { name: "Screens" });
    await user.click(within(rail).getByRole("button", { name: "Notes" }));
    await waitFor(() => {
      const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "{}") as {
        panels?: Record<string, unknown>;
      };
      expect(Object.keys(saved.panels ?? {}).sort()).toEqual([
        "graph",
        "notes",
      ]);
    });
  });

  test("signing out ends the session and shows the sign-in screen", async () => {
    const engine = fakeEngine(true);
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await screen.findByLabelText("Token")).toBeDefined();
    expect(engine.calls).toContain("DELETE /session");
    expect(engine.signedIn).toBe(false);
  });

  test("M3: a sign-out that fails keeps the shell and says so; trying again signs out", async () => {
    const engine = fakeEngine(true);
    const user = userEvent.setup();
    render(<App />);
    engine.signOut = "network-error"; // the engine restarting, or the tailnet down
    await user.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(
      await screen.findByText(
        "Couldn't sign out: Can't reach the engine. Try again.",
      ),
    ).toBeDefined();
    expect(screen.queryByLabelText("Token")).toBeNull();
    expect(engine.signedIn).toBe(true);
    engine.signOut = { status: 502, body: {} }; // a proxy's error isn't a sign-out either
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect(
      await screen.findByText("Couldn't sign out: HTTP 502. Try again."),
    ).toBeDefined();
    engine.signOut = null;
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByLabelText("Token")).toBeDefined();
    expect(engine.signedIn).toBe(false);
  });

  test("a session that ends elsewhere brings the sign-in screen back at the next status check", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const engine = fakeEngine(true);
      render(<App />);
      expect(await screen.findByText("Engine 0.0.1")).toBeDefined();
      engine.signedIn = false; // revoked on the hub, say
      await act(async () => {
        await vi.advanceTimersByTimeAsync(STATUS_EVERY_MS);
      });
      expect(await screen.findByLabelText("Token")).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("an engine that stops answering is shown as unreachable", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const engine = fakeEngine(true);
      render(<App />);
      expect(await screen.findByText("Engine 0.0.1")).toBeDefined();
      engine.health = "network-error";
      await act(async () => {
        await vi.advanceTimersByTimeAsync(STATUS_EVERY_MS);
      });
      expect(await screen.findByText("Engine unreachable")).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("on a phone", () => {
  test("the screens stack, with a tab bar instead of the rail and no panes", async () => {
    media.phone = true;
    fakeEngine(true);
    const user = userEvent.setup();
    const { container } = render(<App />);
    const tabs = await screen.findByRole("navigation", { name: "Screens" });
    expect(tabs.className).toBe("tabbar");
    expect(container.querySelector(".dock")).toBeNull();
    expect(screen.getByRole("heading", { name: "Live graph" })).toBeDefined();
    await user.click(within(tabs).getByRole("button", { name: "Agents" }));
    expect(await screen.findByRole("heading", { name: "Agents" })).toBeDefined(); // fetched when first opened
    expect(location.pathname).toBe("/app/agents");
  });
});

describe("the event stream", () => {
  test("the agents screen shows who is doing what, and the activity log the events as they come", async () => {
    const engine = fakeEngine(true);
    engine.events = [
      vaultEvent(2, "ada", "append", { ageS: 5, section: "Gotchas" }),
      vaultEvent(1, "bo", "search", { ageS: 8 }),
    ];
    history.replaceState(null, "", "/app/agents");
    const user = userEvent.setup();
    render(<App />);
    const agents = await screen.findByRole("region", { name: "Agents now" });
    await waitFor(() => {
      expect(
        within(agents)
          .getAllByRole("listitem")
          .map((row) => row.textContent),
      ).toEqual([
        "AadaeditingdevKnowledge/SQLite.md › Gotchas", // initials badge, name, state, role, where
        "BboreadingdevKnowledge/SQLite.md",
      ]);
    });
    expect(screen.getByText("Connecting …")).toBeDefined();

    const source = FakeEventSource.latest();
    expect(source.url).toBe("/events?last_id=2");
    act(() => {
      source.open();
      source.send(vaultEvent(3, "bo", "lease", { note: "Projects/Hub.md" }));
    });
    expect(screen.getByTitle("The live event stream").textContent).toBe("Live");
    expect(within(agents).getAllByRole("listitem")[0]?.textContent).toBe(
      "BboeditingdevProjects/Hub.md",
    );
    await user.click(
      within(screen.getByRole("navigation", { name: "Screens" })).getByRole(
        "button",
        { name: "Activity log" },
      ),
    );
    const log = await screen.findByRole("table", {
      name: "Events, newest first",
    });
    await waitFor(() => {
      expect(
        within(log)
          .getAllByRole("row")
          .slice(1)
          .map((row) => row.textContent.replace(/^\d\d:\d\d:\d\d/u, "")),
      ).toEqual([
        "BboEdit lock acquiredHub", // the live event, at the top
        "AadaBullet addedSQLite › Gotchas",
        "BboSearchedSQLite",
      ]);
    });

    act(() => {
      source.drop();
    });
    expect(screen.getByText("Reconnecting …")).toBeDefined();
  });

  test("agents turn idle as time passes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const engine = fakeEngine(true);
      engine.events = [vaultEvent(1, "ada", "append")];
      history.replaceState(null, "", "/app/agents");
      render(<App />);
      const agents = await screen.findByRole("region", { name: "Agents now" });
      expect(await within(agents).findByText("editing")).toBeDefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(21_000);
      });
      expect(within(agents).getByText("idle")).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("a stream refused because the session ended brings the sign-in screen back", async () => {
    const engine = fakeEngine(true);
    render(<App />);
    expect(await screen.findByText("devVault")).toBeDefined();
    await waitFor(() => {
      expect(FakeEventSource.instances).toHaveLength(1);
    });
    engine.signedIn = false; // the token was revoked: the engine ended the stream, and the browser's retry got 401
    act(() => {
      FakeEventSource.latest().fail();
    });
    expect(await screen.findByLabelText("Token")).toBeDefined();
    expect(FakeEventSource.latest().closed).toBe(true);
  });
});

describe("agent profiles (Task 3b)", () => {
  test("the agents screen lists the profiles, and agents seen without one as badges", async () => {
    const engine = fakeEngine(true);
    engine.profiles = [
      agentProfile("Finch", {
        role: "vault",
        title: "Vault maintainer",
        color: "#f5a623",
        avatar: "Agents/avatars/finch.png",
        summary: "Keeps notes current.",
      }),
      agentProfile("Luna", { role: "test" }),
    ];
    engine.events = [
      vaultEvent(2, "wren", "read", { ageS: 5 }),
      vaultEvent(1, "finch", "append", { ageS: 8 }),
    ]; // finch: by name
    history.replaceState(null, "", "/app/agents");
    const { container } = render(<App />);
    const profiles = await screen.findByRole("region", { name: "Profiles" });
    await waitFor(() => {
      expect(within(profiles).getAllByRole("listitem")).toHaveLength(2);
    });
    const finch = within(profiles).getByTitle("Finch, Vault maintainer");
    expect(finch.querySelector("img")?.getAttribute("src")).toBe(
      "/files/Agents/avatars/finch.png",
    );
    expect(within(profiles).getByText("Keeps notes current.")).toBeDefined();
    expect(within(profiles).getByTitle("Luna").textContent).toBe("L"); // no image: the badge
    expect(within(profiles).queryAllByRole("img")).toEqual([]); // L6: the name is written beside each avatar
    expect(within(profiles).getByText("test")).toBeDefined(); // no title: the role
    const unprofiled = screen.getByRole("region", {
      name: "Seen without a profile",
    });
    expect(
      within(unprofiled)
        .getAllByRole("listitem")
        .map((row) => row.textContent),
    ).toEqual(["Wwrendev"]);
    // finch's picture, in its profile and in agents now (Task 3g); the top bar shows it again, as finch is at work (3f)
    expect(container.querySelectorAll("section.agents img")).toHaveLength(2);
    expect(container.querySelectorAll("header .bar-agents img")).toHaveLength(
      1,
    );
  });

  test("agents now shows an agent's own profile with its image and title", async () => {
    const engine = fakeEngine(true);
    engine.profiles = [
      agentProfile("Finch", {
        role: "dev",
        title: "Vault maintainer",
        avatar: "Agents/avatars/finch.png",
      }),
    ];
    engine.events = [vaultEvent(1, "finch", "append", { ageS: 5 })];
    history.replaceState(null, "", "/app/agents");
    render(<App />);
    const agents = await screen.findByRole("region", { name: "Agents now" });
    const row = await within(agents).findByRole("listitem");
    expect(
      within(row).getByTitle("finch, Vault maintainer").querySelector("img"),
    ).not.toBeNull();
    expect(row.textContent).toBe(
      "fincheditingVault maintainerKnowledge/SQLite.md",
    );
  });

  test("L5: an agent whose profile was found by its role is marked, not shown as that profile's agent", async () => {
    const engine = fakeEngine(true);
    engine.profiles = [
      agentProfile("Finch", {
        role: "dev",
        title: "Vault maintainer",
        avatar: "Agents/avatars/finch.png",
      }),
    ];
    engine.events = [vaultEvent(1, "builder", "append", { ageS: 5 })]; // named after its role, as today's legion
    history.replaceState(null, "", "/app/agents");
    const { container } = render(<App />);
    const agents = await screen.findByRole("region", { name: "Agents now" });
    const row = await within(agents).findByRole("listitem");
    const avatar = within(row).getByTitle("builder, matched by role: Finch");
    expect(avatar.className).toContain("avatar-by-role");
    expect(container.querySelector(".presence-list img")).toBeNull(); // Finch's picture isn't lent to builder
    expect(row.textContent).toBe(
      "Bbuildereditingdev · by role: FinchKnowledge/SQLite.md",
    );
  });

  test("with no profiles the agents screen says how to add one", async () => {
    fakeEngine(true);
    history.replaceState(null, "", "/app/agents");
    render(<App />);
    expect(await screen.findByText(/No profiles yet/)).toBeDefined();
  });
});

describe("the quick switcher", () => {
  const node = (
    path: string,
    aliases: string[] = [],
    updated: string | null = null,
  ) => ({
    path,
    id: null,
    title: path.replace(/^.*\//u, "").replace(/\.md$/u, ""),
    type: null,
    status: null,
    active: true,
    tokens: 10,
    updated,
    tags: [],
    aliases,
  });
  function vault() {
    const engine = fakeEngine(true);
    engine.graph = {
      nodes: [
        node("Home.md", [], "2026-09-01"),
        node("Knowledge/SQLite.md", ["database"], "2026-11-20"),
        node("Knowledge/Git.md", [], "2026-12-01"),
        { path: null, target: "Someday" },
      ],
      edges: [],
    };
    for (const path of ["Home.md", "Knowledge/SQLite.md", "Knowledge/Git.md"]) {
      engine.notes[path] = renderedNote(path, `The note ${path}.\n`);
    }
    return engine;
  }

  test("Ctrl+O from any screen: recent notes first; typing finds one; the arrows and Enter open it in Notes", async () => {
    vault();
    localStorage.setItem("praetorium.recent.v1", JSON.stringify(["Home.md"]));
    history.replaceState(null, "", "/app/agents");
    resetCurrentNote();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText(/No profiles yet/);
    await user.keyboard("{Control>}o{/Control}");
    const box = await screen.findByRole("dialog", { name: "Open a note" });
    const field = within(box).getByRole("combobox", { name: "Find a note" });
    expect(document.activeElement).toBe(field);
    const options = () =>
      within(box)
        .getAllByRole("option")
        .map((option) => option.textContent);
    await waitFor(() => {
      expect(options()).toEqual(["Home", "GitKnowledge", "SQLiteKnowledge"]); // the recent one, then by updated
    });
    expect(
      within(box).getAllByRole("option")[0]?.getAttribute("aria-selected"),
    ).toBe("true");

    await user.type(field, "gi");
    await waitFor(() => {
      expect(options()[0]).toBe("GitKnowledge");
    });
    await user.keyboard("{ArrowDown}{ArrowUp}{ArrowUp}"); // round to the last, then back
    const active = within(box)
      .getAllByRole("option")
      .find((option) => option.getAttribute("aria-selected") === "true");
    expect(field.getAttribute("aria-activedescendant")).toBe(active?.id);
    await user.clear(field);
    await user.type(field, "database");
    expect(options()).toEqual(["SQLitealias databaseKnowledge"]); // found by its alias
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(location.pathname).toBe("/app/notes/Knowledge/SQLite.md");
    expect(
      await screen.findByText("The note Knowledge/SQLite.md."),
    ).toBeDefined();
    expect(
      JSON.parse(localStorage.getItem("praetorium.recent.v1") ?? "[]"),
    ).toEqual(["Knowledge/SQLite.md", "Home.md"]);
  });

  test("the top bar's button opens it; Escape or a click outside closes it, the focus back where it was", async () => {
    vault();
    history.replaceState(null, "", "/app/agents");
    const user = userEvent.setup();
    render(<App />);
    const button = await screen.findByRole("button", { name: "Open a note" });
    expect(button.getAttribute("title")).toBe("Open a note (Ctrl+O)");
    await user.click(button);
    const field = await screen.findByRole("combobox", { name: "Find a note" });
    await user.type(field, "zzz");
    expect(await screen.findByText("No note matches “zzz”.")).toBeDefined();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(button);

    await user.click(button);
    await screen.findByRole("dialog");
    const backdrop = document.querySelector(".switcher-backdrop");
    await user.pointer({ keys: "[MouseLeft]", target: backdrop as Element });
    expect(screen.queryByRole("dialog")).toBeNull();

    // a click on a note opens it
    await user.click(button);
    const box = await screen.findByRole("dialog");
    await user.click(await within(box).findByText("Git"));
    expect(location.pathname).toBe("/app/notes/Knowledge/Git.md");
  });

  test("audit 3e L10: a click inside the box, off the field, keeps the keys working", async () => {
    vault();
    history.replaceState(null, "", "/app/agents");
    const user = userEvent.setup();
    render(<App />);
    await user.click(
      await screen.findByRole("button", { name: "Open a note" }),
    );
    const field = await screen.findByRole("combobox", { name: "Find a note" });
    await user.type(field, "zzz");
    await user.click(await screen.findByText("No note matches “zzz”.")); // the status line
    expect(document.activeElement).toBe(field);
    await user.click(document.querySelector(".switcher-help") as Element);
    expect(document.activeElement).toBe(field);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("audit 3e L10: Ctrl+O by the key in O's place on a non-Latin layout; by the letter on a Latin one", () => {
    const press = (
      key: string,
      code: string,
      more: Partial<KeyboardEvent> = {},
    ) =>
      isSwitcherKey({
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        key,
        code,
        ...more,
      });
    expect(press("o", "KeyO")).toBe(true);
    expect(press("щ", "KeyO")).toBe(true); // Russian
    expect(press("ο", "KeyO")).toBe(true); // Greek omicron
    expect(press("r", "KeyO")).toBe(false); // Dvorak: Ctrl+R stays the browser's reload
    expect(press("o", "KeyS")).toBe(true); // Dvorak's O
    expect(press("щ", "KeyO", { shiftKey: true })).toBe(false);
    expect(press("o", "KeyO", { ctrlKey: false })).toBe(false);
    expect(press("o", "KeyO", { ctrlKey: false, metaKey: true })).toBe(true);
  });

  test("a vault that can't be listed says so", async () => {
    const engine = vault();
    engine.graph = "network-error";
    history.replaceState(null, "", "/app/agents");
    const user = userEvent.setup();
    render(<App />);
    await user.click(
      await screen.findByRole("button", { name: "Open a note" }),
    );
    expect(await screen.findByText(/^Couldn't list the notes/)).toBeDefined();
  });
});

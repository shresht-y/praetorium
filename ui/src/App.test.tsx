import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import { STATUS_EVERY_MS } from "./hooks.ts";
import { LAYOUT_KEY } from "./layout.ts";
import { agentProfile, fakeEngine } from "./test/fakeEngine.ts";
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
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "That token isn't valid.");

    await user.clear(field);
    await user.type(field, ` ${engine.token} `); // pasted with spaces around it
    await user.click(button);
    expect(await screen.findByText("devVault")).toBeDefined(); // the breadcrumb starts with the vault's name
    expect(engine.calls).toContain("POST /session");
  });

  test("L6: a session check answered 401 shows the sign-in, not 'Connecting…' for good", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("{}", { status: 401 })));
    render(<App />);
    expect(await screen.findByLabelText("Token")).toBeDefined();
  });

  test("an engine that can't be reached is said, and asked again", async () => {
    fakeEngine(true);
    const failing = vi.fn(() => Promise.reject(new TypeError("Failed to fetch")));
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
    const crumbs = await screen.findByRole("navigation", { name: "Breadcrumb" });
    await waitFor(() => {
      expect(crumbs.textContent).toBe("devVaultSearch");
    });
    expect(screen.getByText("Engine 0.0.1")).toBeDefined();
    expect(screen.getByText("Git sync off")).toBeDefined();
    const rail = screen.getByRole("navigation", { name: "Screens" });
    expect(within(rail).getByRole("button", { name: "Search" }).getAttribute("aria-current")).toBe("page");
    const inbox = within(rail).getByRole("button", { name: "Inbox (Phase 4)" });
    expect(inbox).toHaveProperty("disabled", true);
    expect(document.title).toBe("Search · devVault");
  });

  test("the rail changes the screen and the URL; Back goes back", async () => {
    fakeEngine(true);
    const user = userEvent.setup();
    render(<App />);
    const rail = await screen.findByRole("navigation", { name: "Screens" });
    await user.click(within(rail).getByRole("button", { name: "Activity log" }));
    expect(location.pathname).toBe("/app/activity");
    expect(screen.getByRole("navigation", { name: "Breadcrumb" }).textContent).toBe("devVaultActivity log");
    act(() => {
      history.back();
    });
    await waitFor(() => {
      expect(location.pathname).toBe("/app/");
    });
    await waitFor(() => {
      expect(screen.getByRole("navigation", { name: "Breadcrumb" }).textContent).toBe("devVaultLive graph");
    });
  });

  test("opens screens as panes and remembers the layout", async () => {
    fakeEngine(true);
    const user = userEvent.setup();
    render(<App />);
    const rail = await screen.findByRole("navigation", { name: "Screens" });
    await user.click(within(rail).getByRole("button", { name: "Notes" }));
    await waitFor(() => {
      const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "{}") as { panels?: Record<string, unknown> };
      expect(Object.keys(saved.panels ?? {}).sort()).toEqual(["graph", "notes"]);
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
    expect(await screen.findByText("Couldn't sign out: Can't reach the engine. Try again.")).toBeDefined();
    expect(screen.queryByLabelText("Token")).toBeNull();
    expect(engine.signedIn).toBe(true);
    engine.signOut = { status: 502, body: {} }; // a proxy's error isn't a sign-out either
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByText("Couldn't sign out: HTTP 502. Try again.")).toBeDefined();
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
    expect(screen.getByRole("heading", { name: "Agents" })).toBeDefined();
    expect(location.pathname).toBe("/app/agents");
  });
});

describe("the event stream", () => {
  test("the activity screen shows who is doing what, and the feed as it comes", async () => {
    const engine = fakeEngine(true);
    engine.events = [vaultEvent(2, "ada", "append", { ageS: 5, section: "Gotchas" }), vaultEvent(1, "bo", "search", { ageS: 8 })];
    history.replaceState(null, "", "/app/activity");
    render(<App />);
    const agents = await screen.findByRole("region", { name: "Agents now" });
    await waitFor(() => {
      expect(within(agents).getAllByRole("listitem").map((row) => row.textContent)).toEqual([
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
    const feed = screen.getByRole("list", { name: "Events, newest first" });
    const first = within(feed).getAllByRole("listitem")[0];
    expect(first?.textContent).toMatch(/^\d\d:\d\d:\d\d\s*BboleaseProjects\/Hub\.md$/);
    expect(within(agents).getAllByRole("listitem")[0]?.textContent).toBe("BboeditingdevProjects/Hub.md");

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
      history.replaceState(null, "", "/app/activity");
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
      agentProfile("Finch", { role: "vault", title: "Vault maintainer", color: "#f5a623", avatar: "Agents/avatars/finch.png", summary: "Keeps notes current." }),
      agentProfile("Luna", { role: "test" }),
    ];
    engine.events = [vaultEvent(2, "wren", "read", { ageS: 5 }), vaultEvent(1, "finch", "append", { ageS: 8 })]; // finch: by name
    history.replaceState(null, "", "/app/agents");
    const { container } = render(<App />);
    const profiles = await screen.findByRole("region", { name: "Profiles" });
    await waitFor(() => {
      expect(within(profiles).getAllByRole("listitem")).toHaveLength(2);
    });
    const finch = within(profiles).getByTitle("Finch, Vault maintainer");
    expect(finch.querySelector("img")?.getAttribute("src")).toBe("/files/Agents/avatars/finch.png");
    expect(within(profiles).getByText("Keeps notes current.")).toBeDefined();
    expect(within(profiles).getByTitle("Luna").textContent).toBe("L"); // no image: the badge
    expect(within(profiles).queryAllByRole("img")).toEqual([]); // L6: the name is written beside each avatar
    expect(within(profiles).getByText("test")).toBeDefined(); // no title: the role
    const unprofiled = screen.getByRole("region", { name: "Seen without a profile" });
    expect(within(unprofiled).getAllByRole("listitem").map((row) => row.textContent)).toEqual(["Wwrendev"]);
    expect(container.querySelectorAll("img")).toHaveLength(1);
  });

  test("the activity screen shows an agent's own profile with its image and title", async () => {
    const engine = fakeEngine(true);
    engine.profiles = [agentProfile("Finch", { role: "dev", title: "Vault maintainer", avatar: "Agents/avatars/finch.png" })];
    engine.events = [vaultEvent(1, "finch", "append", { ageS: 5 })];
    history.replaceState(null, "", "/app/activity");
    render(<App />);
    const agents = await screen.findByRole("region", { name: "Agents now" });
    const row = await within(agents).findByRole("listitem");
    expect(within(row).getByTitle("finch, Vault maintainer").querySelector("img")).not.toBeNull();
    expect(row.textContent).toBe("fincheditingVault maintainerKnowledge/SQLite.md");
  });

  test("L5: an agent whose profile was found by its role is marked, not shown as that profile's agent", async () => {
    const engine = fakeEngine(true);
    engine.profiles = [agentProfile("Finch", { role: "dev", title: "Vault maintainer", avatar: "Agents/avatars/finch.png" })];
    engine.events = [vaultEvent(1, "builder", "append", { ageS: 5 })]; // named after its role, as today's legion
    history.replaceState(null, "", "/app/activity");
    const { container } = render(<App />);
    const agents = await screen.findByRole("region", { name: "Agents now" });
    const row = await within(agents).findByRole("listitem");
    const avatar = within(row).getByTitle("builder, matched by role: Finch");
    expect(avatar.className).toContain("avatar-by-role");
    expect(container.querySelector("img")).toBeNull(); // Finch's picture isn't lent, in the row or the feed
    expect(row.textContent).toBe("Bbuildereditingdev · by role: FinchKnowledge/SQLite.md");
  });

  test("with no profiles the agents screen says how to add one", async () => {
    fakeEngine(true);
    history.replaceState(null, "", "/app/agents");
    render(<App />);
    expect(await screen.findByText(/No profiles yet/)).toBeDefined();
  });
});

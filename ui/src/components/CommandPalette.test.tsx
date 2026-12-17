// The command palette and its live leases dialog (Task 3g, increment 6), in the app: Ctrl+P from any screen, the
// commands that apply there, the used ones first, and the edit locks kept current.
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";
import { App } from "../App.tsx";
import { resetAgent } from "../agents/current.ts";
import type { LeaseHeld } from "../api.ts";
import { resetCurrentNote } from "../notes/current.ts";
import { USED_KEY } from "../palette/commands.ts";
import { agentProfile, fakeEngine } from "../test/fakeEngine.ts";
import { FakeEventSource, vaultEvent } from "../test/fakeEventSource.ts";

const node = (path: string, aliases: string[] = []) => ({
  path,
  id: null,
  title: path.replace(/^.*\//u, "").replace(/\.md$/u, ""),
  type: null,
  status: null,
  active: true,
  tokens: 10,
  updated: null,
  tags: [],
  aliases,
});

function vault() {
  const engine = fakeEngine(true);
  engine.graph = {
    nodes: [node("Home.md"), node("Knowledge/SQLite.md", ["database"])],
    edges: [],
  };
  engine.profiles = [
    agentProfile("Finch", { role: "dev", title: "Vault maintainer" }),
  ];
  return engine;
}

async function start(path: string) {
  history.replaceState(null, "", path);
  resetCurrentNote();
  resetAgent();
  const user = userEvent.setup();
  render(<App />);
  await screen.findByText("devVault");
  return user;
}

const palette = () => screen.getByRole("dialog", { name: "Command palette" });
const options = () =>
  within(palette())
    .getAllByRole("option")
    .map((option) => option.textContent);

// (each test starts on the search screen: the graph's layout needs a Worker, which jsdom lacks)
describe("the command palette", () => {
  test("Ctrl+P lists what applies here; typing finds a command; Enter runs it and it comes first next time", async () => {
    vault();
    const user = await start("/app/search");
    await user.keyboard("{Control>}p{/Control}");
    const field = within(palette()).getByRole("combobox", {
      name: "Find a command",
    });
    expect(document.activeElement).toBe(field);
    await waitFor(() => {
      expect(options()).toContain("SQLiteKnowledge"); // the notes, once /graph answers
    });
    expect(options().slice(0, 5)).toEqual([
      "Go to Live graphScreens",
      "Go to NotesScreens",
      "Go to AgentsScreens",
      "Go to Activity logScreens",
      "Show edit locksLeases",
    ]); // not search: it is here
    expect(options()).toContain("Finchagent");

    await user.type(field, "activ");
    expect(options()[0]).toBe("Go to Activity logScreens");
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(location.pathname).toBe("/app/activity");
    expect(JSON.parse(localStorage.getItem(USED_KEY) ?? "[]")).toEqual([
      "screen:activity",
    ]);

    // on the log now: the log isn't offered, though used; going to the graph is, in its place
    await user.keyboard("{Control>}p{/Control}");
    await waitFor(() => {
      expect(options()[0]).toBe("Go to Live graphScreens");
    });
    expect(options()).not.toContain("Go to Activity logScreens");
    await user.type(within(palette()).getByRole("combobox"), "go to search");
    await user.keyboard("{Enter}");
    expect(location.pathname).toBe("/app/search");
    // back where the log applies: the used commands lead, newest first
    await user.keyboard("{Control>}p{/Control}");
    await waitFor(() => {
      expect(options().slice(0, 2)).toEqual([
        "Go to Activity logScreens",
        "Go to Live graphScreens",
      ]);
    });
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("a note found by its alias opens; then the commands for the open note apply", async () => {
    vault();
    const user = await start("/app/search");
    await user.click(screen.getByRole("button", { name: "Commands" }));
    const field = within(palette()).getByRole("combobox", {
      name: "Find a command",
    });
    await waitFor(() => {
      expect(options()).toContain("SQLiteKnowledge");
    });
    await user.type(field, "database");
    expect(options()).toEqual(["SQLiteKnowledge"]);
    await user.keyboard("{Enter}");
    expect(location.pathname).toBe("/app/notes/Knowledge/SQLite.md");
    await user.keyboard("{Control>}p{/Control}");
    await waitFor(() => {
      expect(options().slice(0, 2)).toEqual([
        "Show SQLite in the graphhere",
        "Activity on SQLitehere",
      ]);
    });
    await user.keyboard("{ArrowDown}{Enter}");
    expect(location.pathname + location.search).toBe(
      "/app/activity?note=Knowledge%2FSQLite.md&range=7d",
    );
  });

  test("an agent opens its page", async () => {
    vault();
    const user = await start("/app/search");
    await user.keyboard("{Control>}p{/Control}");
    await user.type(within(palette()).getByRole("combobox"), "finch");
    await user.keyboard("{Enter}");
    expect(location.pathname).toBe("/app/agents/Finch");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Finch" }),
    ).toBeDefined();
  });

  test("nothing matching says so; the box closes on a click outside and gives the focus back", async () => {
    vault();
    const user = await start("/app/search");
    const button = screen.getByRole("button", { name: "Commands" });
    expect(button.getAttribute("title")).toBe("Commands (Ctrl+P)");
    await user.click(button);
    await user.type(within(palette()).getByRole("combobox"), "zzzz");
    expect(within(palette()).getByRole("status").textContent).toBe(
      "No command matches “zzzz”.",
    );
    await user.click(
      document.querySelector(".switcher-backdrop") as HTMLElement,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  test("the quick switcher gives the focus back after a click outside too", async () => {
    vault();
    const user = await start("/app/search");
    const button = screen.getByRole("button", { name: "Open a note" });
    await user.click(button);
    expect(screen.getByRole("dialog", { name: "Open a note" })).toBeDefined();
    await user.click(
      document.querySelector(".switcher-backdrop") as HTMLElement,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  test("M4: from the Open a note button, then Ctrl+P, typing goes into the palette", async () => {
    vault();
    const user = await start("/app/search");
    const button = screen.getByRole("button", { name: "Open a note" });
    await user.click(button);
    await user.keyboard("{Control>}p{/Control}");
    const field = within(palette()).getByRole("combobox", { name: "Find a command" });
    expect(document.activeElement).toBe(field);
    await user.keyboard("xyz");
    expect((field as HTMLInputElement).value).toBe("xyz");
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(button); // back where the first box was opened from
  });

  test("Ctrl+O and Ctrl+P take turns: one box at a time", async () => {
    vault();
    const user = await start("/app/search");
    await user.keyboard("{Control>}p{/Control}");
    await user.keyboard("{Control>}o{/Control}");
    expect(
      screen.getAllByRole("dialog").map((d) => d.getAttribute("aria-label")),
    ).toEqual(["Open a note"]);
    await user.keyboard("{Control>}p{/Control}");
    expect(
      screen.getAllByRole("dialog").map((d) => d.getAttribute("aria-label")),
    ).toEqual(["Command palette"]);
  });
});

const lease = (agent: string, note: string, minutes: number): LeaseHeld => ({
  lease: `l-${agent}`,
  note,
  scope: `${note}#Gotchas`,
  section: "Gotchas",
  block: null,
  agent,
  role: "dev",
  session: "s1",
  since: new Date().toISOString(),
  expires: new Date(Date.now() + minutes * 60_000).toISOString(),
});

describe("the live leases dialog", () => {
  test("every lock held and every wait, kept current as locks change; a name opens its page", async () => {
    const engine = vault();
    engine.leases["Knowledge/SQLite.md"] = {
      leases: [lease("Finch", "Knowledge/SQLite.md", 5)],
      waiting: [],
    };
    const user = await start("/app/search");
    await user.keyboard("{Control>}p{/Control}");
    await user.type(within(palette()).getByRole("combobox"), "edit locks");
    await user.keyboard("{Enter}");
    const dialog = screen.getByRole("dialog", { name: "Edit locks" });
    const held = await within(dialog).findByRole("region", {
      name: "Held (1)",
    });
    expect(held.textContent).toContain("Knowledge/SQLite.md#Gotchas");
    expect(held.textContent).toContain("5 min left");
    expect(
      within(dialog).getByRole("region", { name: "Waiting (0)" }).textContent,
    ).toContain("Nobody is waiting.");

    engine.leases["Knowledge/SQLite.md"] = {
      leases: [lease("Finch", "Knowledge/SQLite.md", 5)],
      waiting: [
        {
          ticket: 3,
          note: "Knowledge/SQLite.md",
          scope: "Knowledge/SQLite.md",
          agent: "scout",
          session: "s2",
          since: new Date().toISOString(),
        },
      ],
    };
    await waitFor(() => {
      expect(FakeEventSource.instances.length).toBeGreaterThan(0);
    });
    act(() => {
      FakeEventSource.latest().open();
      FakeEventSource.latest().send(
        vaultEvent(9, "scout", "wait", { detail: { queue_position: 1 } }),
      );
    });
    const waiting = await within(dialog).findByRole("region", {
      name: "Waiting (1)",
    });
    expect(waiting.textContent).toContain("scout");

    await user.click(within(held).getByRole("button", { name: /Finch/u }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(location.pathname).toBe("/app/agents/Finch");
  });

  test("M4: opened from the Commands button, the focus is in the dialog: Escape closes it and gives the focus back to the button", async () => {
    vault();
    const user = await start("/app/search");
    const button = screen.getByRole("button", { name: "Commands" });
    await user.click(button); // the page's own button has the focus, as on a phone
    await user.type(within(palette()).getByRole("combobox"), "edit locks");
    await user.keyboard("{Enter}");
    const dialog = screen.getByRole("dialog", { name: "Edit locks" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  test("L1: one box at a time: Ctrl+O over it replaces it, and Tab stays inside it", async () => {
    vault();
    const user = await start("/app/search");
    await user.keyboard("{Control>}p{/Control}");
    await user.type(within(palette()).getByRole("combobox"), "edit locks");
    await user.keyboard("{Enter}");
    const dialog = screen.getByRole("dialog", { name: "Edit locks" });
    await within(dialog).findByText("No edit lock is held.");
    const close = within(dialog).getByRole("button", { name: "Close" });
    expect(document.activeElement).toBe(close);
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.keyboard("{Control>}o{/Control}");
    expect(
      screen.getAllByRole("dialog").map((d) => d.getAttribute("aria-label")),
    ).toEqual(["Open a note"]);
  });

  test("L5: time left is on the engine's clock, and a lock that runs out with no event leaves the list", async () => {
    const engine = vault();
    engine.behindMs = 10 * 60_000; // this browser's clock is ten minutes ahead of the engine's
    const at = Date.now() - engine.behindMs; // the engine's time now
    const held = (agent: string, ms: number): LeaseHeld => ({
      ...lease(agent, "Knowledge/SQLite.md", 0),
      lease: `l-${agent}`,
      expires: new Date(at + ms).toISOString(),
    });
    engine.leases["Knowledge/SQLite.md"] = {
      leases: [held("Finch", 5 * 60_000), held("Iris", 1_500)],
      waiting: [],
    };
    const user = await start("/app/search");
    await user.keyboard("{Control>}p{/Control}");
    await user.type(within(palette()).getByRole("combobox"), "edit locks");
    await user.keyboard("{Enter}");
    const dialog = screen.getByRole("dialog", { name: "Edit locks" });
    const list = await within(dialog).findByRole("region", { name: "Held (2)" });
    expect(list.textContent).toContain("5 min left"); // not "0 s": on the browser's clock it had run out
    // Iris's holder died: its lock lapses with no event, and the engine stops listing it once purged
    engine.leases["Knowledge/SQLite.md"] = { leases: [held("Finch", 5 * 60_000)], waiting: [] };
    expect(
      await within(dialog).findByRole("region", { name: "Held (1)" }, { timeout: 4_000 }),
    ).toBeDefined();
  });

  test("Escape closes it", async () => {
    vault();
    const user = await start("/app/search");
    await user.keyboard("{Control>}p{/Control}");
    await user.type(within(palette()).getByRole("combobox"), "locks");
    await user.keyboard("{Enter}");
    expect(await screen.findByText("No edit lock is held.")).toBeDefined();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

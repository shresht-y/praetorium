// The live graph screen without WebGL: the renderer and the layout's worker are replaced, so what is checked is the
// screen's own part (asking the engine, saving positions once the layout settles, fullscreen, empty and failed).
import { resetPendingPick, showInGraph } from "../graph/address.ts";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { StrictMode } from "react";
import type { VaultGraph } from "../api.ts";
import type { VaultGraphModel } from "../graph/model.ts";
import { REFETCH_DEBOUNCE_MS } from "../graph/refresh.ts";
import type { GraphHandlers, PresenceScene } from "../graph/renderer.ts";
import { EventsContext } from "../live.ts";
import { currentNote, NAVIGATE_EVENT } from "../notes/current.ts";
import { POSITIONS_KEY } from "../graph/positions.ts";
import { DEFAULT_VIEW, type GraphView, VIEW_KEY } from "../graph/view.ts";
import { fakeEngine } from "../test/fakeEngine.ts";
import { event, show, stream } from "../test/stream.tsx";
import { GraphDisplay } from "./GraphDisplay.tsx";
import { GraphScreen } from "./GraphScreen.tsx";

const renderer = vi.hoisted(() => ({
  created: 0,
  killed: 0,
  resized: 0,
  scenes: [] as PresenceScene[],
  graph: null as VaultGraphModel | null,
  handlers: null as GraphHandlers | null,
  selected: null as string | null,
  centred: [] as string[],
  frozen: [] as boolean[], // every freeze call, in order
}));
const layout = vi.hoisted(() => ({
  runs: [] as {
    budget: number;
    done: () => void;
    stopped: boolean;
    moving: string[] | null;
  }[],
}));

vi.mock("../graph/renderer.ts", () => ({
  graphTheme: () => ({}),
  createRenderer: (
    graph: VaultGraphModel,
    _container: unknown,
    _theme: unknown,
    handlers: GraphHandlers,
  ) => {
    renderer.created += 1;
    renderer.graph = graph;
    renderer.handlers = handlers;
    return {
      resize: () => {
        renderer.resized += 1;
      },
      setPresence: (scene: PresenceScene) => {
        renderer.scenes.push(scene);
      },
      setSelected: (key: string | null) => {
        renderer.selected = key;
      },
      centre: (key: string) => {
        renderer.centred.push(key);
      },
      freeze: (on: boolean) => {
        renderer.frozen.push(on);
      },
      kill: () => {
        renderer.killed += 1;
      },
    };
  },
}));

vi.mock("../graph/layout.ts", async (original) => ({
  ...(await original<typeof import("../graph/layout.ts")>()),
  runLayout: (
    _graph: unknown,
    budget: number,
    done: () => void,
    moving?: ReadonlySet<string>,
  ) => {
    const run = {
      budget,
      done,
      stopped: false,
      moving: moving === undefined ? null : [...moving].sort(),
    };
    layout.runs.push(run);
    return {
      stop: () => {
        run.stopped = true;
      },
    };
  },
}));

const VAULT: VaultGraph = {
  nodes: [
    {
      path: "Home.md",
      id: "n-home",
      title: "Home",
      type: "moc",
      status: "active",
      active: true,
      tokens: 40,
      updated: null,
      tags: [],
      aliases: [],
    },
    {
      path: "Git.md",
      id: "n-git",
      title: "Git",
      type: null,
      status: null,
      active: true,
      tokens: 90,
      updated: null,
      tags: [],
      aliases: [],
    },
    { path: null, target: "Someday" },
  ],
  edges: [
    { src: "Home.md", dest: "Git.md", target: "Git", links: 1 },
    { src: "Git.md", dest: null, target: "Someday", links: 1 },
  ],
};

beforeEach(() => {
  renderer.created = renderer.killed = renderer.resized = 0;
  renderer.scenes = [];
  renderer.graph = null;
  renderer.handlers = null;
  renderer.selected = null;
  renderer.centred = [];
  renderer.frozen = [];
  layout.runs = [];
});

afterEach(() => {
  vi.useRealTimers();
});


/** Calls the stand-in drawing's handlers, once the screen has made it: an effect makes the drawing after the summary
 *  shows, so under load a call made at once could find none and, through `?.`, quietly do nothing (#47, and on CI
 *  2026-12-15). */
async function onDrawing(call: (handlers: GraphHandlers) => void): Promise<void> {
  await vi.waitFor(() => {
    expect(renderer.handlers).not.toBeNull();
  });
  const handlers = renderer.handlers;
  if (handlers === null) throw new Error("no drawing");
  act(() => {
    call(handlers);
  });
}

describe("a note named in the address (Task 3g: an agent page's View in graph)", () => {
  test("is picked once the graph is drawn and centred, and leaves the address", async () => {
    history.replaceState(null, "", "/app/graph?note=Git.md");
    resetPendingPick();
    const engine = fakeEngine(true);
    engine.graph = VAULT;
    show(<GraphScreen />);
    const panel = await screen.findByRole("complementary", {
      name: "Agents and the picked note",
    });
    expect(
      await within(panel).findByRole("heading", { name: "Git" }),
    ).toBeDefined();
    await waitFor(() => {
      expect(renderer.centred).toContain("Git.md");
    });
    expect(location.search).toBe("");
  });

  test("named while the graph is open (its pane stays mounted), it is picked too", async () => {
    history.replaceState(null, "", "/app/graph");
    resetPendingPick();
    const engine = fakeEngine(true);
    engine.graph = VAULT;
    show(<GraphScreen />);
    await screen.findByText(/^2 notes · 2 links/u);
    act(() => {
      showInGraph("Home.md");
    });
    const panel = screen.getByRole("complementary", {
      name: "Agents and the picked note",
    });
    expect(
      await within(panel).findByRole("heading", { name: "Home" }),
    ).toBeDefined();
    expect(location.pathname + location.search).toBe("/app/graph");
  });

  test("a note the graph doesn't have is let go", async () => {
    history.replaceState(null, "", "/app/graph?note=Nowhere.md");
    resetPendingPick();
    const engine = fakeEngine(true);
    engine.graph = VAULT;
    show(<GraphScreen />);
    await screen.findByText(/^2 notes · 2 links/u);
    await waitFor(() => {
      expect(location.search).toBe("");
    });
    expect(
      screen.queryByRole("button", { name: "Back to the agents" }),
    ).toBeNull(); // nothing picked
  });
});

describe("the live graph screen", () => {
  test("draws the vault, lays it out once, and saves where the notes settled", async () => {
    const engine = fakeEngine(true);
    engine.graph = VAULT;
    const { unmount } = show(<GraphScreen />);
    expect(
      await screen.findByText(/2 notes · 2 links · laying out…/),
    ).toBeDefined();
    await waitFor(() => {
      expect(renderer.created).toBe(1); // the drawing's effect may run just after the text shows
    });
    expect(layout.runs).toHaveLength(1);
    expect(
      screen.getByRole("region", { name: "Live graph" }).dataset.layout,
    ).toBe("running");

    act(() => {
      layout.runs[0]?.done();
    });
    expect(screen.getByText("2 notes · 2 links")).toBeDefined();
    expect(
      screen.getByRole("region", { name: "Live graph" }).dataset.layout,
    ).toBe("settled");
    const saved = JSON.parse(
      localStorage.getItem(POSITIONS_KEY) ?? "{}",
    ) as Record<string, unknown>;
    expect(Object.keys(saved).sort()).toEqual(["?Someday", "n-git", "n-home"]);

    unmount();
    expect(renderer.killed).toBe(1);
  });

  test("a vault laid out before opens as it was: no layout runs", async () => {
    localStorage.setItem(
      POSITIONS_KEY,
      JSON.stringify({
        "n-home": [0, 0],
        "n-git": [10, 0],
        "?Someday": [20, 5],
      }),
    );
    fakeEngine(true).graph = VAULT;
    show(<GraphScreen />);
    expect(await screen.findByText("2 notes · 2 links")).toBeDefined();
    // the summary can show before React runs the effect that draws: wait for the drawing, not just the text
    await waitFor(() => {
      expect(renderer.created).toBe(1);
    });
    expect(layout.runs).toHaveLength(0);
  });

  test("an answer that arrives mid-layout doesn't cut the first layout short (StrictMode asks twice)", async () => {
    const engine = fakeEngine(true);
    engine.graph = VAULT;
    render(
      <StrictMode>
        <EventsContext value={stream().client}>
          <GraphScreen />
        </EventsContext>
      </StrictMode>,
    );
    await waitFor(() => {
      expect(
        engine.calls.filter((call) => call.endsWith("/graph")),
      ).toHaveLength(2);
    });
    await waitFor(() => {
      expect(
        screen.getByRole("region", { name: "Live graph" }).dataset.layout,
      ).toBe("running");
    });
    const live = layout.runs.filter((run) => !run.stopped);
    expect(live).toHaveLength(1); // the second answer restarted the layout from where the notes were, didn't end it
    act(() => {
      live[0]?.done();
    });
    expect(
      screen.getByRole("region", { name: "Live graph" }).dataset.layout,
    ).toBe("settled");
    const saved = JSON.parse(
      localStorage.getItem(POSITIONS_KEY) ?? "{}",
    ) as Record<string, unknown>;
    expect(Object.keys(saved).sort()).toEqual(["?Someday", "n-git", "n-home"]);
  });

  test("closing the screen mid-layout stops the layout and saves nothing", async () => {
    fakeEngine(true).graph = VAULT;
    const { unmount } = show(<GraphScreen />);
    await screen.findByText(/laying out/);
    unmount();
    expect(layout.runs[0]?.stopped).toBe(true);
    expect(localStorage.getItem(POSITIONS_KEY)).toBeNull();
  });

  test("an empty vault says so and draws nothing", async () => {
    fakeEngine(true);
    show(<GraphScreen />);
    expect(await screen.findByText("No notes in the vault yet.")).toBeDefined();
    expect(renderer.created).toBe(0);
  });

  test("an engine that can't be reached says so", async () => {
    fakeEngine(true).graph = "network-error";
    show(<GraphScreen />);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The graph didn't load: Can't reach the engine. Trying again…",
    );
  });

  // the vault with one note more, as the engine answers once Linux.md is written
  const withLinux = (): VaultGraph => ({
    nodes: [
      ...VAULT.nodes,
      {
        path: "Linux.md",
        id: null,
        title: "Linux",
        type: null,
        status: null,
        active: true,
        tokens: 9,
        updated: null,
        tags: [],
        aliases: [],
      },
    ],
    edges: VAULT.edges,
  });
  const stepUntil = async (done: () => boolean) => {
    for (let step = 0; step < 100 && !done(); step += 1)
      await act(() => vi.advanceTimersByTimeAsync(100));
  };

  test("audit L2: a first load that fails tries again by itself, and recovers", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const engine = fakeEngine(true);
    engine.graph = "network-error";
    show(<GraphScreen />);
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /Trying again/,
    );
    engine.graph = VAULT;
    await stepUntil(() => screen.queryByText(/^2 notes · 2 links/) !== null);
    expect(screen.getByText(/^2 notes · 2 links/)).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("audit L2: a refresh that fails is tried again: the change shows without another event", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.setItem(
      POSITIONS_KEY,
      JSON.stringify({
        "n-home": [0, 0],
        "n-git": [10, 0],
        "?Someday": [20, 5],
      }),
    );
    const engine = fakeEngine(true);
    engine.graph = VAULT;
    const fetches = () =>
      engine.calls.filter((call) => call.includes("/graph")).length;
    const { events } = show(<GraphScreen />);
    await screen.findByText("2 notes · 2 links");
    engine.graph = "network-error";
    events.push(event("scribe", "create", "Linux.md"));
    await stepUntil(() => fetches() >= 2);
    expect(fetches()).toBe(2); // asked, and failed: the graph on screen stays
    expect(screen.getByText("2 notes · 2 links")).toBeDefined();
    engine.graph = withLinux();
    await stepUntil(() => screen.queryByText(/^3 notes/) !== null);
    expect(screen.getByText(/^3 notes/)).toBeDefined();
    expect(fetches()).toBe(3); // one retry, after the stream's first wait
  });

  test("audit L2: the stream coming back after a drop asks for the graph again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.setItem(
      POSITIONS_KEY,
      JSON.stringify({
        "n-home": [0, 0],
        "n-git": [10, 0],
        "?Someday": [20, 5],
      }),
    );
    const engine = fakeEngine(true);
    engine.graph = VAULT;
    const fetches = () =>
      engine.calls.filter((call) => call.includes("/graph")).length;
    const { events } = show(<GraphScreen />);
    await screen.findByText("2 notes · 2 links");
    events.connect("reconnecting");
    engine.graph = withLinux(); // written while the stream was down: no event for it
    await act(() => vi.advanceTimersByTimeAsync(5 * REFETCH_DEBOUNCE_MS));
    expect(fetches()).toBe(1); // nothing asks while the stream is down
    events.connect("live");
    await stepUntil(() => screen.queryByText(/^3 notes/) !== null);
    expect(screen.getByText(/^3 notes/)).toBeDefined();
    expect(fetches()).toBe(2);
    await act(() => vi.advanceTimersByTimeAsync(5 * REFETCH_DEBOUNCE_MS));
    expect(fetches()).toBe(2); // once
  });

  test("audit L5: an edit made outside Praetorium rings no note and isn't listed as an agent at work", async () => {
    fakeEngine(true).graph = VAULT;
    const { events } = show(<GraphScreen />);
    await screen.findByText(/2 notes/);
    events.push(
      event("external", "external_change", "Home.md"),
      event("praetorium", "sync", "Git.md", {
        action: "commit",
        outcome: "ok",
      }),
      event("moss", "read", "Git.md"),
    );
    expect(
      renderer.scenes.at(-1)?.rings.map(({ note, agents }) => [note, agents]),
    ).toEqual([["Git.md", ["moss"]]]);
    const agents = screen.getByRole("list", { name: "Agents at work" });
    expect(
      [...agents.querySelectorAll(".graph-agent-name")].map(
        (name) => name.textContent,
      ),
    ).toEqual(["moss"]);
  });

  test("presence: rings in each agent's state, one per note, a legend counting them, and a hop", async () => {
    fakeEngine(true).graph = VAULT;
    const { events } = show(<GraphScreen />);
    await screen.findByText(/2 notes/);
    events.push(
      event("moss", "read", "Home.md"),
      event("finch", "lease", "Git.md", { scope: "Git.md" }),
      event("iris", "wait", "Git.md", { scope: "Git.md", queue_position: 1 }),
      event("moss", "read", "Git.md"), // Home → Git: an edge, walked
    );
    const scene = renderer.scenes.at(-1);
    expect(
      scene?.rings.map(({ note, state, agents }) => [note, state, agents]),
    ).toEqual([["Git.md", "editing", ["finch", "iris", "moss"]]]);
    expect(
      scene?.hops.map(({ agent, from, to, linked }) => [agent, from, to, linked]),
    ).toEqual([
      ["moss", null, "Home.md", false], // moss shows up on Home... (a lease or a wait isn't a step)
      ["moss", "Home.md", "Git.md", true], // ...and walks the link to Git
    ]);
    expect(scene?.reduced).toBe(false);
    expect(scene?.touches.has("Home.md")).toBe(true); // both notes moss read glow
    expect(scene?.touches.has("Git.md")).toBe(true);
    const legend = screen.getByRole("list", { name: "Presence" });
    const counts = [...legend.querySelectorAll("li")].map((li) => [
      li.dataset.state,
      li.dataset.count,
    ]);
    expect(counts).toEqual([
      ["reading", "0"],
      ["editing", "1"],
      ["waiting", "0"],
    ]);
    expect(screen.getByLabelText("1 note").textContent).toBe("1");

    events.push(event("finch", "search", null), event("iris", "search", null)); // they leave Git
    expect(
      renderer.scenes.at(-1)?.rings.map(({ note, state }) => [note, state]),
    ).toEqual([["Git.md", "reading"]]);
  });

  test("live updates: a write asks for the graph again once writes pause, merged into the graph on screen", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.setItem(
      POSITIONS_KEY,
      JSON.stringify({
        "n-home": [0, 0],
        "n-git": [10, 0],
        "?Someday": [20, 5],
      }),
    );
    const engine = fakeEngine(true);
    engine.graph = VAULT;
    const fetches = () =>
      engine.calls.filter((call) => call.includes("/graph")).length;
    const { events } = show(<GraphScreen />);
    await screen.findByText("2 notes · 2 links");
    expect(fetches()).toBe(1);

    engine.graph = {
      nodes: [
        ...VAULT.nodes.map((node) =>
          node.path === "Git.md" ? { ...node, title: "Git, renamed" } : node,
        ),
        {
          path: "Linux.md",
          id: "n-linux",
          title: "Linux",
          type: null,
          status: null,
          active: true,
          tokens: 5,
          updated: null,
          tags: [],
          aliases: [],
        },
      ],
      edges: [
        ...VAULT.edges,
        { src: "Git.md", dest: "Linux.md", target: "Linux", links: 1 },
      ],
    };
    events.push(
      event("moss", "read", "Git.md"),
      event("moss", "lease", "Git.md"),
    );
    await act(() => vi.advanceTimersByTimeAsync(3 * REFETCH_DEBOUNCE_MS));
    expect(fetches()).toBe(1); // reading and leasing change nothing

    events.push(event("moss", "append", "Git.md"));
    await act(() => vi.advanceTimersByTimeAsync(REFETCH_DEBOUNCE_MS / 2));
    events.push(event("moss", "create", "Linux.md")); // a burst: the wait starts again
    // past the first write's wait (1.1 waits after it), well short of the second's: the clock also moves with real
    // time here (shouldAdvanceTime), so the margin is wide, not 10 ms (a loaded machine once crossed that)
    await act(() => vi.advanceTimersByTimeAsync(REFETCH_DEBOUNCE_MS * 0.6));
    expect(fetches()).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(REFETCH_DEBOUNCE_MS * 0.5));
    expect(fetches()).toBe(2); // one fetch for the burst
    expect(
      await screen.findByText("3 notes · 3 links · laying out…"),
    ).toBeDefined();
    expect(renderer.created).toBe(1); // the same drawing, the camera where it was
    const graph = renderer.graph;
    expect(graph?.getNodeAttribute("Git.md", "label")).toBe("Git, renamed");
    expect(graph?.getNodeAttributes("Home.md")).toMatchObject({ x: 0, y: 0 }); // placed notes stay put
    expect(graph?.hasEdge("Git.md", "Linux.md")).toBe(true);
    expect(layout.runs).toHaveLength(1); // Linux settles in
    // audit M2: a quarter of the notes are new, past the first layout's 20% rule, and still only Linux moves
    expect(layout.runs[0]?.moving).toEqual(["Linux.md"]);
    expect(renderer.frozen.at(-1)).toBe(true); // audit M1: the frame is held through the top-up

    // a change while the layout runs waits for it, so new notes are placed among settled ones
    events.push(event("moss", "append", "Linux.md"));
    await act(() => vi.advanceTimersByTimeAsync(3 * REFETCH_DEBOUNCE_MS));
    expect(fetches()).toBe(2);
    act(() => {
      layout.runs[0]?.done();
    });
    expect(screen.getByText("3 notes · 3 links")).toBeDefined();
    const saved = JSON.parse(
      localStorage.getItem(POSITIONS_KEY) ?? "{}",
    ) as Record<string, unknown>;
    expect(Object.keys(saved)).toContain("n-linux");
    await act(() => vi.advanceTimersByTimeAsync(REFETCH_DEBOUNCE_MS));
    expect(fetches()).toBe(3);
    expect(layout.runs).toHaveLength(1); // nothing new to place

    // a refresh that fails keeps the graph on screen, and no error
    engine.graph = "network-error";
    events.push(event("external", "external_change", "Git.md"));
    await act(() => vi.advanceTimersByTimeAsync(2 * REFETCH_DEBOUNCE_MS));
    expect(fetches()).toBe(4);
    expect(screen.getByText("3 notes · 3 links")).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("audit M1: the frame follows the notes only while the first full layout runs, then is held", async () => {
    const engine = fakeEngine(true);
    engine.graph = VAULT;
    show(<GraphScreen />);
    await screen.findByText(/laying out/);
    expect(renderer.frozen.at(-1)).toBe(false); // nothing placed yet: the full layout may rescale
    expect(layout.runs[0]?.moving).toBeNull();
    act(() => {
      layout.runs[0]?.done();
    });
    expect(renderer.frozen.at(-1)).toBe(true);
  });

  test("zero gravity: no drag while a layout places notes; a drag's end saves positions, and a refresh waits for it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const engine = fakeEngine(true);
    engine.graph = VAULT;
    const fetches = () =>
      engine.calls.filter((call) => call.includes("/graph")).length;
    const { events } = show(<GraphScreen />);
    await screen.findByText(/laying out/);
    await onDrawing((handlers) => {
      expect(handlers.canDrag()).toBe(false); // the first layout is placing notes
    });
    act(() => {
      layout.runs[0]?.done();
    });
    await onDrawing((handlers) => {
      expect(handlers.canDrag()).toBe(true);
      handlers.onDragging(true); // a drag: nothing is fetched until it comes to rest
    });
    events.push(event("moss", "append", "Git.md"));
    await act(() => vi.advanceTimersByTimeAsync(10 * REFETCH_DEBOUNCE_MS));
    expect(fetches()).toBe(1);
    // it comes to rest where the reader left it: saved
    await onDrawing((handlers) => {
      renderer.graph?.mergeNodeAttributes("Git.md", { x: 123, y: 45 });
      handlers.onMoved();
      handlers.onDragging(false);
    });
    const saved = JSON.parse(localStorage.getItem(POSITIONS_KEY) ?? "{}") as Record<string, number[]>;
    expect(saved["n-git"]).toEqual([123, 45]);
    await act(() => vi.advanceTimersByTimeAsync(10 * REFETCH_DEBOUNCE_MS));
    expect(fetches()).toBe(2); // and now the change is fetched
  });

  test("audit L3: one /graph request at a time; a change while one is out is fetched after it answers", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.setItem(
      POSITIONS_KEY,
      JSON.stringify({
        "n-home": [0, 0],
        "n-git": [10, 0],
        "?Someday": [20, 5],
      }),
    );
    const engine = fakeEngine(true);
    engine.graph = VAULT;
    const fetches = () =>
      engine.calls.filter((call) => call.includes("/graph")).length;
    const { events } = show(<GraphScreen />);
    await screen.findByText("2 notes · 2 links");
    let release: () => void = () => undefined;
    engine.graphGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    events.push(event("moss", "append", "Git.md"));
    await act(() => vi.advanceTimersByTimeAsync(2 * REFETCH_DEBOUNCE_MS));
    expect(fetches()).toBe(2); // out, not answered
    events.push(event("moss", "append", "Home.md"));
    await act(() => vi.advanceTimersByTimeAsync(10 * REFETCH_DEBOUNCE_MS));
    expect(fetches()).toBe(2); // waits for the answer
    engine.graphGate = null;
    act(() => {
      release();
    });
    // the answer comes through the response body's own async read: step until it has, within a bound
    for (let step = 0; step < 50 && fetches() < 3; step += 1)
      await act(() => vi.advanceTimersByTimeAsync(100));
    expect(fetches()).toBe(3); // then the later change is fetched
  });

  test("audit L4: the pick follows its note across a rename, by id or by the rename event", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.setItem(
      POSITIONS_KEY,
      JSON.stringify({
        "n-home": [0, 0],
        "n-git": [10, 0],
        "?Someday": [20, 5],
      }),
    );
    const engine = fakeEngine(true);
    engine.graph = VAULT;
    const { events } = show(<GraphScreen />);
    await screen.findByText("2 notes · 2 links");
    await onDrawing((handlers) => {
      handlers.onSelect("Git.md");
    });
    const panel = screen.getByRole("complementary", {
      name: "Agents and the picked note",
    });
    expect(within(panel).getByRole("heading", { name: "Git" })).toBeDefined();
    const renamed = (
      from: string,
      to: string,
      graph: VaultGraph,
    ): VaultGraph => ({
      nodes: graph.nodes.map((node) =>
        node.path === from ? { ...node, path: to } : node,
      ),
      edges: graph.edges.map((edge) => ({
        ...edge,
        src: edge.src === from ? to : edge.src,
        dest: edge.dest === from ? to : edge.dest,
      })),
    });
    // Git keeps its id: found by it
    engine.graph = renamed("Git.md", "Tools/Git.md", VAULT);
    events.push(
      event("moss", "rename", "Tools/Git.md", { renamed_from: "Git.md" }),
    );
    await act(() => vi.advanceTimersByTimeAsync(2 * REFETCH_DEBOUNCE_MS));
    expect(
      await within(panel).findByRole("heading", { name: "Git" }),
    ).toBeDefined();
    expect(renderer.selected).toBe("Tools/Git.md");
    // Home has no id here: followed through the rename event
    const idless: VaultGraph = {
      ...engine.graph,
      nodes: engine.graph.nodes.map((node) =>
        node.path === "Home.md" ? { ...node, id: null } : node,
      ),
    };
    engine.graph = idless;
    events.push(event("moss", "append", "Home.md"));
    await act(() => vi.advanceTimersByTimeAsync(2 * REFETCH_DEBOUNCE_MS));
    // without its id, Home has no saved place: it settles in a top-up before the next fetch
    await waitFor(() => {
      expect(layout.runs.length).toBeGreaterThan(0);
    });
    act(() => {
      layout.runs.at(-1)?.done();
    });
    await onDrawing((handlers) => {
      handlers.onSelect("Home.md");
    });
    engine.graph = renamed("Home.md", "Start.md", idless);
    events.push(
      event("moss", "rename", "Start.md", { renamed_from: "Home.md" }),
    );
    await act(() => vi.advanceTimersByTimeAsync(2 * REFETCH_DEBOUNCE_MS));
    await waitFor(() => {
      expect(renderer.selected).toBe("Start.md");
    });
    expect(within(panel).getByRole("heading", { name: "Home" })).toBeDefined();
  });

  test("a note created in an empty vault draws the graph", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const engine = fakeEngine(true);
    const { events } = show(<GraphScreen />);
    await screen.findByText("No notes in the vault yet.");
    engine.graph = {
      nodes: [VAULT.nodes[0] ?? { path: null, target: "x" }],
      edges: [],
    };
    events.push(event("moss", "create", "Home.md"));
    await act(() => vi.advanceTimersByTimeAsync(REFETCH_DEBOUNCE_MS));
    expect(await screen.findByText(/1 note · 0 links/)).toBeDefined();
    await waitFor(() => {
      expect(renderer.created).toBe(1);
    });
  });

  test("the side panel: the agents at work, the picked note's lease and queue, and Open note", async () => {
    const engine = fakeEngine(true);
    engine.graph = VAULT;
    const lease = {
      note: "Git.md",
      scope: "Git.md",
      section: null,
      block: null,
      role: "dev",
      since: "",
      expires: "",
    };
    const waiter = {
      note: "Git.md",
      scope: "Git.md",
      session: "iris-1",
      since: "",
    };
    engine.leases["Git.md"] = {
      leases: [{ ...lease, lease: "l-1", agent: "finch", session: "finch-1" }],
      // iris's ticket waits for two scopes (one row each); wren's is another: two writers waiting
      waiting: [
        { ...waiter, ticket: 3, agent: "iris" },
        { ...waiter, ticket: 3, agent: "iris", scope: "Git.md#Gotchas" },
        { ...waiter, ticket: 4, agent: "wren", session: "wren-1" },
      ],
    };
    engine.summaries["Git.md"] = {
      note: "Git.md",
      hash: "h",
      tokens: 90,
      type: "knowledge",
      status: "active",
      updated: "2026-12-01",
      summary: "How we use git, and what bit us.",
      aliases: ["git"],
      links: ["Someday"],
      outline: [{ heading: "Gotchas", level: 2, line: 5, tokens: 40 }],
    };
    const { events } = show(<GraphScreen />);
    await screen.findByText(/2 notes/);
    expect(screen.getByText(/Pick a note in the graph/)).toBeDefined();
    events.push(
      event("moss", "read", "Home.md"),
      event("finch", "lease", "Git.md", { scope: "Git.md" }),
      event("iris", "wait", "Git.md", { scope: "Git.md", queue_position: 1 }),
    );

    const agents = screen.getByRole("list", { name: "Agents at work" });
    const rows = [...agents.querySelectorAll("li")].map((li) =>
      [".graph-agent-name", ".graph-agent-state", ".graph-agent-note"].map(
        (part) => li.querySelector(part)?.textContent,
      ),
    );
    expect(rows).toEqual([
      ["iris", "Waiting for access", "Git"],
      ["finch", "Editing", "Git"],
      ["moss", "Reading", "Home"],
    ]); // newest first

    // an agent's note picks it: the panel shows who holds it and who waits
    await userEvent.click(
      within(agents).getAllByRole("button", { name: "Git" })[0] as HTMLElement,
    );
    expect(renderer.selected).toBe("Git.md");
    expect(screen.getByRole("heading", { name: "Git" })).toBeDefined();
    const lines = await screen.findByRole("list", { name: "Lease and queue" });
    expect(await within(lines).findByText("Exclusive edit")).toBeDefined();
    expect(within(lines).getByText("finch")).toBeDefined();
    expect(within(lines).getByText("2 waiting")).toBeDefined();

    // Open note: the note in the Notes screen's reading view (Task 3e): the URL names it, and the shell is told
    const navigated = vi.fn();
    window.addEventListener(NAVIGATE_EVENT, navigated);
    await userEvent.click(screen.getByRole("button", { name: "Open note" }));
    expect(location.pathname).toBe("/app/notes/Git.md");
    expect(currentNote()).toBe("Git.md");
    expect(navigated).toHaveBeenCalledTimes(1);

    // the lease ends: the panel asks again when something happens on the note
    engine.leases["Git.md"] = { leases: [], waiting: [] };
    events.push(event("finch", "release", "Git.md", { scope: "Git.md" }));
    expect(await within(lines).findByText("Free to edit")).toBeDefined();
    expect(within(lines).queryByText(/waiting/)).toBeNull();

    // on the graph: a double click opens a note; a click on the background unpicks
    await onDrawing((handlers) => {
      handlers.onOpen("Home.md");
    });
    expect(renderer.selected).toBe("Home.md");
    expect(currentNote()).toBe("Home.md");
    expect(navigated).toHaveBeenCalledTimes(2);
    window.removeEventListener(NAVIGATE_EVENT, navigated);
    await onDrawing((handlers) => {
      handlers.onSelect(null);
    });
    expect(renderer.selected).toBeNull();
    expect(screen.getByText(/Pick a note in the graph/)).toBeDefined();

    // a link to a note not written yet: nothing to open
    await onDrawing((handlers) => {
      handlers.onOpen("?Someday");
    });
    expect(screen.getByText(/Not written yet/)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Open note" })).toBeNull();
    expect(currentNote()).toBe("Home.md"); // still the last note opened
  });

  test("audit L7: focus follows the panel: to the picked note's heading, and back to the agent that picked it", async () => {
    fakeEngine(true).graph = VAULT;
    const { events } = show(<GraphScreen />);
    await screen.findByText(/2 notes/);
    events.push(event("moss", "read", "Git.md"));
    const panel = screen.getByRole("complementary", {
      name: "Agents and the picked note",
    });
    const picker = within(panel).getByRole("button", { name: "Git" });
    picker.focus();
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(
      within(panel).getByRole("heading", { name: "Git" }),
    );
    await userEvent.keyboard("{Escape}");
    expect(document.activeElement).toBe(
      within(panel).getByRole("button", { name: "Git" }),
    ); // where the reader was
    await userEvent.keyboard("{Enter}");
    await userEvent.click(
      within(panel).getByRole("button", { name: "Back to the agents" }),
    );
    expect(document.activeElement).toBe(
      within(panel).getByRole("button", { name: "Git" }),
    );
    // a pick made on the graph while focus is elsewhere leaves focus there
    const display = screen.getByRole("button", { name: /Display/ });
    display.focus();
    await onDrawing((handlers) => {
      handlers.onSelect("Home.md");
    });
    expect(document.activeElement).toBe(display);
  });

  test("F1 (3c live check): picking a note focuses the panel on it, with its agents, summary and links, until cleared", async () => {
    const engine = fakeEngine(true);
    engine.graph = VAULT;
    engine.leases["Git.md"] = { leases: [], waiting: [] };
    engine.summaries["Git.md"] = {
      note: "Git.md",
      hash: "h",
      tokens: 90,
      type: null,
      status: null,
      updated: null,
      summary: "How we use git, and what bit us.",
      aliases: [],
      links: ["Someday"],
      outline: [],
    };
    const { events } = show(<GraphScreen />);
    await screen.findByText(/2 notes/);
    events.push(
      event("moss", "read", "Git.md"),
      event("iris", "read", "Home.md"),
    );
    expect(
      screen
        .getByRole("list", { name: "Agents at work" })
        .querySelectorAll("li"),
    ).toHaveLength(2);

    // picked: the agents list gives way to the note alone
    await onDrawing((handlers) => {
      handlers.onSelect("Git.md");
    });
    const panel = screen.getByRole("complementary", {
      name: "Agents and the picked note",
    });
    expect(panel.dataset.focus).toBe("note");
    expect(
      within(panel).queryByRole("list", { name: "Agents at work" }),
    ).toBeNull();
    expect(within(panel).getByRole("heading", { name: "Git" })).toBeDefined();
    const onIt = within(panel).getByRole("list", { name: "Agents on it" }); // moss, not iris (she is on Home)
    expect(
      [...onIt.querySelectorAll(".graph-agent-name")].map((n) => n.textContent),
    ).toEqual(["moss"]);
    expect(onIt.textContent).toContain("Reading");
    expect(
      await within(panel).findByText("How we use git, and what bit us."),
    ).toBeDefined();
    expect(
      within(panel).getByRole("list", { name: "Links out" }).textContent,
    ).toBe("Someday");
    expect(
      within(panel).getByRole("list", { name: "Links in" }).textContent,
    ).toBe("Home");

    // a link picks the note at its other end, and the camera goes there
    await userEvent.click(within(panel).getByRole("button", { name: "Home" }));
    expect(renderer.selected).toBe("Home.md");
    expect(renderer.centred).toEqual(["Home.md"]);
    expect(within(panel).getByRole("heading", { name: "Home" })).toBeDefined();
    expect(
      within(panel).getByRole("list", { name: "Links out" }).textContent,
    ).toBe("Git");
    expect(within(panel).queryByRole("list", { name: "Links in" })).toBeNull(); // nothing links to Home

    // Escape in the panel clears the pick, and so does the back button
    within(panel).getByRole("button", { name: "Back to the agents" }).focus();
    await userEvent.keyboard("{Escape}");
    expect(renderer.selected).toBeNull();
    expect(panel.dataset.focus).toBe("agents");
    expect(
      within(panel).getByRole("list", { name: "Agents at work" }),
    ).toBeDefined();
    await onDrawing((handlers) => {
      handlers.onSelect("Git.md");
    });
    await userEvent.click(
      within(panel).getByRole("button", { name: "Back to the agents" }),
    );
    expect(renderer.selected).toBeNull();
    expect(
      within(panel).getByText(/Pick a note in the graph to focus on it/),
    ).toBeDefined();
  });

  test("the list view: the active notes, strongest state first; picking one shows it in the panel", async () => {
    fakeEngine(true).graph = VAULT;
    const { events } = show(<GraphScreen />);
    await screen.findByText(/2 notes/);
    await userEvent.click(screen.getByRole("button", { name: "Active notes" }));
    expect(screen.getByText("No agent is on a note right now.")).toBeDefined();
    events.push(
      event("moss", "read", "Home.md"),
      event("finch", "lease", "Git.md", { scope: "Git.md" }),
    );
    const list = screen.getByRole("list", { name: "Active notes" });
    expect(
      [...list.querySelectorAll("li")].map((li) => [
        li.dataset.state,
        li.textContent,
      ]),
    ).toEqual([
      ["editing", "GitEditingfinch"],
      ["reading", "HomeReadingmoss"],
    ]);
    expect(document.querySelector(".graph-stage")?.hasAttribute("hidden")).toBe(
      true,
    ); // kept, not torn down
    await userEvent.click(within(list).getByRole("button", { name: /Home/ }));
    expect(renderer.selected).toBe("Home.md");
    expect(renderer.centred).toEqual([]); // the graph is hidden: it centres once it shows
    expect(screen.getByRole("heading", { name: "Home" })).toBeDefined();
    expect(
      within(list)
        .getByRole("button", { name: /Home/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "Graph" }));
    expect(screen.queryByRole("list", { name: "Active notes" })).toBeNull();
    expect(renderer.centred).toEqual(["Home.md"]);
    // a note picked in the side panel's agents list centres at once
    await userEvent.click(screen.getByRole("button", { name: "Git" }));
    expect(renderer.centred).toEqual(["Home.md", "Git.md"]);
  });

  test("display: filters, color groups and local mode change what shows; old notes are tinted; all of it kept", async () => {
    const engine = fakeEngine(true);
    engine.graph = {
      ...VAULT,
      nodes: VAULT.nodes.map((node) =>
        node.path === "Git.md"
          ? { ...node, type: "knowledge", tags: ["git"], updated: "2020-01-01" }
          : node,
      ),
    };
    const { events } = show(<GraphScreen />);
    await screen.findByText(/2 notes/);
    // the drawing is made in an effect after the summary shows: wait for it (#47, flaky under load)
    await vi.waitFor(() => {
      expect(renderer.graph).not.toBeNull();
    });
    const attrs = (key: string) => {
      const graph = renderer.graph;
      if (graph === null) throw new Error("no graph");
      return graph.getNodeAttributes(key);
    };
    const legend = screen.getByRole("list", { name: "Presence" });
    expect(attrs("Git.md").stale).toBe(true);
    expect(attrs("Home.md").stale).toBe(false); // no date: not judged
    expect(
      legend.querySelector<HTMLElement>("[data-state=stale]")?.dataset.count,
    ).toBe("1");

    // filters: knowledge only; Git's unresolved link stays with it, Home and its link go
    await userEvent.click(screen.getByRole("button", { name: "Display" }));
    const panel = screen.getByRole("region", { name: "Display" });
    await userEvent.click(
      within(panel).getByRole("button", { name: "knowledge" }),
    );
    expect(screen.getByText(/1 of 2 notes shown/)).toBeDefined();
    expect([
      attrs("Home.md").hidden,
      attrs("Git.md").hidden,
      attrs("?Someday").hidden,
    ]).toEqual([true, false, false]);
    await userEvent.click(
      within(panel).getByRole("button", { name: "knowledge" }),
    );
    expect(attrs("Home.md").hidden).toBe(false);

    // a color group, named in the legend
    await userEvent.click(
      within(panel).getByRole("button", { name: "Add group" }),
    );
    await userEvent.type(
      within(panel).getByRole("textbox", { name: "Group 1 query" }),
      "tag:git",
    );
    expect([attrs("Git.md").group, attrs("Home.md").group]).toEqual([0, null]);
    expect(legend.querySelector("[data-group]")?.textContent).toBe("tag:git");

    // local mode: around the picked note, links out only
    await userEvent.click(
      within(panel).getByRole("checkbox", {
        name: "Only around the picked note",
      }),
    );
    expect(within(panel).getByText("Pick a note to centre it.")).toBeDefined();
    await onDrawing((handlers) => {
      handlers.onSelect("Git.md");
    });
    expect(screen.getByText(/around Git/)).toBeDefined();
    expect(renderer.centred).toEqual(["Git.md"]); // the camera goes to the local graph's centre
    expect(attrs("Home.md").hidden).toBe(false); // Home links to Git: one hop in
    await userEvent.click(
      within(panel).getByRole("checkbox", { name: "Links in" }),
    );
    expect(attrs("Home.md").hidden).toBe(true);
    expect(attrs("?Someday").hidden).toBe(false);
    // an agent on a hidden note: no ring drawn, so the legend doesn't count it; the agents list still names it
    act(() => {
      events.push(event("moss", "read", "Home.md"));
    });
    expect(
      legend.querySelector<HTMLElement>("[data-state=reading]")?.dataset.count,
    ).toBe("0");
    expect(
      screen.getByText(/1 of 2 notes shown · 1 of 2 links · around Git/),
    ).toBeDefined();
    await userEvent.click(
      screen.getByRole("button", { name: "Back to the agents" }),
    ); // unpick: local mode waits
    expect(
      screen.getByRole("list", { name: "Agents at work" }).textContent,
    ).toContain("moss");
    expect(screen.getByText(/2 notes · 2 links/)).toBeDefined();

    // kept for the next visit; Reset gives the plain graph back
    const kept = JSON.parse(localStorage.getItem(VIEW_KEY) ?? "{}") as {
      groups: unknown;
      local: { on: boolean };
    };
    expect(kept.groups).toEqual([{ query: "tag:git", color: 0 }]);
    expect(kept.local.on).toBe(true);
    await userEvent.click(within(panel).getByRole("button", { name: "Reset" }));
    expect([attrs("Home.md").hidden, attrs("Git.md").group]).toEqual([
      false,
      null,
    ]);
    expect(
      within(panel)
        .getByRole("button", { name: "Reset" })
        .hasAttribute("disabled"),
    ).toBe(true);
  });

  test("fullscreen fills the window where the browser has no fullscreen, until Escape", async () => {
    fakeEngine(true).graph = VAULT;
    show(<GraphScreen />);
    const button = await screen.findByRole("button", { name: "Fullscreen" });
    await userEvent.click(button);
    const region = screen.getByRole("region", { name: "Live graph" });
    expect(region.classList.contains("graph-full")).toBe(true);
    expect(
      screen
        .getByRole("button", { name: "Leave fullscreen" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    await userEvent.keyboard("{Escape}");
    expect(region.classList.contains("graph-full")).toBe(false);
  });
});

describe("audit L8: the Display panel's local mode", () => {
  test("the one way still followed can't be turned off", () => {
    const facets = { types: [], statuses: [], folders: [], tags: [] };
    const outOnly: GraphView = {
      ...DEFAULT_VIEW,
      local: { ...DEFAULT_VIEW.local, on: true, incoming: false },
    };
    const { rerender } = render(
      <GraphDisplay
        id="d"
        view={outOnly}
        facets={facets}
        picked="Git"
        onChange={vi.fn()}
      />,
    );
    const out = () =>
      screen.getByRole<HTMLInputElement>("checkbox", { name: "Links out" });
    const into = () =>
      screen.getByRole<HTMLInputElement>("checkbox", { name: "Links in" });
    expect([out().disabled, into().disabled]).toEqual([true, false]);
    rerender(
      <GraphDisplay
        id="d"
        view={{ ...outOnly, local: { ...outOnly.local, incoming: true } }}
        facets={facets}
        picked="Git"
        onChange={vi.fn()}
      />,
    );
    expect([out().disabled, into().disabled]).toEqual([false, false]);
  });
});

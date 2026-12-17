import { pickedFromAddress, usePendingPick } from "../graph/address.ts";
import {
  Hourglass,
  List,
  Maximize2,
  Minimize2,
  Share2,
  SlidersHorizontal,
} from "lucide-react";
import {
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, engineSkewMs, SignedOut, type VaultGraph } from "../api.ts";
import {
  layoutBudgetMs,
  runLayout,
  TOP_UP_MS,
  topUpBudgetMs,
} from "../graph/layout.ts";
import {
  buildGraph,
  positionsOf,
  type VaultGraphModel,
} from "../graph/model.ts";
import { loadPositions, savePositions } from "../graph/positions.ts";
import { timed } from "../graph/timing.ts";
import {
  followPick,
  latestChange,
  mergeGraph,
  type Pick,
  pickOf,
  refetchDelay,
  retryDelay,
} from "../graph/refresh.ts";
import {
  arrived,
  atWork,
  recordTouches,
  revisions as revisionsIn,
  rings as ringsAt,
  schedule,
  steps as stepsIn,
  type Touch,
} from "../graph/presence.ts";
import { resolveColor } from "../graph/overlay.ts";
import {
  type AgentLook,
  createRenderer,
  type GraphRenderer,
  graphTheme,
} from "../graph/renderer.ts";
import { useReducedMotion } from "../hooks.ts";
import {
  applyView,
  facetsOf,
  type GraphView,
  isStale,
  loadView,
  parseQuery,
  saveView,
  STALE_DAYS,
  visibility,
} from "../graph/view.ts";
import { useEvents, useNow, useProfiles } from "../live.ts";
import { openNote } from "../notes/current.ts";
import { type ActiveState, PRESENCE_S, presenceOf } from "../presence.ts";
import {
  badgeColor,
  fileUrl,
  initials,
  isLight,
  safeColor,
} from "../profiles.ts";
import { screen } from "../screens.ts";
import { ActiveNotes } from "./ActiveNotes.tsx";
import { GraphDisplay, groupColor } from "./GraphDisplay.tsx";
import { GraphPanel, type PanelLink, type PanelNote } from "./GraphPanel.tsx";

type Loaded =
  | { state: "loading" }
  | { state: "failed"; message: string }
  | { state: "ready"; graph: VaultGraph };
type Layout = "loading" | "running" | "settled"; // "loading" until the engine answers

const LEGEND: { state: ActiveState; label: string }[] = [
  { state: "reading", label: "Reading" },
  { state: "editing", label: "Editing" },
  { state: "waiting", label: "Waiting" },
];

const DAY_MS = 86_400_000;
const NO_FACETS = { types: [], statuses: [], folders: [], tags: [] };
const NO_LINKS: { out: PanelLink[]; in: PanelLink[] } = { out: [], in: [] };

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/** Open note (a double click, or the panel's button): the note in the Notes screen's reading view (Task 3e), out of
 * fullscreen first so the Notes screen can show. */
function openInNotes(path: string): void {
  if (document.fullscreenElement)
    void document.exitFullscreen().catch(() => undefined);
  openNote(path);
}

/** Fullscreen through the browser where it can (desktop browsers, Android); else (an iPhone) the screen fills the
 * window instead, until Escape or the button. */
function useFullscreen(
  target: RefObject<HTMLElement | null>,
): [boolean, () => void] {
  const [native, setNative] = useState(false);
  const [filled, setFilled] = useState(false);
  useEffect(() => {
    const change = () => {
      setNative(
        document.fullscreenElement !== null &&
          document.fullscreenElement === target.current,
      );
    };
    document.addEventListener("fullscreenchange", change);
    return () => {
      document.removeEventListener("fullscreenchange", change);
    };
  }, [target]);
  useEffect(() => {
    if (!filled) return;
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFilled(false);
    };
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
    };
  }, [filled]);
  const toggle = useCallback(() => {
    if (native) {
      void document.exitFullscreen();
    } else if (filled) {
      setFilled(false);
    } else if (document.fullscreenEnabled && target.current !== null) {
      target.current.requestFullscreen().catch(() => {
        setFilled(true); // refused (a policy, an iframe): fill the window instead
      });
    } else {
      setFilled(true);
    }
  }, [native, filled, target]);
  return [native || filled, toggle];
}

/** The live graph, as far as increment 5 of Task 3c goes: the vault's notes and links, laid out in a worker and
 * kept where they settled, and kept up to date as agents write (a debounced `/graph` merged in place); presence from
 * the event stream (a ring on each note an agent is on, in its state; since Task 3h, each agent's badge riding the
 * links it walks with a fading trail, the afterglow of notes touched lately and the flash of a save),
 * with a legend counting the notes in each state; hubs and active notes labelled, the rest on hover or zoom; a side
 * panel with the agents at work and the picked note (a click picks, a double click opens it), a list of the active
 * notes, fullscreen. Filters follow. */
export function GraphScreen() {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [first, setFirst] = useState<VaultGraph | null>(null); // the first answer with notes: the model's start
  const [selected, setSelected] = useState<Pick | null>(null); // the note picked: the side panel shows it
  const [view, setView] = useState<"graph" | "list">("graph"); // the graph, or the list of active notes
  const [display, setDisplay] = useState<GraphView>(loadView); // filters, color groups, local mode (view.ts)
  const [showDisplay, setShowDisplay] = useState(false); // the display panel is open
  const displayId = useId();
  const changeDisplay = useCallback((next: GraphView) => {
    setDisplay(next);
    saveView(next);
  }, []);
  const centreOn = useRef<string | null>(null); // a note picked from a list, to centre once the graph shows
  const section = useRef<HTMLElement | null>(null);
  const canvas = useRef<HTMLDivElement | null>(null);
  const renderer = useRef<GraphRenderer | null>(null);
  const [full, toggleFull] = useFullscreen(section);
  const { title } = screen("graph");
  const { events, sightings, connection, backlog } = useEvents();
  // the stream coming back after a drop: what changed meanwhile may not be in the events it replays (an engine
  // restart, an edit made while it was down), so the graph is asked for again (audit L2). Counted during render.
  const [lastConnection, setLastConnection] = useState(connection);
  const [reconnects, setReconnects] = useState(0);
  if (connection !== lastConnection) {
    setLastConnection(connection);
    if (connection === "live" && lastConnection === "reconnecting")
      setReconnects((n) => n + 1);
  }

  // fetching: each answer is applied only if no later request has been answered first
  const mounted = useRef(true);
  const requested = useRef(0);
  const applied = useRef(0);
  const fetchedThrough = useRef(0); // the newest graph-changing event an answer has covered (seq)
  const fetchedReconnects = useRef(0); // ...and the stream's reconnects an answer has covered
  const failures = useRef(0); // requests that failed since the last answer: a retry waits longer each time
  const failedAt = useRef<number | null>(null);
  // one request at a time (audit L3): a change while one is out waits for its answer, so a second answer can't land
  // in the middle of the layout the first one started. `answers` counts answers, to look again when one comes
  const inFlight = useRef(false);
  const [answers, setAnswers] = useState(0);
  const latestEvents = useRef(events);
  const latestReconnects = useRef(reconnects);
  useEffect(() => {
    latestEvents.current = events;
    latestReconnects.current = reconnects;
  }, [events, reconnects]);
  const load = useCallback(() => {
    const request = (requested.current += 1);
    // what this answer will cover: counted as fetched only once it comes (audit L2), so a failed one is tried again
    const covers = latestChange(latestEvents.current);
    const coversReconnects = latestReconnects.current;
    inFlight.current = true;
    const answered = () => {
      inFlight.current = false;
      if (mounted.current) setAnswers((n) => n + 1);
    };
    api.graph().then(
      (graph) => {
        fetchedThrough.current = Math.max(fetchedThrough.current, covers);
        fetchedReconnects.current = Math.max(
          fetchedReconnects.current,
          coversReconnects,
        );
        failures.current = 0;
        failedAt.current = null;
        answered();
        if (!mounted.current || request < applied.current) return;
        applied.current = request;
        setLoaded({ state: "ready", graph });
        setFirst((was) => was ?? (graph.nodes.length > 0 ? graph : null));
      },
      (error: unknown) => {
        failures.current += 1;
        failedAt.current = Date.now();
        answered();
        if (!mounted.current || error instanceof SignedOut) return; // the shell signs out (its stream hears the 401)
        // a refresh that fails keeps the graph on screen and is tried again (below); so is a first load
        setLoaded((was) =>
          was.state === "ready"
            ? was
            : {
                state: "failed",
                message: error instanceof Error ? error.message : String(error),
              },
        );
      },
    );
  }, []);
  useEffect(() => {
    mounted.current = true;
    load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  // a first load that failed tries again, waiting longer each time, as the event stream does (audit L2)
  useEffect(() => {
    if (loaded.state !== "failed") return;
    const timer = window.setTimeout(load, retryDelay(failures.current));
    return () => {
      window.clearTimeout(timer);
    };
  }, [loaded, load]);

  const latest = loaded.state === "ready" ? loaded.graph : null;
  // the saved places, read from storage once (audit M3): later answers take the places notes have on screen
  const [saved] = useState(loadPositions);
  // the model on screen, built once from the first answer, each note where it was saved (or a first guess)
  const base = useMemo(
    () => (first === null ? null : buildGraph(first, saved)),
    [first, saved],
  );
  const [settled, setSettled] = useState<VaultGraphModel | null>(null); // the answer whose layout has finished
  // the first picture is laid out: its notes sit where the reader saw them, not at first guesses
  const placedOnScreen =
    base !== null && (base.unplaced === 0 || settled !== null);
  // a later answer, built with each note where it is now on screen: merged into the model below (refresh.ts). One
  // that comes before the first layout has finished counts its notes as unplaced, so that layout carries on (from
  // where the notes are) instead of ending unsaved
  const incoming = useMemo(() => {
    if (base === null || latest === null) return null;
    if (latest === first) return base;
    // timed for the performance test: the main thread's share of a changed answer
    return timed("praetorium:graph-build", () => {
      const placed = new Map(saved);
      if (placedOnScreen)
        for (const [key, point] of positionsOf(base.graph))
          placed.set(key, point);
      return buildGraph(latest, placed);
    });
  }, [base, latest, first, placedOnScreen, saved]);
  // a merge into the laid-out picture always holds the placed notes still and moves only the new ones (audit M2);
  // the first layout runs whole when most notes have no place yet
  const merging = incoming !== null && incoming !== base && placedOnScreen;
  const budget =
    incoming === null
      ? 0
      : merging
        ? topUpBudgetMs(incoming.unplaced)
        : layoutBudgetMs(incoming.graph.order, incoming.unplaced);
  const topUp = budget > 0 && (merging || budget === TOP_UP_MS);
  const layout: Layout =
    loaded.state === "loading"
      ? "loading"
      : incoming !== null && budget > 0 && settled !== incoming.graph
        ? "running"
        : "settled";
  // a drag (drag.ts) waits for a layout, and a refresh waits for a drag to come to rest
  const layoutNow = useRef(layout);
  useEffect(() => {
    layoutNow.current = layout;
  }, [layout]);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const container = canvas.current;
    if (base === null || container === null) return;
    const { graph } = base;
    const drawing = createRenderer(graph, container, graphTheme(container), {
      onSelect: (key) => {
        setSelected(key === null ? null : pickOf(graph, key));
      },
      onOpen: (key) => {
        setSelected(pickOf(graph, key));
        if (graph.hasNode(key) && !graph.getNodeAttribute(key, "unresolved"))
          openInNotes(key); // nothing to open
      },
      canDrag: () => layoutNow.current !== "running", // a layout places notes itself
      onDragging: setDragging,
      onMoved: () => {
        savePositions(positionsOf(graph)); // kept as the reader left them (zero gravity, drag.ts)
      },
    });
    renderer.current = drawing;
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            drawing.resize();
          });
    observer?.observe(container);
    return () => {
      observer?.disconnect();
      drawing.kill();
      renderer.current = null;
    };
  }, [base]);

  useEffect(() => {
    if (base === null || incoming === null) return;
    const { graph } = base;
    // sigma redraws what changed; the camera stays
    if (incoming !== base)
      timed("praetorium:graph-merge", () => mergeGraph(graph, incoming.graph));
    // a top-up moves only the new notes: the rest of the picture stays still, and sigma redraws only them
    const moving = topUp ? new Set(incoming.unplacedKeys) : undefined;
    const run =
      budget > 0
        ? runLayout(
            graph,
            budget,
            () => {
              savePositions(positionsOf(graph));
              setSettled(incoming.graph);
            },
            moving,
          )
        : null;
    return () => {
      run?.stop();
    };
  }, [base, incoming, budget, topUp]);

  // the frame follows the notes only while a full layout runs; otherwise it is held, so a note added, moved or
  // removed at the edge doesn't rescale the rest of the picture (audit M1)
  const frameHeld = layout === "settled" || (layout === "running" && topUp);
  useEffect(() => {
    renderer.current?.freeze(frameHeld);
  }, [frameHeld, base]);

  // a change to the vault asks for the graph again: once the writes pause, and never while a layout runs (the
  // fetch waits for it, so new notes are placed among settled ones)
  const change = useMemo(() => latestChange(events), [events]);
  const pending = useRef<{ seq: number; first: number; last: number } | null>(
    null,
  );
  const ready = loaded.state === "ready";
  useEffect(() => {
    if (!ready) return;
    if (
      change <= fetchedThrough.current &&
      reconnects <= fetchedReconnects.current
    )
      return;
    const at = Date.now();
    const was = pending.current;
    pending.current = {
      seq: change,
      first: was?.first ?? at,
      last: was === null || was.seq !== change ? at : was.last,
    };
    if (layout === "running" || dragging || inFlight.current) return;
    const timer = window.setTimeout(
      () => {
        pending.current = null;
        load();
      },
      Math.max(
        refetchDelay(pending.current.first, pending.current.last, at),
        failedAt.current === null
          ? 0
          : failedAt.current + retryDelay(failures.current) - at, // after a failure
      ),
    );
    return () => {
      window.clearTimeout(timer);
    };
  }, [ready, change, reconnects, layout, dragging, load, answers]);

  // presence from the event stream (presence.ts): rings on the notes agents are on; each agent's badge riding the
  // links it walks, with its trail; the glow of notes touched lately; the flash of a save
  const now = useNow();
  const reduced = useReducedMotion();
  const { profileOf } = useProfiles();
  const rings = useMemo(
    () => ringsAt(sightings.values(), now, engineSkewMs()),
    [sightings, now],
  );
  const steps = useMemo(() => {
    if (incoming === null) return [];
    const { graph } = incoming; // the latest answer: the same notes and links as the model on screen
    const linked = (a: string, b: string) =>
      graph.hasNode(a) &&
      graph.hasNode(b) &&
      (graph.hasEdge(a, b) || graph.hasEdge(b, a));
    return stepsIn(events, linked, engineSkewMs());
  }, [events, incoming]);
  const revisions = useMemo(
    () => revisionsIn(events, engineSkewMs()),
    [events],
  );
  // when each step and revision arrived (presence.ts, arrived): timed in the effect below, never during render
  const seenSteps = useRef(new Map<number, number>());
  const seenRevisions = useRef(new Map<number, number>());
  // each note's newest touch, kept apart from the feed (which a busy run turns over in minutes)
  const touches = useRef(new Map<string, Touch>());
  const touched = useRef(0); // the newest event folded in (seq)
  useEffect(() => {
    touched.current = recordTouches(
      touches.current,
      events,
      touched.current,
      engineSkewMs(),
    );
  }, [events]);
  const lastSeen = useCallback(
    (agent: string) => {
      const sighting = sightings.get(agent);
      return sighting === undefined
        ? undefined
        : Date.parse(sighting.ts) + engineSkewMs();
    },
    [sightings],
  );
  const lookOf = useCallback(
    (agent: string, role: string): AgentLook => {
      const found = profileOf(agent, role);
      const profile = found?.profile ?? null;
      const own = found?.by !== "role"; // a profile lent by role isn't this agent's: its own initials, no picture
      const color = safeColor(profile?.color);
      const fill = resolveColor(color ?? badgeColor(agent), canvas.current);
      const light = color === null || isLight(color); // the derived badge colors all take dark letters
      return {
        label: initials(agent),
        fill,
        text: resolveColor(
          light ? "var(--color-on-accent)" : "var(--color-text)",
          canvas.current,
        ),
        image:
          own && profile?.avatar
            ? fileUrl(profile.avatar, profile.avatar_version)
            : null,
      };
    },
    [profileOf],
  );
  useEffect(() => {
    const at = Date.now();
    renderer.current?.setPresence({
      rings,
      hops: schedule(arrived(steps, seenSteps.current, at, backlog), reduced),
      touches: touches.current,
      revisions: arrived(revisions, seenRevisions.current, at, backlog), // the backlog never replays (audit L1)
      lastSeen,
      lookOf,
      reduced,
    });
  }, [rings, steps, revisions, lastSeen, lookOf, reduced, incoming, backlog]); // incoming: notes a merge added get theirs too
  const liveRings = rings.filter(
    (ring) => now - ring.since <= PRESENCE_S * 1000,
  ); // fading ones left out

  // the side panel: the agents at work, and the note picked (still in the vault: a deleted one is dropped)
  const agents = useMemo(
    () =>
      presenceOf(sightings.values(), now, engineSkewMs()).filter(
        (agent) => agent.state !== "idle" && atWork(agent.agent), // Praetorium's own names aren't agents (audit L5)
      ),
    [sightings, now],
  );
  const titleOf = useCallback(
    (path: string) =>
      incoming?.graph.hasNode(path)
        ? incoming.graph.getNodeAttribute(path, "label")
        : null,
    [incoming],
  );
  // the pick follows its note across a rename (audit L4)
  const followed = useMemo(
    () => followPick(selected, incoming?.graph ?? null, events),
    [selected, incoming, events],
  );
  const picked: PanelNote | null =
    followed !== null && incoming !== null
      ? {
          key: followed,
          attributes: incoming.graph.getNodeAttributes(followed),
        }
      : null;
  const pickedKey = picked?.key ?? null;
  // the picked note's links each way, by title: the focused panel lists them (live check F1). `incoming` changes
  // with every merged answer, so they follow the vault
  const links = useMemo(() => {
    if (
      pickedKey === null ||
      incoming === null ||
      !incoming.graph.hasNode(pickedKey)
    )
      return NO_LINKS;
    const { graph } = incoming;
    const linkOf = (key: string): PanelLink => ({
      key,
      label: graph.getNodeAttribute(key, "label"),
      unresolved: graph.getNodeAttribute(key, "unresolved"),
    });
    const byLabel = (a: PanelLink, b: PanelLink) =>
      a.label.localeCompare(b.label);
    return {
      out: graph.outNeighbors(pickedKey).map(linkOf).sort(byLabel),
      in: graph.inNeighbors(pickedKey).map(linkOf).sort(byLabel),
    };
  }, [pickedKey, incoming]);
  const clearPick = useCallback(() => {
    setSelected(null);
  }, []);
  useEffect(() => {
    renderer.current?.setSelected(pickedKey);
  }, [pickedKey, incoming]);
  const pickAndCentre = useCallback(
    (key: string) => {
      setSelected(base === null ? { key, id: null } : pickOf(base.graph, key));
      centreOn.current = key;
    },
    [base],
  );
  // a note named from another screen (`/app/graph?note=…`, an agent page's "View in graph"): picked and centred
  // once the graph is drawn (the side panel shows it at once); a note the graph doesn't have is let go
  // (taken while rendering, as React advises for state that follows other state; the address is let go after)
  const named = usePendingPick();
  const [taken, setTaken] = useState<string | null>(null);
  if (named === null && taken !== null) setTaken(null); // let go: the same note can be named again
  if (named !== null && base !== null && named !== taken) {
    setTaken(named);
    if (base.graph.hasNode(named)) setSelected(pickOf(base.graph, named));
  }
  useEffect(() => {
    if (taken === null) return;
    centreOn.current = taken; // centred when the graph view shows, as a pick from the list
    pickedFromAddress();
  }, [taken]);
  useEffect(() => {
    const key = centreOn.current;
    if (view !== "graph" || key === null || key !== pickedKey) return;
    centreOn.current = null;
    renderer.current?.centre(key);
  }, [view, pickedKey]);

  // the reader's view: what shows (filters, local mode), each note's color group, and old notes tinted. Judged by
  // the day, so the tint changes at most once a day
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  useEffect(() => {
    if (base === null) return;
    applyView(
      base.graph,
      visibility(base.graph, display, pickedKey),
      display.groups,
      today,
    );
  }, [base, incoming, display, pickedKey, today]); // incoming: a merge added or changed notes
  const shown = useMemo(
    () =>
      incoming === null ? null : visibility(incoming.graph, display, pickedKey),
    [incoming, display, pickedKey],
  );
  // local mode moves the camera to its centre, once each time the centre changes
  const localCentre = shown?.centre ?? null;
  useEffect(() => {
    if (localCentre !== null && view === "graph")
      renderer.current?.centre(localCentre);
  }, [localCentre, view]);
  const facets = useMemo(
    () => (incoming === null ? NO_FACETS : facetsOf(incoming.graph)),
    [incoming],
  );
  const staleShown = useMemo(() => {
    if (incoming === null || shown === null) return 0;
    let count = 0;
    incoming.graph.forEachNode((key, a) => {
      if (
        !a.unresolved &&
        !shown.hiddenNodes.has(key) &&
        isStale(a.updated, today)
      )
        count += 1;
    });
    return count;
  }, [incoming, shown, today]);
  // the legend counts the rings drawn: a note the view hides has none (the agents list still names it)
  const onNotes = (state: ActiveState) =>
    liveRings.filter(
      (ring) =>
        ring.state === state && !(shown?.hiddenNodes.has(ring.note) ?? false),
    ).length;
  const groupsShown = display.groups.filter(
    (g) => parseQuery(g.query).length > 0,
  );
  const version = useMemo(
    () =>
      pickedKey === null
        ? 0
        : (events.find((event) => event.note === pickedKey)?.seq ?? 0),
    [events, pickedKey],
  );

  const notes = latest?.nodes.filter((node) => node.path !== null).length ?? 0;
  return (
    <section
      ref={section}
      className={full ? "screen graph graph-full" : "screen graph"}
      aria-labelledby="screen-graph"
      data-layout={layout}
    >
      <div className="graph-body">
        <div className="graph-main">
          <header className="graph-header">
            <h1 id="screen-graph" className="screen-title">
              {title}
            </h1>
            <div className="graph-tools">
              <div className="graph-views" role="group" aria-label="View">
                <button
                  type="button"
                  className="icon-button"
                  aria-pressed={view === "graph"}
                  aria-label="Graph"
                  title="Graph"
                  onClick={() => {
                    setView("graph");
                  }}
                >
                  <Share2 aria-hidden size={20} />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  aria-pressed={view === "list"}
                  aria-label="Active notes"
                  title="Active notes"
                  onClick={() => {
                    setView("list");
                  }}
                >
                  <List aria-hidden size={20} />
                </button>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-expanded={showDisplay}
                aria-controls={displayId}
                aria-label="Display"
                title="Filters, color groups and local graph"
                disabled={view === "list"}
                onClick={() => {
                  setShowDisplay((open) => !open);
                }}
              >
                <SlidersHorizontal aria-hidden size={20} />
              </button>
              <button
                type="button"
                className="icon-button"
                aria-pressed={full}
                aria-label={full ? "Leave fullscreen" : "Fullscreen"}
                title={full ? "Leave fullscreen" : "Fullscreen"}
                onClick={toggleFull}
              >
                {full ? (
                  <Minimize2 aria-hidden size={20} />
                ) : (
                  <Maximize2 aria-hidden size={20} />
                )}
              </button>
            </div>
          </header>
          {loaded.state === "loading" && (
            <p className="screen-note">Loading the graph…</p>
          )}
          {loaded.state === "failed" && (
            <p className="screen-note graph-error" role="alert">
              The graph didn't load: {loaded.message} Trying again…
            </p>
          )}
          {latest !== null && latest.nodes.length === 0 && (
            <p className="screen-note">No notes in the vault yet.</p>
          )}
          {latest !== null && latest.nodes.length > 0 && (
            <p className="graph-summary" aria-live="polite">
              {shown !== null && shown.shownNotes < shown.notes
                ? `${shown.shownNotes.toLocaleString()} of ${plural(notes, "note", "notes")} shown`
                : plural(notes, "note", "notes")}{" "}
              ·{" "}
              {shown !== null && shown.hiddenEdges.size > 0
                ? `${(shown.links - shown.hiddenEdges.size).toLocaleString()} of ${plural(shown.links, "link", "links")}`
                : plural(latest.edges.length, "link", "links")}
              {shown?.centre != null
                ? ` · around ${titleOf(shown.centre) ?? shown.centre}`
                : ""}
              {layout === "running" ? " · laying out…" : ""}
            </p>
          )}
          {view === "list" && (
            <ActiveNotes
              rings={liveRings}
              titleOf={titleOf}
              selected={pickedKey}
              onPick={pickAndCentre}
            />
          )}
          <div className="graph-stage" hidden={view === "list"}>
            <div
              ref={canvas}
              className="graph-canvas"
              role="img"
              aria-label="The vault's notes and the links between them"
            />
            {showDisplay && view === "graph" && (
              <GraphDisplay
                id={displayId}
                view={display}
                facets={facets}
                picked={
                  pickedKey === null ? null : (titleOf(pickedKey) ?? pickedKey)
                }
                onChange={changeDisplay}
              />
            )}
            <ul className="graph-legend" aria-label="Presence">
              {LEGEND.map(({ state, label }) => {
                const count = onNotes(state);
                return (
                  <li key={state} data-state={state} data-count={count}>
                    {state === "waiting" ? (
                      <span className="graph-legend-wait" aria-hidden>
                        <span className="graph-legend-dashes" />
                        <Hourglass size={14} />
                      </span>
                    ) : (
                      <span className="graph-legend-ring" aria-hidden />
                    )}
                    <span>{label}</span>
                    {count > 0 && (
                      <span
                        className="graph-legend-count"
                        aria-label={plural(count, "note", "notes")}
                      >
                        {count}
                      </span>
                    )}
                  </li>
                );
              })}
              {staleShown > 0 && (
                <li data-state="stale" data-count={staleShown}>
                  <span
                    className="graph-legend-dot graph-legend-stale"
                    aria-hidden
                  />
                  <span>Not updated in {STALE_DAYS} days</span>
                  <span
                    className="graph-legend-count"
                    aria-label={plural(staleShown, "note", "notes")}
                  >
                    {staleShown}
                  </span>
                </li>
              )}
              {groupsShown.map((group, at) => (
                <li key={at} data-group={group.color}>
                  <span
                    className="graph-legend-dot"
                    style={{ background: groupColor(group.color) }}
                    aria-hidden
                  />
                  <span>{group.query}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
        <GraphPanel
          agents={agents}
          profileOf={profileOf}
          titleOf={titleOf}
          note={picked}
          links={links}
          version={version}
          onPick={pickAndCentre}
          onOpen={openInNotes}
          onClear={clearPick}
        />
      </div>
    </section>
  );
}

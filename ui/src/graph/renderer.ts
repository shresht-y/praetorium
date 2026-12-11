// Drawing the vault graph: sigma.js (WebGL) over the graphology model, and presence (rings and pulses) on a 2D
// canvas above it (overlay.ts). Kept thin and apart from the screen, so the screen's tests run without WebGL (they
// replace this module). Colors come from the design tokens (tokens.css), read when the renderer starts, so the graph
// follows the theme like everything else.
import Sigma, { DEFAULT_STYLES } from "sigma";
import type { EdgeAttributes, NodeAttributes, VaultGraphModel } from "./model.ts";
import {
  drawHalo,
  drawPulse,
  drawRing,
  mixColors,
  type PresenceColors,
  type ScreenPulse,
  type ScreenRing,
} from "./overlay.ts";
import { GROUP_COLORS } from "./view.ts";
import { pulses, type Ring, ringAlpha, type Walk } from "./presence.ts";

export interface GraphTheme extends PresenceColors {
  background: string; // an active note is drawn hollow, in this, inside its ring
  selected: string; // the note picked in the graph (the side panel shows it)
  node: string;
  unresolved: string;
  stale: string; // the tint of a note not updated in a long while (view.ts STALE_DAYS)
  groups: readonly string[]; // the color groups' palette (view.ts)
  edge: string;
  label: string;
  labelHub: string;
  backdrop: string;
  font: string;
}

const TOKENS: Record<Exclude<keyof GraphTheme, "groups">, string> = {
  background: "--color-bg",
  selected: "--color-accent",
  node: "--color-graph-node",
  unresolved: "--color-graph-unresolved",
  stale: "--color-graph-stale",
  edge: "--color-graph-edge",
  label: "--color-graph-label",
  labelHub: "--color-graph-label-hub",
  backdrop: "--color-graph-backdrop",
  font: "--font-sans",
  reading: "--color-reading",
  editing: "--color-editing",
  waiting: "--color-waiting",
  badge: "--color-bg-selected",
  badgeText: "--color-text",
};

/** The graph's colors and font, from the design tokens in effect on `element`. */
export function graphTheme(element: Element): GraphTheme {
  const style = getComputedStyle(element);
  const read = (token: string) => style.getPropertyValue(token).trim();
  const entries = Object.entries(TOKENS).map(([name, token]) => [name, read(token)]);
  const groups = Array.from({ length: GROUP_COLORS }, (_, i) => read(`--color-group-${String(i + 1)}`));
  return { ...Object.fromEntries(entries), groups } as GraphTheme;
}

export const LABEL_SIZE = 13;
export const LABEL_THRESHOLD = 9; // a note's label shows on zoom once it is drawn this many pixels wide (not a hub)
export const ACTIVE_GROWTH = 3; // an active note is drawn this much bigger (px, by the overlay), so its ring stands out
export const SELECTED_GROWTH = 2; // and the selected one this much (px)
export const STALE_TINT = 0.6; // how far an old note's color moves toward the stale tint

/** A note's fill when no agent is on it and it isn't picked: its group's color (or the plain one), tinted if old. */
export function fillOf(a: NodeAttributes, theme: GraphTheme): string {
  const base = a.unresolved ? theme.unresolved : a.group === null ? theme.node : (theme.groups[a.group] ?? theme.node);
  return a.stale ? mixColors(base, theme.stale, STALE_TINT) : base;
}

/** What presence the graph shows: the rings now, the walks seen, and each walk's color (its agent's). */
export interface PresenceScene {
  rings: readonly Ring[];
  walks: readonly Walk[];
  colorOf: (walk: Walk) => string;
}

export interface GraphRenderer {
  resize: () => void; // the pane changed size (sigma only follows the window's)
  setPresence: (scene: PresenceScene) => void;
  setSelected: (key: string | null) => void; // the note to mark as picked, or none
  centre: (key: string) => void; // move the camera to a note (picked from the list), keeping the zoom
  // hold the frame (graph units to screen) where it is, or let it follow the notes' extent again. Held, a note
  // added, moved or removed at the edge doesn't rescale the rest of the picture (audit M1); only a full layout
  // lets it follow
  freeze: (on: boolean) => void;
  kill: () => void;
}

/** What the reader does on the graph: a click picks a note (or, on the background, none); a double click opens it. */
export interface GraphHandlers {
  onSelect: (key: string | null) => void;
  onOpen: (key: string) => void;
}

export function createRenderer(
  graph: VaultGraphModel,
  container: HTMLElement,
  theme: GraphTheme,
  handlers: GraphHandlers,
): GraphRenderer {
  const family = theme.font.split(",")[0]?.trim().replaceAll('"', "") ?? "sans-serif";
  const sigma = new Sigma(graph, container, {
    primitives: { nodes: { label: { font: { family } } } },
    settings: {
      renderEdgeLabels: false,
      itemSizesReference: "screen",
      labelRenderedSizeThreshold: LABEL_THRESHOLD,
      labelDensity: 0.6,
      gestureTarget: "graph", // the pane is the graph: wheel and pinch zoom it, no hint first
      hideEdgesOnMove: graph.size > 5_000, // keeps panning smooth on a big vault
      minCameraRatio: 0.05,
      maxCameraRatio: 4,
      allowInvalidContainer: true, // a pane in a background tab has no size yet; `resize` draws it once it has
    },
    styles: {
      nodes: {
        ...DEFAULT_STYLES.nodes,
        // a note an agent is on isn't styled here: the overlay draws it (overlay.ts), so presence never redraws sigma
        size: (attributes: NodeAttributes, state) =>
          attributes.size +
          (attributes.selected ? SELECTED_GROWTH : 0) +
          (state.isHovered ? 2 : 0),
        color: (attributes: NodeAttributes) =>
          attributes.selected ? theme.selected : fillOf(attributes, theme),
        visibility: (attributes: NodeAttributes) => (attributes.hidden ? "hidden" : "visible"),
        labelColor: (attributes: NodeAttributes) =>
          attributes.selected ? theme.selected : attributes.hub ? theme.labelHub : theme.label,
        labelSize: LABEL_SIZE,
        // hubs always (as the art labels "Billing hub"; the overlay labels active notes), the rest on hover or once
        // zoomed in far enough
        labelVisibility: (attributes: NodeAttributes, state) =>
          attributes.selected || attributes.hub || state.isHovered ? "visible" : "auto",
        depth: (attributes: NodeAttributes, state) =>
          attributes.selected || state.isHovered ? "topNodes" : "nodes",
        backdropColor: theme.backdrop,
        backdropShadowColor: "rgba(0, 0, 0, 0.6)",
      },
      edges: {
        ...DEFAULT_STYLES.edges,
        color: theme.edge,
        size: 1,
        visibility: (attributes: EdgeAttributes) => (attributes.hidden === true ? "hidden" : "visible"),
      },
    },
  });

  // presence: a canvas of our own above sigma's layers, sized with the container
  const canvas = document.createElement("canvas");
  canvas.className = "graph-presence";
  canvas.setAttribute("aria-hidden", "true");
  container.appendChild(canvas);
  const ctx = canvas.getContext("2d");
  let scene: PresenceScene = {
    rings: [],
    walks: [],
    colorOf: () => theme.reading,
  };
  let frame: number | null = null;
  let shownPulses = "";
  let shownPoints = "";
  let selected: string | null = null; // the picked note, marked with a halo (setSelected)

  function fit(): void {
    const ratio = window.devicePixelRatio || 1;
    const { width, height } = container.getBoundingClientRect();
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    ctx?.setTransform(ratio, 0, 0, ratio, 0, 0);
  }

  function onScreen(key: string): { x: number; y: number; r: number } | null {
    if (!graph.hasNode(key) || graph.getNodeAttribute(key, "hidden")) return null; // filtered out: no ring, no pulse
    const data = sigma.getNodeDisplayData(key);
    if (data === undefined) return null;
    const { x, y } = graph.getNodeAttributes(key);
    const point = sigma.graphToViewport({ x, y });
    return { ...point, r: sigma.scaleSize(data.size) };
  }

  /** Draw presence as it is at `now`; true while something is still moving (a pulse, a fading ring). */
  function draw(now: number): boolean {
    if (ctx === null) return false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    let moving = false;
    const live = pulses(scene.walks, now);
    const drawn: ScreenPulse[] = [];
    for (const pulse of live) {
      const a = onScreen(pulse.from);
      const b = onScreen(pulse.to);
      if (a === null || b === null) continue;
      drawn.push({
        x1: a.x,
        y1: a.y,
        x2: b.x,
        y2: b.y,
        progress: pulse.progress,
        color: scene.colorOf(pulse),
      });
    }
    for (const pulse of drawn) drawPulse(ctx, pulse);
    moving ||= live.length > 0;
    const points: string[] = [];
    for (const ring of scene.rings) {
      const at = onScreen(ring.note);
      const alpha = ringAlpha(ring.since, now);
      if (at === null || alpha <= 0) continue;
      points.push(`${ring.note}@${String(Math.round(at.x))},${String(Math.round(at.y))}`);
      moving ||= alpha < 1;
      const screenRing: ScreenRing = {
        ...at,
        r: at.r + ACTIVE_GROWTH,
        label: graph.getNodeAttribute(ring.note, "label"),
        state: ring.state,
        count: ring.agents.length,
        alpha,
      };
      drawRing(ctx, screenRing, theme, family);
    }
    const picked = selected === null ? null : onScreen(selected);
    if (picked !== null) {
      const ringed = scene.rings.some((ring) => ring.note === selected);
      drawHalo(ctx, ringed ? { ...picked, r: picked.r + ACTIVE_GROWTH } : picked, theme.selected);
    }
    // what is pulsing, for the browser tests (they can't see into a canvas); changes only when a pulse starts or ends
    const pulsing = live.map((p) => `${p.from}>${p.to}`).join("|");
    if (pulsing !== shownPulses) {
      shownPulses = pulsing;
      canvas.dataset.pulses = pulsing;
    }
    // and where each ringed note is on screen, so they can click it
    const at = points.join("|");
    if (at !== shownPoints) {
      shownPoints = at;
      canvas.dataset.points = at;
    }
    return moving;
  }

  function animate(): void {
    if (frame !== null) return;
    const step = () => {
      frame = null;
      if (draw(Date.now())) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  }

  sigma.on("afterRender", () => {
    // when the graph was first drawn, in ms since the page started loading: the performance test reads it
    if (container.dataset.firstDraw === undefined && graph.order > 0) {
      container.dataset.firstDraw = String(Math.round(performance.now()));
    }
    draw(Date.now()); // the camera or the layout moved the nodes
  });
  sigma.on("clickNode", ({ node }) => {
    handlers.onSelect(node);
  });
  sigma.on("clickNodeLabel", ({ node }) => {
    handlers.onSelect(node);
  });
  sigma.on("clickStage", () => {
    handlers.onSelect(null);
  });
  const open = ({ node, preventSigmaDefault }: { node: string; preventSigmaDefault: () => void }) => {
    preventSigmaDefault(); // sigma would zoom in
    handlers.onOpen(node);
  };
  sigma.on("doubleClickNode", open);
  sigma.on("doubleClickNodeLabel", open);
  fit();

  return {
    resize: () => {
      sigma.resize();
      fit();
      sigma.refresh();
    },
    setPresence: (next) => {
      scene = next; // drawn by the overlay alone: nothing in the graph changes, so sigma doesn't redraw
      canvas.dataset.rings = next.rings.map((r) => `${r.note}:${r.state}:${String(r.agents.length)}`).join("|");
      animate();
    },
    setSelected: (key) => {
      if (key === selected) return;
      if (selected !== null && graph.hasNode(selected)) graph.setNodeAttribute(selected, "selected", false);
      selected = key !== null && graph.hasNode(key) ? key : null;
      if (selected !== null) graph.setNodeAttribute(selected, "selected", true);
      container.dataset.selected = selected ?? ""; // for the browser tests
    },
    centre: (key) => {
      const data = graph.hasNode(key) ? sigma.getNodeDisplayData(key) : undefined;
      if (data === undefined) return;
      void sigma.getCamera().animate({ x: data.x, y: data.y }, { duration: 400, easing: "quadraticInOut" });
    },
    freeze: (on) => {
      if (!on) {
        if (sigma.getCustomBBox() !== null) sigma.setCustomBBox(null);
        container.dataset.frame = "free";
        return;
      }
      if (sigma.getCustomBBox() !== null) return; // already held: keep the frame the reader has
      sigma.refresh(); // the extent of the notes as they are now, so holding it moves nothing
      const { x, y } = sigma.getBBox();
      sigma.setCustomBBox({ x: [x[0], x[1]], y: [y[0], y[1]] });
      container.dataset.frame = "held"; // for the browser tests
    },
    kill: () => {
      if (frame !== null) cancelAnimationFrame(frame);
      canvas.remove();
      sigma.kill();
    },
  };
}

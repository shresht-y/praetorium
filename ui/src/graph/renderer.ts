// Drawing the vault graph: sigma.js (WebGL) over the graphology model, and presence (rings, badges, trails, glows
// and flashes) on a 2D
// canvas above it (overlay.ts). Kept thin and apart from the screen, so the screen's tests run without WebGL (they
// replace this module). Colors come from the design tokens (tokens.css), read when the renderer starts, so the graph
// follows the theme like everything else.
import type * as D3Force from "d3-force";
import Sigma, { DEFAULT_STYLES } from "sigma";
import { type Drag, startDrag } from "./drag.ts";
import {
  approach,
  dimmed,
  FOCUS_DIM,
  LABEL_FROM,
  labelAlpha,
  neighbourhood,
  screenSize,
  zoomStep,
  zoomToSize,
} from "./focus.ts";
import { timed } from "./timing.ts";
import { type NodeAttributes, strength, type VaultGraphModel } from "./model.ts";
import { type RegionGrid, type RegionNote, regionColor, regionGrid, relabel, rgbOf, topFolder } from "./regions.ts";
import {
  along,
  badgeRest,
  drawBadge,
  drawFlash,
  drawGlow,
  drawHalo,
  HALO_GAP,
  drawRing,
  drawTrail,
  mixColors,
  type PresenceColors,
  type ScreenRing,
  withAlpha,
} from "./overlay.ts";
import { GROUP_COLORS } from "./view.ts";
import {
  flashes,
  glows,
  type Hop,
  type Revision,
  type Ring,
  ringAlpha,
  type Touch,
  trails,
} from "./presence.ts";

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
export const LABEL_ALPHA_STEPS = 32; // a fading label's alpha is rounded to this many steps
export const LINK_FOCUS_MIX = 0.6; // a link touching the note in focus: this far from the link color to the label's
export const LINK_FOCUS_SIZE = 1.5;
export const REGIONS_EVERY_MS = 250; // while notes move, the regions are made again at most this often
export const REGION_LABEL_SIZE = 12;
const LABEL_CHAR_EM = 0.6; // a note label's character, as a share of its size
const LABEL_GAP_PX = 8; // between a note's dot and its label
export const REGION_LABEL_ALPHA = 0.8;
export const CLICK_SLOP_PX = 4; // a press on a note that moves less than this is a click, not a drag (audit L2)
export const ACTIVE_GROWTH = 3; // an active note is drawn this much bigger (px, by the overlay), so its ring stands out
export const SELECTED_GROWTH = 2; // and the selected one this much (px)
export const STALE_TINT = 0.6; // how far an old note's color moves toward the stale tint

/** A note's fill when no agent is on it and it isn't picked: its group's color (or the plain one), tinted if old. */
export function fillOf(a: NodeAttributes, theme: GraphTheme): string {
  const base = a.unresolved ? theme.unresolved : a.group === null ? theme.node : (theme.groups[a.group] ?? theme.node);
  return a.stale ? mixColors(base, theme.stale, STALE_TINT) : base;
}

/** How an agent's badge and trail look: its initials, its color and the letters' color on it, and its picture. */
export interface AgentLook {
  label: string;
  fill: string; // a color a canvas can use (resolved from a token)
  text: string;
  image: string | null; // the profile picture's URL
}

/** What presence the graph shows (presence.ts): the rings now; the steps agents took, scheduled; each note's newest
 * touch (`glows` drops the ones gone out); the revisions seen; when each agent was last seen; and how it looks. */
export interface PresenceScene {
  rings: readonly Ring[];
  hops: readonly Hop[];
  touches: Map<string, Touch>;
  revisions: readonly Revision[];
  lastSeen: (agent: string) => number | undefined;
  lookOf: (agent: string, role: string) => AgentLook;
  reduced: boolean; // the reader asked for less motion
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

/** What the reader does on the graph: a click picks a note (or, on the background, none); a double click opens it;
 * a drag moves it, and its neighbours with it (drag.ts). */
export interface GraphHandlers {
  onSelect: (key: string | null) => void;
  onOpen: (key: string) => void;
  canDrag: () => boolean; // not while a layout is placing notes
  onDragging: (on: boolean) => void; // a drag began, or everything it moved has come to rest
  onMoved: () => void; // notes were moved by hand and are still again: save their places
}

export function createRenderer(
  graph: VaultGraphModel,
  container: HTMLElement,
  theme: GraphTheme,
  handlers: GraphHandlers,
): GraphRenderer {
  const family = theme.font.split(",")[0]?.trim().replaceAll('"', "") ?? "sans-serif";
  // a label's color at an alpha, kept: restyling every note at each step of a fade or a zoom makes the same few
  const tinted = new Map<string, string>();
  const tint = (color: string, alpha: number): string => {
    if (alpha >= 1) return color;
    const a = Math.round(alpha * LABEL_ALPHA_STEPS) / LABEL_ALPHA_STEPS;
    const key = `${color}@${String(a)}`;
    let value = tinted.get(key);
    if (value === undefined) {
      value = withAlpha(color, a);
      tinted.set(key, value);
    }
    return value;
  };
  // in focus: the note pointed at or held, a note it links with, or a link that touches it (sigma's isHighlighted)
  const outside = (state: { isHighlighted: boolean }, gs: { hasHighlighted: boolean; focus: number }, floor: number) =>
    state.isHighlighted || !gs.hasHighlighted ? 1 : dimmed(gs.focus, floor);
  const linkInFocus = mixColors(theme.edge, theme.label, LINK_FOCUS_MIX);
  const forcedLabel =(attributes: NodeAttributes, state: { isHovered: boolean; isHighlighted: boolean }, focus: number) =>
    attributes.selected || attributes.hub || state.isHovered || (state.isHighlighted && focus > 0);
  const sigma = new Sigma(graph, container, {
    primitives: { nodes: { label: { font: { family } } } },
    // what every style is restyled on (focus.ts): how far the hover focus has come in, and the zoom labels follow
    customGraphState: { focus: 0, zoom: 1 },
    settings: {
      renderEdgeLabels: false,
      itemSizesReference: "screen",
      zoomToSizeRatioFunction: zoomToSize, // focus.ts works out a note's size on screen with the same
      labelRenderedSizeThreshold: LABEL_FROM, // below this a label has faded out entirely (focus.ts)
      labelDensity: 0.6,
      gestureTarget: "graph", // the pane is the graph: wheel and pinch zoom it, no hint first
      enableNodeDrag: true, // sigma keeps a held note under the pointer; drag.ts moves the rest
      dragPositionToAttributes: ({ x, y }) => ({ x, y }),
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
        // memory strength (model.ts): well-linked notes brightest, stale or inactive ones dimmer; and hover focus: a
        // note outside it fades back. The picked note is always drawn in full.
        opacity: (attributes: NodeAttributes, state, gs) =>
          attributes.selected
            ? 1
            : strength(attributes.degree, attributes.stale || !attributes.active) * outside(state, gs, FOCUS_DIM),
        visibility: (attributes: NodeAttributes) => (attributes.hidden ? "hidden" : "visible"),
        // a label not always shown fades in as its note grows with the zoom, and back with the focus
        labelColor: (attributes: NodeAttributes, state, gs) => {
          const color = attributes.selected ? theme.selected : attributes.hub ? theme.labelHub : theme.label;
          const zoomed = forcedLabel(attributes, state, gs.focus) ? 1 : labelAlpha(screenSize(attributes.size, gs.zoom));
          return tint(color, zoomed * outside(state, gs, FOCUS_DIM));
        },
        labelSize: LABEL_SIZE,
        // hubs always (as the art labels "Billing hub"; the overlay labels active notes), the picked note, the one
        // pointed at and those it links with; the rest once zoomed in far enough
        labelVisibility: (attributes: NodeAttributes, state, gs) =>
          forcedLabel(attributes, state, gs.focus) ? "visible" : "auto",
        depth: (attributes: NodeAttributes, state) =>
          attributes.selected || state.isHovered ? "topNodes" : "nodes",
        backdropColor: theme.backdrop,
        backdropShadowColor: "rgba(0, 0, 0, 0.6)",
      },
      // links read nothing of the graph state, only their own data and state, so a fade or a zoom restyles the notes
      // alone: restyling 20,000 links takes twice as long as 5,000 notes. The focus brightens the links that touch
      // the note in it (isHighlighted, a handful) and leaves the rest as they are.
      edges: {
        ...DEFAULT_STYLES.edges,
        color: { whenState: "isHighlighted", then: linkInFocus, else: theme.edge },
        size: { whenState: "isHighlighted", then: LINK_FOCUS_SIZE, else: 1 },
        visibility: { whenData: { hidden: true }, then: "hidden", else: "visible" },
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
    hops: [],
    touches: new Map(),
    revisions: [],
    lastSeen: () => undefined,
    lookOf: () => ({ label: "?", fill: theme.reading, text: theme.badgeText, image: null }),
    reduced: false,
  };
  let frame: number | null = null;
  const shown = new Map<string, string>(); // what the browser tests read, by data attribute: set only on a change
  const images = new Map<string, HTMLImageElement | null>(); // profile pictures: null until loaded (or if broken)
  let selected: string | null = null; // the picked note, marked with a halo (setSelected)

  // regions (regions.ts): a canvas under sigma's stage, the one canvas sigma draws links, notes and labels on. The
  // grid is made again at most every REGIONS_EVERY_MS while notes move; each frame draws it as one image, scaled
  // and placed with the camera
  const under = sigma.createCanvas("regions", {
    beforeLayer: "stage",
    style: { inset: "0", width: "100%", height: "100%", pointerEvents: "none" },
  });
  under.setAttribute("aria-hidden", "true");
  const underCtx = under.getContext("2d");
  let regions: RegionGrid | null = null;
  let tile: HTMLCanvasElement | null = null; // the grid as an image, a pixel a cell
  let regionsBuilt = -Infinity;
  let regionsTimer: number | null = null;

  function buildRegions(): void {
    timed("praetorium:regions", makeRegions);
  }

  /** The notes as they are drawn now, for the regions: a region's name keeps clear of every note drawn, unresolved
   * targets too, of its dot as large as it is drawn (audit L3), and of the labels shown at this zoom (always for hubs
   * and the picked note), as wide as they are drawn (live check F1). */
  function regionNotes(): RegionNote[] {
    const notes: RegionNote[] = [];
    const ratio = sigma.getCamera().ratio;
    graph.forEachNode((_key, a) => {
      if (a.hidden) return;
      const drawn = screenSize(a.size, ratio);
      const labelled = a.selected || a.hub || drawn >= LABEL_FROM;
      const labelPx = labelled ? a.label.length * LABEL_SIZE * LABEL_CHAR_EM + LABEL_GAP_PX : 0;
      const radiusPx = drawn + (a.selected ? ACTIVE_GROWTH + HALO_GAP : 0); // a picked note's halo, ringed or not
      notes.push({ x: a.x, y: a.y, folder: a.path === null ? null : topFolder(a.path), labelPx, radiusPx });
    });
    return notes;
  }

  /** How many pixels a graph unit is now, so a name's room is measured on screen (live check F1). */
  function pxPerUnit(): number {
    return Math.abs(sigma.graphToViewport({ x: 1, y: 0 }).x - sigma.graphToViewport({ x: 0, y: 0 }).x);
  }

  /** Only the screen changed (a zoom, a resize, a pick): place the names again over the same tint (audit M1). */
  function placeRegionLabels(): void {
    const grid = regions;
    if (grid === null) return;
    const placed = timed("praetorium:region-labels", () => relabel(grid, regionNotes(), pxPerUnit()));
    regions = placed;
    showLabels(placed);
  }

  /** Where the names went, for the browser tests. */
  function showLabels(grid: RegionGrid | null): void {
    container.dataset.regionLabels = grid?.labels.map((l) => `${l.folder}@${l.x.toFixed(1)},${l.y.toFixed(1)}`).join("|") ?? "";
  }

  function makeRegions(): void {
    regionsBuilt = performance.now();
    regions = regionGrid(regionNotes(), pxPerUnit());
    showLabels(regions);
    tile = null;
    const grid = regions;
    if (grid !== null) {
      tile = document.createElement("canvas");
      tile.width = grid.cols;
      tile.height = grid.rows;
      const tileCtx = tile.getContext("2d");
      const colors = grid.folders.map((folder) => rgbOf(regionColor(folder, theme.groups)));
      if (tileCtx !== null) {
        const image = tileCtx.createImageData(grid.cols, grid.rows);
        grid.owner.forEach((owner, i) => {
          const rgb = colors[owner];
          if (owner < 0 || rgb === null || rgb === undefined) return;
          image.data.set([...rgb, Math.round((grid.alpha[i] ?? 0) * 255)], i * 4);
        });
        tileCtx.putImageData(image, 0, 0);
      }
    }
    container.dataset.regions = grid?.labels.map((label) => label.folder).join("|") ?? ""; // for the browser tests
  }

  function drawRegions(): void {
    if (underCtx === null) return;
    const ratio = window.devicePixelRatio || 1;
    underCtx.setTransform(1, 0, 0, 1, 0, 0);
    underCtx.clearRect(0, 0, under.width, under.height);
    const grid = regions;
    if (grid === null || tile === null) return;
    // a cell is a pixel of the tile: map the tile onto the screen as the camera maps graph units
    const o = sigma.graphToViewport({ x: grid.x0, y: grid.y0 });
    const u = sigma.graphToViewport({ x: grid.x0 + grid.cell, y: grid.y0 });
    const v = sigma.graphToViewport({ x: grid.x0, y: grid.y0 + grid.cell });
    underCtx.setTransform(ratio * (u.x - o.x), ratio * (u.y - o.y), ratio * (v.x - o.x), ratio * (v.y - o.y), ratio * o.x, ratio * o.y);
    underCtx.imageSmoothingEnabled = true; // soft edges: the cells blend into each other
    underCtx.imageSmoothingQuality = "high";
    underCtx.drawImage(tile, 0, 0);
    underCtx.setTransform(ratio, 0, 0, ratio, 0, 0);
    underCtx.font = `600 ${String(REGION_LABEL_SIZE)}px ${family}`;
    underCtx.textAlign = "center";
    underCtx.textBaseline = "middle";
    for (const label of grid.labels) {
      const at = sigma.graphToViewport(label);
      underCtx.fillStyle = withAlpha(mixColors(regionColor(label.folder, theme.groups), theme.label, 0.5), REGION_LABEL_ALPHA);
      underCtx.fillText(label.folder, at.x, at.y);
    }
  }

  /** Notes moved, came, went or were hidden ("all"): make the regions again, soon. Or only the screen changed
   * ("labels"): place their names again. At most every REGIONS_EVERY_MS, and not in a hidden tab, which draws nothing:
   * the work waits until the tab shows again (audit L6). */
  let regionsDue: "labels" | "all" | null = null;
  function regionsChanged(what: "labels" | "all" = "all"): void {
    regionsDue = regionsDue === "all" ? "all" : what;
    if (regionsTimer !== null || document.hidden) return;
    const wait = Math.max(0, REGIONS_EVERY_MS - (performance.now() - regionsBuilt));
    regionsTimer = window.setTimeout(() => {
      regionsTimer = null;
      if (killed || regionsDue === null) return;
      if (document.hidden) return; // hidden while it waited: onVisible picks it up
      const due = regionsDue;
      regionsDue = null;
      if (due === "all") {
        buildRegions();
      } else {
        regionsBuilt = performance.now();
        placeRegionLabels();
      }
      drawRegions();
    }, wait);
  }
  const onVisible = () => {
    if (!document.hidden && regionsDue !== null) regionsChanged(regionsDue);
  };
  document.addEventListener("visibilitychange", onVisible);
  const PLACE = new Set(["x", "y", "hidden", "path"]); // what the tint depends on
  const NAMES = new Set(["selected", "hub", "size", "label"]); // what only the names' room depends on (audit M1)
  const onNodeUpdated = (payload: { type: string; name?: string; data?: object }) => {
    const names = payload.type === "set" || payload.type === "remove" ? [payload.name ?? ""] : Object.keys(payload.data ?? { x: 0 });
    if (names.some((name) => PLACE.has(name))) regionsChanged("all");
    else if (names.some((name) => NAMES.has(name))) regionsChanged("labels");
  };
  const onManyChanged = () => {
    regionsChanged("all");
  };
  graph.on("nodeAttributesUpdated", onNodeUpdated);
  graph.on("eachNodeAttributesUpdated", onManyChanged); // the layout moves every note at once (live check F2)
  graph.on("nodeAdded", onManyChanged);
  graph.on("nodeDropped", onManyChanged);
  graph.on("cleared", onManyChanged);
  buildRegions();

  function fit(): void {
    const ratio = window.devicePixelRatio || 1;
    const { width, height } = container.getBoundingClientRect();
    for (const layer of [canvas, under]) {
      layer.width = Math.max(1, Math.round(width * ratio));
      layer.height = Math.max(1, Math.round(height * ratio));
    }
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

  function imageOf(url: string | null): HTMLImageElement | null {
    if (url === null) return null;
    const known = images.get(url);
    if (known !== undefined) return known;
    images.set(url, null);
    const image = new Image();
    image.decoding = "async";
    image.onload = () => {
      images.set(url, image);
      animate();
    };
    image.src = url; // a broken one stays null: the initials show
    return null;
  }

  function show(name: string, value: string): void {
    if (shown.get(name) === value) return;
    shown.set(name, value);
    canvas.dataset[name] = value;
  }

  /** Draw presence as it is at `now`; true while something moves (a badge on its way or queued, a flash, a fading
   * ring). Trails and glows fade over minutes: the screen's once-a-second `setPresence` redraws them. */
  function draw(now: number): boolean {
    if (ctx === null) return false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    let moving = scene.hops.some((hop) => hop.end > now); // on its way, or queued behind one that is

    // afterglow, under everything else
    const glowing = glows(scene.touches, now);
    for (const glow of glowing) {
      const at = onScreen(glow.note);
      if (at !== null) drawGlow(ctx, at, glow.wrote ? theme.editing : theme.reading, glow.alpha);
    }

    // trails, in each agent's color, the least recent movers under the rest
    const live = trails(scene.hops, now, scene.lastSeen);
    for (const trail of [...live].reverse()) {
      const { fill } = scene.lookOf(trail.agent, trail.role);
      for (const segment of trail.segments) {
        const a = onScreen(segment.from);
        const b = onScreen(segment.to);
        if (a === null || b === null) continue;
        const { linked, progress } = segment;
        drawTrail(ctx, { a, b, linked, progress, color: fill, alpha: segment.alpha * trail.dim });
      }
    }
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

    // a save's flash, outside the ring
    const flashing = flashes(scene.revisions, now, scene.reduced);
    for (const flash of flashing) {
      const at = onScreen(flash.note);
      if (at !== null) drawFlash(ctx, { ...at, r: at.r + ACTIVE_GROWTH }, theme.selected, flash.progress);
    }
    moving ||= flashing.length > 0;

    // badges on top: riding a step, or resting above the note side by side with the others there
    const resting = new Map<string, string[]>();
    for (const trail of live) {
      if (trail.badge.progress >= 1 && trail.badge.alpha > 0) {
        resting.set(trail.badge.to, [...(resting.get(trail.badge.to) ?? []), trail.agent].sort());
      }
    }
    const grown = (at: { x: number; y: number; r: number }) => ({ ...at, r: at.r + ACTIVE_GROWTH });
    for (const trail of live) {
      const { badge } = trail;
      const b = onScreen(badge.to);
      if (b === null || badge.alpha <= 0) continue;
      let point;
      if (badge.progress >= 1 || badge.from === null) {
        const here = resting.get(badge.to) ?? [trail.agent];
        point = badgeRest(grown(b), here.indexOf(trail.agent), here.length);
      } else {
        const a = onScreen(badge.from);
        point =
          a === null
            ? badgeRest(grown(b))
            : along(badgeRest(grown(a)), badgeRest(grown(b)), badge.linked, badge.progress);
      }
      const look = scene.lookOf(trail.agent, trail.role);
      drawBadge(ctx, {
        ...point,
        label: look.label,
        fill: look.fill,
        text: look.text,
        image: imageOf(look.image),
        edge: theme.background,
        alpha: badge.alpha,
      });
    }

    // what is drawn, for the browser tests (they can't see into a canvas); each changes only when it does
    const byAgent = [...live].sort((a, b) => a.agent.localeCompare(b.agent));
    const step = (s: { from: string | null; to: string; linked: boolean }) =>
      `${s.from ?? ""}${s.linked ? ">" : "~"}${s.to}`;
    show(
      "trails",
      byAgent
        .filter((t) => t.segments.length > 0)
        .map((t) => `${t.agent}:${t.segments.map(step).join(",")}`)
        .join("|"),
    );
    show(
      "badges",
      byAgent
        .filter((t) => t.badge.alpha > 0)
        .map((t) => `${t.agent}@${t.badge.progress < 1 && t.badge.from !== null ? step(t.badge) : t.badge.to}`)
        .join("|"),
    );
    show("glows", glowing.map((g) => `${g.note}:${g.wrote ? "w" : "r"}`).join("|"));
    show("flashes", flashing.map((f) => f.note).join("|"));
    // and where each ringed note is on screen, so they can click it
    show("points", points.join("|"));
    return moving;
  }

  function animate(): void {
    if (frame !== null || killed) return; // an avatar that loads after the screen closed starts nothing (audit L6)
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
    drawRegions();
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

  // zero gravity (drag.ts): d3-force is loaded on the first drag, then a simulation runs a step each frame until
  // everything the drag moved is still
  let force: Promise<typeof D3Force> | null = null;
  let drag: Drag | null = null; // held, or floating to rest after a release
  let held: string | null = null; // the note under the pointer, while it is
  let physics: number | null = null;
  let killed = false;
  container.dataset.drag = "idle"; // for the browser tests: idle, held, or settling

  function still(): void {
    container.dataset.drag = "idle";
    handlers.onDragging(false);
    handlers.onMoved();
  }

  function runPhysics(): void {
    if (physics !== null) return;
    const step = () => {
      physics = null;
      const current = drag;
      if (current === null) return;
      // timed for the performance test: the main thread's share of a frame of the drag
      if (timed("praetorium:drag-tick", () => current.tick())) {
        physics = requestAnimationFrame(step);
        return;
      }
      drag = null;
      if (held === null) still();
    };
    physics = requestAnimationFrame(step);
  }

  // a press on a note that hasn't yet moved CLICK_SLOP_PX: a click, not a drag, if it ends there (audit L2). Sigma
  // starts its drag on the first move after the press and moves the note with the pointer, so the note's place
  // before it is kept, to put it back
  let pressed: { node: string; x: number; y: number; from: { x: number; y: number } } | null = null;
  sigma.on("nodeDragStart", (payload) => {
    const { node, event } = payload;
    if (held !== null || pressed !== null || !handlers.canDrag()) {
      payload.preventSigmaDefault(); // a layout is placing notes: the camera pans instead
      return;
    }
    const at = graph.getNodeAttributes(node);
    pressed = { node, x: event.x, y: event.y, from: { x: at.x, y: at.y } };
  });
  sigma.on("nodeDrag", ({ node, event }) => {
    if (pressed?.node !== node || Math.hypot(event.x - pressed.x, event.y - pressed.y) < CLICK_SLOP_PX) return;
    pressed = null;
    beginDrag(node);
  });

  /** The pointer has moved a held note far enough to be a drag: its neighbours follow it (drag.ts). */
  function beginDrag(node: string): void {
    const settling = drag !== null;
    drag = null; // grabbing a note while the last drag floats stops that one where it is
    held = node;
    refocus(); // the held note keeps the focus wherever the pointer is
    container.dataset.drag = "held";
    if (!settling) handlers.onDragging(true);
    force ??= import("d3-force");
    force.then(
      (d3) => {
        if (held !== node || killed) return; // let go before it loaded: sigma has put the note down already
        performance.clearMeasures("praetorium:drag-tick"); // the timeline keeps one drag's steps, not every drag's
        drag = timed("praetorium:drag-start", () => startDrag(d3, graph, node, { reduced: scene.reduced }));
        runPhysics();
      },
      () => undefined, // couldn't load: the note still moves with the pointer, alone
    );
  }
  sigma.on("nodeDragEnd", ({ node }) => {
    if (pressed?.node === node) {
      // a click (sigma picks the note): the note goes back where it was, unless a drag's float is moving it
      if (drag === null && graph.hasNode(node)) graph.mergeNodeAttributes(node, pressed.from);
      pressed = null;
      return;
    }
    if (held !== node) return;
    held = null;
    if (drag?.key === node) {
      container.dataset.drag = "settling";
      drag.release();
      runPhysics();
    } else {
      still();
    }
    refocus();
  });

  // hover focus (focus.ts): the note pointed at, or held, with the notes it links with and the links that touch it,
  // marked isHighlighted; the graph state's `focus` fades the rest back and forth over FOCUS_MS
  let hovered: string | null = null;
  let focusKey: string | null = null; // whose neighbourhood is marked
  let marked: { nodes: string[]; edges: string[] } = { nodes: [], edges: [] };
  let focus = 0;
  let focusFrame: number | null = null;
  let focusAt = 0;
  container.dataset.focus = ""; // for the browser tests: the note in focus, and how far it has come in (0 to 1)
  container.dataset.focusLevel = "0";

  function mark(key: string | null): void {
    if (key === focusKey) return;
    for (const node of marked.nodes) if (graph.hasNode(node)) sigma.setNodeState(node, { isHighlighted: false });
    for (const edge of marked.edges) if (graph.hasEdge(edge)) sigma.setEdgeState(edge, { isHighlighted: false });
    const nodes = key === null ? [] : [...neighbourhood(graph, key)];
    const edges = key === null || !graph.hasNode(key) ? [] : graph.edges(key);
    sigma.setNodesState(nodes, { isHighlighted: true });
    for (const edge of edges) sigma.setEdgeState(edge, { isHighlighted: true });
    marked = { nodes, edges };
    focusKey = key;
    container.dataset.focus = key ?? "";
  }

  function refocus(): void {
    const want = held ?? hovered;
    if (want !== null) mark(want); // pointing at another note moves the focus to it, at the strength it has
    if (focusFrame !== null) return;
    focusAt = performance.now();
    const step = () => {
      focusFrame = null;
      const now = performance.now();
      const goal = (held ?? hovered) === null ? 0 : 1;
      focus = approach(focus, goal, now - focusAt, scene.reduced);
      focusAt = now;
      restyle({ focus });
      container.dataset.focusLevel = String(Math.round(focus * 10) / 10);
      if (focus === goal) {
        if (goal === 0) mark(null); // faded back: nothing is marked
        return;
      }
      focusFrame = requestAnimationFrame(step);
    };
    focusFrame = requestAnimationFrame(step);
  }

  sigma.on("enterNode", ({ node }) => {
    hovered = node;
    refocus();
  });
  sigma.on("leaveNode", ({ node }) => {
    if (hovered === node) hovered = null;
    refocus();
  });

  // labels fade in with the zoom: the graph state's `zoom` follows the camera in steps (focus.ts zoomStep)
  sigma.getCamera().on("updated", ({ ratio }) => {
    const zoom = zoomStep(ratio);
    if (zoom === sigma.getGraphState().zoom) return;
    restyle({ zoom });
    container.dataset.zoom = String(zoom); // for the browser tests
    regionsChanged("labels"); // a name's room is measured on screen, and which note labels show changed (audit M1)
  });
  container.dataset.zoom = "1";

  // restyling every note and link happens in sigma's next render: timed for the performance test there
  let restyled = false;
  let restyleStart = 0;
  let restyles = 0;
  function restyle(state: { focus?: number; zoom?: number }): void {
    sigma.setGraphState(state);
    restyled = true;
  }
  sigma.on("beforeRender", () => {
    if (restyled) restyleStart = performance.now();
  });
  sigma.on("afterRender", () => {
    if (!restyled) return;
    restyled = false;
    if (++restyles > 500) {
      performance.clearMeasures("praetorium:restyle"); // the timeline keeps the latest, not every one
      restyles = 0;
    }
    performance.measure("praetorium:restyle", { start: restyleStart, end: performance.now() });
  });
  fit();

  return {
    resize: () => {
      sigma.resize();
      fit();
      sigma.refresh();
      regionsChanged("labels"); // the fit changed how many pixels a graph unit is (audit M1)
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
      killed = true;
      if (frame !== null) cancelAnimationFrame(frame);
      if (physics !== null) cancelAnimationFrame(physics);
      if (focusFrame !== null) cancelAnimationFrame(focusFrame);
      if (regionsTimer !== null) window.clearTimeout(regionsTimer);
      document.removeEventListener("visibilitychange", onVisible);
      graph.removeListener("nodeAttributesUpdated", onNodeUpdated);
      graph.removeListener("eachNodeAttributesUpdated", onManyChanged);
      graph.removeListener("nodeAdded", onManyChanged);
      graph.removeListener("nodeDropped", onManyChanged);
      graph.removeListener("cleared", onManyChanged);
      canvas.remove();
      sigma.kill();
    },
  };
}

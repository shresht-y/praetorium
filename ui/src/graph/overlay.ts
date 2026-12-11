// Presence drawn over the graph (Task 3c), on a 2D canvas above sigma's WebGL layers: a note an agent is on drawn
// hollow and labelled, its ring in its state's color (reading green, editing amber, waiting dashed with an hourglass,
// as in the concept art), a count when more than one agent is on it, and a pulse along an edge an agent walks. All of
// it here, none in sigma: agents at work never make the WebGL graph redraw, so presence costs the same at any vault
// size (increment 7). The renderer works out where each node is on screen; this file only draws.
import type { ActiveState } from "../presence.ts";

export interface PresenceColors {
  reading: string;
  editing: string;
  waiting: string;
  badge: string; // the count's disc
  badgeText: string;
  background: string; // an active note is hollow: a disc in this, over sigma's node
  labelHub: string; // its label's color
  backdrop: string; // and the label's backdrop
}

export const LABEL_PX = 13; // as sigma's labels (renderer.ts LABEL_SIZE)

export interface ScreenRing {
  x: number;
  y: number;
  r: number; // the node's radius on screen, grown for its ring
  label: string; // drawn beside it, over sigma's own label of it
  state: ActiveState;
  count: number;
  alpha: number;
}

export interface ScreenPulse {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  progress: number; // 0 to 1, from the first note to the second
  color: string;
}

/** A color a canvas can use: a `var(--token)` (as a badge color is) read from the tokens in effect on `element`; any
 * other value as it is. A canvas given `var(…)` silently keeps its last color, black at first. */
export function resolveColor(value: string, element: Element | null): string {
  const token = /^var\((--[\w-]+)\)$/u.exec(value)?.[1];
  if (token === undefined || element === null) return value;
  return getComputedStyle(element).getPropertyValue(token).trim() || value;
}

/** `a` moved toward `b` by `t` (0…1), for #rgb or #rrggbb colors; anything else gives `a` unchanged. */
export function mixColors(a: string, b: string, t: number): string {
  const rgb = (hex: string): number[] | null => {
    const m = /^#([\da-f]{3}|[\da-f]{6})$/iu.exec(hex.trim());
    if (m === null) return null;
    const h = m[1] ?? "";
    const full = h.length === 3 ? h.replace(/./gu, "$&$&") : h; // #abc is #aabbcc
    return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
  };
  const x = rgb(a);
  const y = rgb(b);
  if (x === null || y === null) return a;
  const out = x.map((v, i) => Math.round(v + ((y[i] ?? v) - v) * t));
  return `#${out.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

export const RING_WIDTH = 2; // drawn on the node's edge: an active note is hollow (renderer.ts), so it reads as a ring
export const HALO_GAP = 4; // the picked note's halo, this far outside the node (and its ring)

/** The picked note's mark: a thin circle in the accent color around it, clear of a presence ring. */
export function drawHalo(ctx: CanvasRenderingContext2D, at: { x: number; y: number; r: number }, color: string): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(at.x, at.y, at.r + HALO_GAP, 0, 2 * Math.PI);
  ctx.stroke();
  ctx.restore();
}

function hourglass(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number): void {
  const w = size / 2;
  ctx.beginPath();
  ctx.moveTo(cx - w, cy - size);
  ctx.lineTo(cx + w, cy - size);
  ctx.lineTo(cx - w, cy + size);
  ctx.lineTo(cx + w, cy + size);
  ctx.closePath();
  ctx.stroke();
}

export interface RingStroke {
  r: number;
  width: number;
  dash: number[];
}

/** The strokes a ring in `state` is drawn with, around `radius`. Each state differs by more than its color (WCAG
 * 1.4.1, audit L7): reading is one solid ring, editing a double one, waiting a dashed one (with an hourglass). */
export function ringStrokes(state: ActiveState, radius: number): RingStroke[] {
  if (state === "waiting") return [{ r: radius, width: RING_WIDTH, dash: [3, 3] }];
  const ring = { r: radius, width: RING_WIDTH, dash: [] };
  return state === "editing" ? [ring, { r: radius + RING_WIDTH + 1.5, width: 1.25, dash: [] }] : [ring];
}

export function drawRing(ctx: CanvasRenderingContext2D, ring: ScreenRing, colors: PresenceColors, font: string): void {
  const radius = Math.max(3, ring.r - RING_WIDTH / 2);
  ctx.save();
  ctx.globalAlpha = ring.alpha;
  // hollow: the background over sigma's node and the ends of its links
  ctx.fillStyle = colors.background;
  ctx.beginPath();
  ctx.arc(ring.x, ring.y, ring.r, 0, 2 * Math.PI);
  ctx.fill();
  // the label on the right, on a backdrop that covers sigma's label of the note where it draws one
  if (ring.label !== "") {
    ctx.font = `500 ${String(LABEL_PX)}px ${font}`;
    const width = ctx.measureText(ring.label).width;
    const lx = ring.x + ring.r + 3;
    ctx.fillStyle = colors.backdrop;
    ctx.fillRect(lx - 2, ring.y - LABEL_PX * 0.75, width + 4, LABEL_PX * 1.5);
    ctx.fillStyle = colors.labelHub;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(ring.label, lx, ring.y);
  }
  ctx.strokeStyle = colors[ring.state];
  for (const stroke of ringStrokes(ring.state, radius)) {
    ctx.lineWidth = stroke.width;
    ctx.setLineDash(stroke.dash);
    ctx.beginPath();
    ctx.arc(ring.x, ring.y, stroke.r, 0, 2 * Math.PI);
    ctx.stroke();
  }
  if (ring.state === "waiting") {
    ctx.setLineDash([]);
    ctx.lineWidth = 1.5;
    hourglass(ctx, ring.x - radius - 5, ring.y - radius - 3, 4); // upper left: the label is on the right
  }
  if (ring.count > 1) {
    const bx = ring.x - radius * 0.8; // lower left, clear of the label
    const by = ring.y + radius * 0.8;
    ctx.setLineDash([]);
    ctx.fillStyle = colors.badge;
    ctx.beginPath();
    ctx.arc(bx, by, 7, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = colors.badgeText;
    ctx.font = "600 10px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(ring.count > 9 ? "9+" : String(ring.count), bx, by + 0.5);
  }
  ctx.restore();
}

export function drawPulse(ctx: CanvasRenderingContext2D, pulse: ScreenPulse): void {
  const fade = 1 - pulse.progress;
  const x = pulse.x1 + (pulse.x2 - pulse.x1) * pulse.progress;
  const y = pulse.y1 + (pulse.y2 - pulse.y1) * pulse.progress;
  ctx.save();
  ctx.strokeStyle = pulse.color;
  ctx.globalAlpha = 0.7 * fade;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(pulse.x1, pulse.y1);
  ctx.lineTo(pulse.x2, pulse.y2);
  ctx.stroke();
  ctx.globalAlpha = Math.min(1, 0.4 + fade);
  ctx.fillStyle = pulse.color;
  ctx.beginPath();
  ctx.arc(x, y, 3.5, 0, 2 * Math.PI);
  ctx.fill();
  ctx.restore();
}

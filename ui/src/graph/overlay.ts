// Presence drawn over the graph (Task 3c), on a 2D canvas above sigma's WebGL layers: a note an agent is on drawn
// hollow and labelled, its ring in its state's color (reading green, editing amber, waiting dashed with an hourglass,
// as in the concept art), a count when more than one agent is on it; and (Task 3h) each agent's badge riding the links
// it walks, its trail, the glow of notes touched lately and the flash of a save. All of it here, none in sigma: agents at work never make the WebGL graph redraw, so presence costs the same at any vault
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

// --- the living graph (Task 3h): trails, badges, glows and flashes -------------------------------------------------

export interface Point2 {
  x: number;
  y: number;
}

export const JUMP_BOW = 0.2; // a jump's arc is drawn toward a point this share of its length to one side (it peaks at half)

/** The point `t` (0…1) of the way from `a` to `b`: straight along a link, or along a jump's arc, which bows to the
 * left of the way it goes, so a jump back and forth draws two arcs rather than one. */
export function along(a: Point2, b: Point2, linked: boolean, t: number): Point2 {
  if (linked) return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  const cx = (a.x + b.x) / 2 + (b.y - a.y) * JUMP_BOW;
  const cy = (a.y + b.y) / 2 - (b.x - a.x) * JUMP_BOW;
  const u = 1 - t;
  return { x: u * u * a.x + 2 * u * t * cx + t * t * b.x, y: u * u * a.y + 2 * u * t * cy + t * t * b.y };
}

export const BADGE_R = 8; // an agent's badge: a disc this big
export const BADGE_GAP = 3; // above its note, this far clear of the node (and its ring)

/** Where a badge rests on a note: above it, clear of its ring, the label (right), the hourglass (upper left) and the
 * count (lower left); several agents on one note sit side by side, `slot` of `of`. */
export function badgeRest(at: { x: number; y: number; r: number }, slot = 0, of = 1): Point2 {
  return { x: at.x + (slot - (of - 1) / 2) * (2 * BADGE_R + 2), y: at.y - at.r - BADGE_R - BADGE_GAP };
}

export interface ScreenTrail {
  a: Point2;
  b: Point2;
  linked: boolean;
  progress: number; // drawn from a to this far toward b
  color: string;
  alpha: number;
}

/** One step of a trail: a line along the link it took, or a faint dotted arc for a jump. */
export function drawTrail(ctx: CanvasRenderingContext2D, trail: ScreenTrail): void {
  if (trail.alpha <= 0 || trail.progress <= 0) return;
  ctx.save();
  ctx.strokeStyle = trail.color;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(trail.a.x, trail.a.y);
  if (trail.linked) {
    ctx.globalAlpha = 0.85 * trail.alpha;
    ctx.lineWidth = 2.5;
    const end = along(trail.a, trail.b, true, trail.progress);
    ctx.lineTo(end.x, end.y);
  } else {
    ctx.globalAlpha = 0.55 * trail.alpha;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([2, 4]);
    const parts = Math.max(2, Math.ceil(16 * trail.progress));
    for (let i = 1; i <= parts; i++) {
      const p = along(trail.a, trail.b, false, (trail.progress * i) / parts);
      ctx.lineTo(p.x, p.y);
    }
  }
  ctx.stroke();
  ctx.restore();
}

export interface ScreenBadge extends Point2 {
  label: string; // the agent's initials
  fill: string;
  text: string;
  image: HTMLImageElement | null; // its profile picture, once loaded
  edge: string; // the outline, so it stands clear of what is under it
  alpha: number;
}

/** An agent's badge: its profile picture in a disc, else its initials on its color, as the agents list draws it. */
export function drawBadge(ctx: CanvasRenderingContext2D, badge: ScreenBadge): void {
  if (badge.alpha <= 0) return;
  ctx.save();
  ctx.globalAlpha = badge.alpha;
  ctx.beginPath();
  ctx.arc(badge.x, badge.y, BADGE_R, 0, 2 * Math.PI);
  ctx.fillStyle = badge.fill;
  ctx.fill();
  if (badge.image !== null) {
    ctx.save();
    ctx.clip();
    ctx.drawImage(badge.image, badge.x - BADGE_R, badge.y - BADGE_R, 2 * BADGE_R, 2 * BADGE_R);
    ctx.restore();
  } else {
    ctx.fillStyle = badge.text;
    ctx.font = "600 8px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(badge.label, badge.x, badge.y + 0.5);
  }
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = badge.edge;
  ctx.stroke();
  ctx.restore();
}

/** `#rgb` or `#rrggbb` as `rgba(…)` with alpha `a`; anything else as it is. */
export function withAlpha(hex: string, a: number): string {
  const m = /^#([\da-f]{3}|[\da-f]{6})$/iu.exec(hex.trim());
  if (m === null) return hex;
  const h = m[1] ?? "";
  const full = h.length === 3 ? h.replace(/./gu, "$&$&") : h;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
  return `rgba(${String(r)}, ${String(g)}, ${String(b)}, ${String(a)})`;
}

export const GLOW_REACH = 2.6; // a glow spreads this many radii out from its node

/** Afterglow: a soft halo around a note, as strong as `alpha`. */
export function drawGlow(ctx: CanvasRenderingContext2D, at: { x: number; y: number; r: number }, color: string, alpha: number): void {
  if (alpha <= 0) return;
  const outer = at.r * GLOW_REACH + 6;
  const gradient = ctx.createRadialGradient(at.x, at.y, at.r, at.x, at.y, outer);
  gradient.addColorStop(0, withAlpha(color, 0.55 * alpha));
  gradient.addColorStop(1, withAlpha(color, 0));
  ctx.save();
  ctx.fillStyle = gradient;
  ctx.beginPath(); // around the node, not over it: the note keeps its own color
  ctx.arc(at.x, at.y, outer, 0, 2 * Math.PI);
  ctx.arc(at.x, at.y, at.r, 0, 2 * Math.PI, true);
  ctx.fill("evenodd");
  ctx.restore();
}

export const FLASH_REACH = 14; // a flash's ring grows this many pixels out from its node

/** Flash on save: a ring that grows out from the note and fades, once. */
export function drawFlash(ctx: CanvasRenderingContext2D, at: { x: number; y: number; r: number }, color: string, progress: number): void {
  if (progress < 0 || progress >= 1) return;
  const out = 1 - (1 - progress) ** 3; // fast, then slowing
  ctx.save();
  ctx.strokeStyle = color;
  ctx.globalAlpha = 1 - progress;
  ctx.lineWidth = 0.5 + 2.5 * (1 - progress);
  ctx.beginPath();
  ctx.arc(at.x, at.y, at.r + 2 + FLASH_REACH * out, 0, 2 * Math.PI);
  ctx.stroke();
  ctx.restore();
}

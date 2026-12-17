import { describe, expect, test } from "vitest";
import { badgeColor } from "../profiles.ts";
import {
  along,
  BADGE_GAP,
  BADGE_R,
  badgeRest,
  JUMP_BOW,
  mixColors,
  resolveColor,
  ringStrokes,
  withAlpha,
} from "./overlay.ts";

describe("the presence overlay's colors", () => {
  test("a badge color, a var(--token), is read from the tokens: a canvas can't use var()", () => {
    const element = document.createElement("div");
    const token = /--[\w-]+/u.exec(badgeColor("scout"))?.[0] ?? "";
    element.style.setProperty(token, "#7cc4f0");
    document.body.append(element);
    expect(resolveColor(badgeColor("scout"), element)).toBe("#7cc4f0");
    expect(resolveColor("#f0b440", element)).toBe("#f0b440"); // a profile's own color, as it is
    expect(resolveColor("var(--color-not-a-token)", element)).toBe("var(--color-not-a-token)");
    expect(resolveColor(badgeColor("scout"), null)).toBe(badgeColor("scout"));
    element.remove();
  });
});

describe("audit L7: a ring's state shows by more than its color", () => {
  test("reading is one solid ring, editing a double one, waiting a dashed one", () => {
    const shape = (state: "reading" | "editing" | "waiting") =>
      ringStrokes(state, 10).map(({ dash }) => (dash.length > 0 ? "dashed" : "solid"));
    expect(shape("reading")).toEqual(["solid"]);
    expect(shape("editing")).toEqual(["solid", "solid"]);
    expect(shape("waiting")).toEqual(["dashed"]);
    const [inner, outer] = ringStrokes("editing", 10);
    expect((outer?.r ?? 0) - (inner?.r ?? 0)).toBeGreaterThanOrEqual(3); // apart enough to read as two
  });
});

describe("an old note's tint", () => {
  test("mixes two #rrggbb or #rgb colors; anything else keeps the first", () => {
    expect(mixColors("#000000", "#ffffff", 0.5)).toBe("#808080");
    expect(mixColors("#6c6875", "#8a6f4e", 0)).toBe("#6c6875");
    expect(mixColors("#6c6875", "#8a6f4e", 1)).toBe("#8a6f4e");
    expect(mixColors("#fff", "#000", 0.25)).toBe("#bfbfbf");
    expect(mixColors("rgb(1, 2, 3)", "#000000", 0.5)).toBe("rgb(1, 2, 3)");
    expect(mixColors("#123456", "", 0.5)).toBe("#123456");
  });
});

describe("the living graph's geometry (Task 3h)", () => {
  const a = { x: 0, y: 0 };
  const b = { x: 100, y: 0 };

  test("a hop runs straight along its link; a jump bows to the left of its way, and back draws a second arc", () => {
    expect(along(a, b, true, 0.25)).toEqual({ x: 25, y: 0 });
    const there = along(a, b, false, 0.5);
    expect(there.x).toBeCloseTo(50);
    expect(there.y).toBeCloseTo((-100 * JUMP_BOW) / 2); // halfway, the arc peaks: half the control point's offset
    const back = along(b, a, false, 0.5);
    expect(back.y).toBeCloseTo((100 * JUMP_BOW) / 2); // the other side: going back doesn't retrace the arc
    expect(along(a, b, false, 0)).toEqual(a);
    expect(along(a, b, false, 1)).toEqual(b);
  });

  test("a badge rests above its note, clear of the ring; several sit side by side, centred", () => {
    const at = { x: 50, y: 50, r: 10 };
    expect(badgeRest(at)).toEqual({ x: 50, y: 50 - 10 - BADGE_R - BADGE_GAP });
    const xs = [0, 1, 2].map((slot) => badgeRest(at, slot, 3).x);
    expect(xs[1]).toBe(50);
    expect((xs[2] ?? 0) - (xs[1] ?? 0)).toBeGreaterThanOrEqual(2 * BADGE_R); // they don't overlap
    expect((xs[0] ?? 0) + (xs[2] ?? 0)).toBe(100);
  });

  test("withAlpha turns a hex color into rgba, and leaves anything else alone", () => {
    expect(withAlpha("#3ee0c3", 0.5)).toBe("rgba(62, 224, 195, 0.5)");
    expect(withAlpha("#abc", 0)).toBe("rgba(170, 187, 204, 0)");
    expect(withAlpha("red", 0.5)).toBe("red");
  });
});

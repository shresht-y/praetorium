import { describe, expect, test } from "vitest";
import { badgeColor } from "../profiles.ts";
import { mixColors, resolveColor, ringStrokes } from "./overlay.ts";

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

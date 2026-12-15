import { render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import favicon from "../../public/favicon.svg?raw";
import { Mark } from "./Mark.tsx";

/** The shapes an SVG draws, as text: each path's data and each circle's centre and radius, in order. */
function shapes(root: ParentNode): string[] {
  return [...root.querySelectorAll("path, circle")].map((el) => {
    const attrs = el.tagName === "path" ? ["d"] : ["cx", "cy", "r"];
    return `${el.tagName} ${attrs.map((a) => el.getAttribute(a) ?? "").join(" ")}`;
  });
}

describe("the mark", () => {
  test("named, it is an image; unnamed, screen readers skip it", () => {
    const { container } = render(
      <>
        <Mark size={28} label="Praetorium" />
        <Mark size={36} />
      </>,
    );
    expect(
      screen.getByRole("img", { name: "Praetorium" }).getAttribute("width"),
    ).toBe("28");
    const hidden = container.querySelectorAll("svg")[1];
    expect(hidden?.getAttribute("aria-hidden")).toBe("true");
    expect(hidden?.getAttribute("width")).toBe("36");
  });

  test("the favicon is the same neuron", () => {
    const { container } = render(<Mark size={24} />);
    const icon = new DOMParser().parseFromString(favicon, "image/svg+xml");
    expect(shapes(container)).toHaveLength(5);
    expect(shapes(icon)).toEqual(shapes(container));
  });
});

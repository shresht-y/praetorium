// A source's card (Task 3i): its kind, retrieved date and link, and only web addresses as links.
import { render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { NoteRendered } from "../api.ts";
import { renderedNote } from "../test/fakeEngine.ts";
import { realDay, SourceCard, webAddress } from "./SourceCard.tsx";

const source = (properties: NoteRendered["properties"]): NoteRendered => ({
  ...renderedNote("Sources/2026-12-16 LLM Wiki.md", "# LLM Wiki\n"),
  properties: { type: "source", ...properties },
});

describe("the source card", () => {
  test("shows the kind, the retrieved date and a web link that opens in a new tab", () => {
    render(
      <SourceCard
        note={source({
          kind: "gist",
          retrieved: "2026-12-16",
          url: "https://example.com/llm-wiki",
        })}
      />,
    );
    const card = screen.getByRole("region", { name: "Source" });
    expect(card.querySelector(".source-kind")?.textContent).toBe("Gist");
    const time = card.querySelector("time");
    expect(time?.getAttribute("dateTime")).toBe("2026-12-16");
    expect(time?.textContent).toBe(
      new Date("2026-12-16T00:00:00").toLocaleDateString([], {
        dateStyle: "medium",
      }),
    );
    const link = screen.getByRole("link", {
      name: "https://example.com/llm-wiki",
    });
    expect(link.getAttribute("href")).toBe("https://example.com/llm-wiki");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  test("a report's repo path is text, never a link", () => {
    render(
      <SourceCard
        note={source({ kind: "report", url: "runs/2026-12-16/report.md" })}
      />,
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("runs/2026-12-16/report.md").tagName).toBe("CODE");
    expect(screen.getByText("Report")).toBeDefined();
  });

  test.each([
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "vbscript:msgbox(1)",
  ])("%s is shown as text, never as a link", (url) => {
    expect(webAddress(url)).toBeNull();
    render(<SourceCard note={source({ kind: "article", url })} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText(url).tagName).toBe("CODE");
  });

  test("a kind or date written by hand outside the rules is shown as written", () => {
    render(
      <SourceCard
        note={source({ kind: "podcast", retrieved: "last week", url: "" })}
      />,
    );
    const card = screen.getByRole("region", { name: "Source" });
    expect(card.querySelector(".source-kind")?.textContent).toBe("podcast");
    expect(card.querySelector("time")).toBeNull(); // not a datetime a machine could read
    expect(card.querySelector(".source-date-text")?.textContent).toBe(
      "last week",
    );
    expect(card.querySelector(".source-link")).toBeNull(); // no url, no link line
  });

  test("a note of another type, or a source written as a list, gets no card", () => {
    const { container, rerender } = render(
      <SourceCard
        note={{
          ...source({}),
          properties: { type: "knowledge", url: "https://x" },
        }}
      />,
    );
    expect(container.innerHTML).toBe("");
    rerender(
      <SourceCard
        note={{ ...source({}), properties: { type: ["source", "other"] } }}
      />,
    );
    expect(container.innerHTML).toBe("");
  });

  test.each([
    "2026-02-30",
    "2026-04-31",
    "2026-02-29",
    "2026-13-01",
    "2026-00-10",
  ])(
    "audit 3i L3: %s, a day that doesn't exist, is shown as written, never as another day",
    (written) => {
      expect(realDay(written)).toBeNull();
      render(
        <SourceCard note={source({ kind: "paper", retrieved: written })} />,
      );
      const card = screen.getByRole("region", { name: "Source" });
      expect(card.querySelector("time")).toBeNull();
      expect(card.querySelector(".source-date-text")?.textContent).toBe(
        written,
      );
    },
  );

  test("audit 3i L3: a real day, a leap day included, is shown in the reader's style", () => {
    expect(realDay("2028-02-29")?.getDate()).toBe(29);
    render(
      <SourceCard note={source({ kind: "paper", retrieved: "2028-02-29" })} />,
    );
    const time = screen
      .getByRole("region", { name: "Source" })
      .querySelector("time");
    expect(time?.getAttribute("dateTime")).toBe("2028-02-29");
    expect(time?.textContent).toBe(
      new Date(2028, 1, 29).toLocaleDateString([], { dateStyle: "medium" }),
    );
  });
});

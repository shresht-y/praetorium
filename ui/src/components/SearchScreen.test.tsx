// The search screen (Task 3f, increment 3): the query box, the filter menus that write grammar terms, and the results
// with why each matched, their scores and token costs.
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { VaultGraph } from "../api.ts";
import { resetSearch } from "../search/state.ts";
import { currentNote } from "../notes/current.ts";
import { fakeEngine, renderedNote, searchResult } from "../test/fakeEngine.ts";
import { media } from "../test/setup.ts";
import { show } from "../test/stream.tsx";
import { ErrorSpan, SearchScreen } from "./SearchScreen.tsx";

const note = (
  path: string,
  fields: { status?: string; type?: string; tags?: string[] } = {},
) => ({
  path,
  id: null,
  title: path.replace(/^.*\//, "").replace(/\.md$/, ""),
  type: fields.type ?? null,
  status: fields.status ?? null,
  active: true,
  tokens: 10,
  updated: null,
  tags: fields.tags ?? [],
  aliases: [],
});

const VAULT: VaultGraph = {
  nodes: [
    note("Projects/billing-api.md", { type: "project", status: "active" }),
    note("Projects/weather-app/Notes.md"),
    note("20-Reference/Patterns/Idempotent webhook processing.md", {
      type: "pattern",
      status: "active",
      tags: ["webhooks"],
    }),
    note("30-Incidents/Old.md", { status: "superseded" }),
  ],
  edges: [],
};

const WEBHOOK = searchResult(
  "20-Reference/Patterns/Idempotent webhook processing.md",
  "- Record the delivery ID before applying side effects.",
  {
    section: "Idempotency",
    line: 9,
    block: "d1",
    score: 12.34,
    tokens: 14,
    match: [
      { field: "exact_alias", words: ["ErrDuplicateEvent"] },
      { field: "body", words: ["delivery"] },
    ],
  },
);

const WEBHOOK_PATH = "20-Reference/Patterns/Idempotent webhook processing.md";

function vault() {
  const engine = fakeEngine(true);
  engine.graph = VAULT;
  engine.notes[WEBHOOK_PATH] = {
    ...renderedNote(
      WEBHOOK_PATH,
      "# Idempotent webhook processing\n\n## Idempotency\n- Record the delivery ID before applying side effects. ^d1\n- See [[Delivery IDs]] and [[Nowhere yet]]. ![[flow.png]]\n",
      {
        "Delivery IDs": "20-Reference/Delivery IDs.md",
        "Nowhere yet": null,
        "flow.png": "Attachments/flow.png",
      },
    ),
    properties: {
      type: "pattern",
      repo: "billing-api",
      summary: "Record the delivery ID before applying side effects.",
    },
  };
  engine.backlinks[WEBHOOK_PATH] = {
    linked: [
      {
        note: "30-Incidents/Old.md",
        line: 4,
        kind: "wiki",
        embed: false,
        heading: null,
        block: null,
        text: "- Fixed by [[Idempotent webhook processing]].",
      },
    ],
    unlinked: [],
  };
  const asked: URLSearchParams[] = [];
  engine.search = (params) => {
    asked.push(params);
    const q = params.get("q") ?? "";
    if (q.includes("(")) {
      return {
        status: 400,
        body: {
          error: "usage",
          message: "Missing ')'.",
          position: q.indexOf("(") + 1,
          length: 1,
        },
      };
    }
    const printed = `1. ${WEBHOOK_PATH.replace(/\.md$/, "")} › Idempotency  (score 12.3, ~14 tok, line 9)\n   - Record the delivery ID before applying side effects.\n-- 1 results, ~14 tokens`;
    return { status: 200, body: { results: [WEBHOOK], tokens: 14, printed } };
  };
  return { engine, asked };
}

beforeEach(() => {
  history.replaceState(null, "", "/app/search");
  resetSearch();
});

const box = () => screen.getByRole("searchbox", { name: "Search the vault" });

describe("the search screen", () => {
  test("typing searches once it pauses, explained and printed, and lists each result with why it matched", async () => {
    const { asked } = vault();
    const user = userEvent.setup();
    show(<SearchScreen />);
    expect(screen.getByRole("status").textContent).toMatch(
      /Search the vault as an agent does/,
    );
    await user.type(box(), "ErrDuplicateEvent");

    const results = await screen.findByRole("list");
    expect(asked).toHaveLength(1); // one search for the whole word, not one per letter
    const params = asked[0];
    expect(params?.get("q")).toBe("ErrDuplicateEvent");
    expect([
      params?.get("unit"),
      params?.get("why"),
      params?.get("printed"),
    ]).toEqual(["bullet", "1", "1"]);

    expect(screen.getByRole("status").textContent).toBe(
      "1 result · ~14 tokens",
    );
    const row = within(results).getByRole("button");
    expect(row.textContent).toContain(
      "Idempotent webhook processing › Idempotency",
    );
    expect(row.textContent).toContain("Exact alias matchErrDuplicateEvent+1"); // the strongest reason first
    expect(row.textContent).toContain("Record the delivery ID");
    expect(row.textContent).toContain("20-Reference / Patterns");
    expect(row.textContent).toContain("score 12.3");
    expect(row.textContent).toContain("~14 tokens");
    // every reason, for a screen reader and a tooltip
    expect(row.textContent).toContain(
      "Exact alias match: ErrDuplicateEvent; Text match: delivery",
    );
    expect(row.getAttribute("aria-pressed")).toBe("true"); // the first result is picked
    expect(location.search).toBe("?q=ErrDuplicateEvent"); // a reload runs it again
  });

  test("the filter menus write grammar terms into the query, and read them back from it", async () => {
    const { asked } = vault();
    const user = userEvent.setup();
    show(<SearchScreen />);
    await user.type(box(), "webhook");
    const repo = await screen.findByRole("combobox", { name: "Repo" });
    await waitFor(() => {
      expect(
        within(repo)
          .getAllByRole("option")
          .map((o) => o.textContent),
      ).toEqual(["Any", "billing-api", "weather-app"]);
    });
    await user.selectOptions(repo, "billing-api");
    expect(box()).toHaveProperty("value", "webhook repo:billing-api");
    await waitFor(() => {
      expect(asked.at(-1)?.get("q")).toBe("webhook repo:billing-api");
    });

    const status = screen.getByRole("combobox", { name: "Status" });
    expect(
      within(status)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Active", "active", "superseded"]);
    await user.selectOptions(status, "superseded");
    expect(box()).toHaveProperty(
      "value",
      "webhook repo:billing-api status:superseded",
    );

    // a term typed by hand sets its menu; "Any" takes the term out
    await user.clear(box());
    await user.type(box(), "webhook repo:elsewhere");
    expect(
      screen.getByRole<HTMLSelectElement>("combobox", { name: "Repo" }).value,
    ).toBe("elsewhere");
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Repo" }),
      "Any",
    );
    expect(box()).toHaveProperty("value", "webhook");

    // more filters: type, tag and folder
    expect(screen.queryByRole("combobox", { name: "Type" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "More filters" }));
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Tag" }),
      "webhooks",
    );
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Folder" }),
      "20-Reference/Patterns",
    );
    expect(box()).toHaveProperty(
      "value",
      "webhook tag:webhooks path:20-Reference/Patterns",
    );
  });

  test("a query error says what to fix and marks where it is", async () => {
    vault();
    const user = userEvent.setup();
    show(<SearchScreen />);
    await user.type(box(), "wal (busy");
    const alert = await screen.findByRole("alert");
    expect(alert.querySelector(".search-error-message")?.textContent).toBe(
      "Missing ')'.",
    );
    expect(alert.querySelector("mark")?.textContent).toBe("(");
    expect(box().getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("status").textContent).toBe(
      "No results: the query needs fixing.",
    );

    await user.type(box(), ")");
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  test("the syntax help opens and closes; Escape and the clear button empty the box", async () => {
    vault();
    const user = userEvent.setup();
    show(<SearchScreen />);
    const help = screen.getByRole("button", { name: "Search syntax" });
    await user.click(help);
    expect(help.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("repo:name")).toBeDefined();
    await user.click(help);
    expect(screen.queryByText("repo:name")).toBeNull();

    await user.type(box(), "wal");
    await user.click(screen.getByRole("button", { name: "Clear the search" }));
    expect(box()).toHaveProperty("value", "");
    await user.type(box(), "wal{Escape}");
    expect(box()).toHaveProperty("value", "");
    expect(location.search).toBe("");
  });

  test("the query in the URL runs at once, and survives the screen closing", async () => {
    const { asked } = vault();
    history.replaceState(null, "", "/app/search?q=webhook+repo%3Abilling-api");
    const first = show(<SearchScreen />);
    expect(box()).toHaveProperty("value", "webhook repo:billing-api");
    await screen.findByRole("list");
    expect(asked[0]?.get("q")).toBe("webhook repo:billing-api");
    first.unmount();

    history.replaceState(null, "", "/app/search"); // the rail's link names no query
    show(<SearchScreen />);
    expect(box()).toHaveProperty("value", "webhook repo:billing-api");
    await act(async () => {
      await Promise.resolve();
    });
    expect(location.search).toBe("?q=webhook+repo%3Abilling-api");
  });

  test("the preview: the summary, properties and the result; the links both ways; the full note marked at the result", async () => {
    vault();
    const user = userEvent.setup();
    show(<SearchScreen />);
    await user.type(box(), "ErrDuplicateEvent");
    const preview = await screen.findByRole("complementary", {
      name: "Preview",
    });
    const tabs = await within(preview).findByRole("tablist", {
      name: "Preview",
    });
    expect(
      within(tabs)
        .getAllByRole("tab")
        .map((t) => [t.textContent, t.getAttribute("aria-selected")]),
    ).toEqual([
      ["Summary", "true"],
      ["Links", "false"],
      ["Full note", "false"],
    ]);
    const panel = within(preview).getByRole("tabpanel");
    await within(panel).findByText(
      "Record the delivery ID before applying side effects.",
      { selector: ".preview-summary" },
    );
    expect(within(panel).getByRole("heading", { level: 2 }).textContent).toBe(
      "Idempotent webhook processing",
    );
    expect(panel.textContent).toContain("billing-api"); // its properties
    expect(panel.querySelector(".preview-hit")?.textContent).toContain(
      "This bullet · line 9",
    );

    // the arrow keys move between the tabs
    within(tabs).getByRole("tab", { name: "Summary" }).focus();
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement?.textContent).toBe("Links");
    const links = within(preview).getByRole("tabpanel");
    expect(
      within(links)
        .getByRole("link", { name: "Delivery IDs" })
        .getAttribute("href"),
    ).toBe("/app/notes/20-Reference/Delivery%20IDs.md");
    expect(within(links).getByText("Nowhere yet").getAttribute("title")).toBe(
      "No note has this name yet",
    );
    expect(within(links).queryByText("flow.png")).toBeNull(); // audit 3f L9: an embedded image isn't a note link
    expect(
      links.querySelector(".preview-link-list")?.querySelectorAll("li"),
    ).toHaveLength(2); // the links from it
    expect(
      await within(links).findByRole("link", { name: "Old" }),
    ).toBeDefined(); // what links here

    await user.click(within(tabs).getByRole("tab", { name: "Full note" }));
    await waitFor(() => {
      expect(
        preview
          .querySelector('[data-block="d1"]')
          ?.classList.contains("search-hit"),
      ).toBe(true);
    });

    // Open note: the Notes screen, at the result's block
    await user.click(
      within(preview).getByRole("button", { name: "Open note" }),
    );
    expect(currentNote()).toBe(WEBHOOK_PATH);
    expect(location.pathname + location.hash).toBe(
      "/app/notes/20-Reference/Patterns/Idempotent%20webhook%20processing.md#%5Ed1",
    );
  });

  test("the unit, the budget and superseded text are the CLI's flags, kept in the URL", async () => {
    const { asked } = vault();
    const user = userEvent.setup();
    show(<SearchScreen />);
    await user.type(box(), "webhook");
    await screen.findByRole("list");
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Unit" }),
      "Sections",
    );
    const budget = screen.getByRole("textbox", { name: /Budget/ });
    await user.type(budget, "x");
    expect(budget.getAttribute("aria-invalid")).toBe("true"); // not a number: no budget is sent
    await user.clear(budget);
    await user.type(budget, "120");
    await user.click(screen.getByRole("checkbox", { name: "Superseded too" }));
    await waitFor(() => {
      const last = asked.at(-1);
      expect([
        last?.get("unit"),
        last?.get("budget"),
        last?.get("all"),
      ]).toEqual(["section", "120", "1"]);
    });
    expect(location.search).toBe("?q=webhook&unit=section&budget=120&all=1");

    // audit 3f L10: a budget typed wrong is no budget, never the last good one kept out of sight
    await user.type(budget, "x");
    expect(budget.getAttribute("aria-invalid")).toBe("true");
    await waitFor(() => {
      expect(asked.at(-1)?.get("budget")).toBeNull();
    });
    expect(location.search).toBe("?q=webhook&unit=section&all=1");
  });

  test("what an agent would get: the answer as the CLI prints it, to copy", async () => {
    vault();
    const user = userEvent.setup();
    show(<SearchScreen />);
    await user.type(box(), "webhook");
    await screen.findByRole("list");
    await user.click(
      screen.getByRole("button", { name: "What an agent would get" }),
    );
    const text = screen.getByLabelText("What an agent would get", {
      selector: "pre",
    });
    expect(text.textContent).toBe(
      "1. 20-Reference/Patterns/Idempotent webhook processing › Idempotency  (score 12.3, ~14 tok, line 9)\n   - Record the delivery ID before applying side effects.\n-- 1 results, ~14 tokens",
    );
    expect(screen.queryByRole("list")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Copy the answer" }));
    expect(await navigator.clipboard.readText()).toBe(text.textContent);
    expect(screen.getByRole("button", { name: "Copied" })).toBeDefined();
    expect(screen.getByText("Copied the answer.").getAttribute("role")).toBe(
      "status",
    ); // audit 3f L11: announced
  });

  test("audit 3f L11: a copy the browser refuses is said, not silent", async () => {
    vault();
    const user = userEvent.setup();
    show(<SearchScreen />);
    await user.type(box(), "webhook");
    await screen.findByRole("list");
    await user.click(
      screen.getByRole("button", { name: "What an agent would get" }),
    );
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(
      new Error("denied"),
    );
    await user.click(screen.getByRole("button", { name: "Copy the answer" }));
    expect(
      await screen.findByText("Couldn't copy: the browser refused."),
    ).toBeDefined();
    expect(
      screen.getByRole("button", { name: "Copy the answer" }),
    ).toBeDefined();
  });

  test("audit 3f L11: only a query the engine refused is marked invalid, not an engine that failed", async () => {
    const { engine } = vault();
    engine.search = () => ({
      status: 500,
      body: { error: "internal", message: "Something broke." },
    });
    const user = userEvent.setup();
    show(<SearchScreen />);
    await user.type(box(), "webhook");
    expect(await screen.findByRole("alert")).toBeDefined();
    expect(box().getAttribute("aria-invalid")).toBe("false");
  });

  test("on a phone the preview opens when a result is picked, over the results, with a way back", async () => {
    media.phone = true;
    vault();
    const user = userEvent.setup();
    show(<SearchScreen />);
    await user.type(box(), "webhook");
    const list = await screen.findByRole("list");
    expect(screen.queryByRole("complementary", { name: "Preview" })).toBeNull();
    await user.click(within(list).getByRole("button"));
    const preview = screen.getByRole("complementary", { name: "Preview" });
    expect(screen.queryByRole("region", { name: "Results" })).toBeNull();
    await user.click(within(preview).getByRole("button", { name: "Results" }));
    expect(screen.getByRole("region", { name: "Results" })).toBeDefined();
  });
});

describe("audit 3f L4: the error underline", () => {
  test("counts characters as the engine does, so an emoji before the error is one", () => {
    const marked = (query: string, position: number, length: number) =>
      show(
        <ErrorSpan query={query} span={{ position, length }} />,
      ).container.querySelector("mark")?.textContent;
    expect(marked("🙂 (", 3, 1)).toBe("("); // the engine's position 3: the parenthesis, not the space before it
    expect(marked("🙂🙂 [status", 4, 7)).toBe("[status");
    expect(marked("a OR", 3, 2)).toBe("OR");
  });
});

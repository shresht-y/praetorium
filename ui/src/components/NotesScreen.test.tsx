// The Notes screen (Task 3e, increment 2): the folder tree, the open note, the Read / Edit switch, who is editing it,
// and keeping up with the vault (a write, a rename, a deletion, a new note).
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test, vi } from "vitest";
import type { VaultGraph } from "../api.ts";
import { REFETCH_DEBOUNCE_MS } from "../graph/refresh.ts";
import { currentNote, openNote, resetCurrentNote } from "../notes/current.ts";
import { agentProfile, fakeEngine, renderedNote } from "../test/fakeEngine.ts";
import { media } from "../test/setup.ts";
import { event, show, stream } from "../test/stream.tsx";
import { OPEN_AFTER_MS, previewPlace } from "./NoteBody.tsx";
import { writersOf } from "./NoteProperties.tsx";
import { NotesScreen } from "./NotesScreen.tsx";

const note = (path: string) => ({
  path,
  id: null,
  title: path.replace(/^.*\//, "").replace(/\.md$/, ""),
  type: null,
  status: null,
  active: true,
  tokens: 10,
  updated: null,
  tags: [],
  aliases: [],
});

const VAULT: VaultGraph = {
  nodes: [
    note("Home.md"),
    note("20-Reference/Patterns/Retry backoff.md"),
    note("20-Reference/Overview.md"),
    note("00-Inbox/Idea.md"),
    { path: null, target: "Someday" },
  ],
  edges: [],
};

function vault() {
  const engine = fakeEngine(true);
  engine.graph = VAULT;
  engine.notes["Home.md"] = renderedNote("Home.md", "# Home\n\nThe catalog.\n");
  engine.notes["20-Reference/Patterns/Retry backoff.md"] = renderedNote(
    "20-Reference/Patterns/Retry backoff.md",
    "# Retry backoff\n\nWait longer each time.\n",
  );
  return engine;
}

/** The hover preview showing `title`: drawn outside the note, with no role (audit 3e L10). */
function previewOf(title: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(
    `.hover-preview[data-preview="${title}"]`,
  );
  if (found === null) throw new Error(`No preview of ${title}`);
  return found;
}

const findPreview = (title: string): Promise<HTMLElement> =>
  waitFor(() => previewOf(title));

function openAt(path: string): void {
  history.replaceState(
    null,
    "",
    `/app/notes/${path.split("/").map(encodeURIComponent).join("/")}`,
  );
  resetCurrentNote();
}

describe("the Notes screen", () => {
  test("the tree lists the vault's folders and notes; a click opens a note", async () => {
    const engine = vault();
    const user = userEvent.setup();
    show(<NotesScreen />);
    const tree = await screen.findByRole("list", { name: "Vault folders" });
    const top = [...tree.children].map((item) => item.textContent);
    expect(top).toEqual(["00-Inbox", "20-Reference", "Home"]); // folders first; no unresolved targets
    expect(screen.getByText("Pick a note in the tree.")).toBeDefined();

    const folder = within(tree).getByRole("button", { name: "20-Reference" });
    expect(folder.getAttribute("aria-expanded")).toBe("false");
    await user.click(folder);
    await user.click(within(tree).getByRole("button", { name: "Patterns" }));
    await user.click(
      within(tree).getByRole("button", { name: "Retry backoff" }),
    );

    expect(location.pathname).toBe(
      "/app/notes/20-Reference/Patterns/Retry%20backoff.md",
    );
    expect(currentNote()).toBe("20-Reference/Patterns/Retry backoff.md");
    expect(await screen.findByText(/Wait longer each time/)).toBeDefined();
    // the file name as the title, then the note's own text: its "# Retry backoff" too, as Obsidian shows both
    expect(
      screen
        .getAllByRole("heading", { level: 1, name: "Retry backoff" })
        .map((h) => h.id),
    ).toEqual(["note-title", ""]);
    expect(
      within(tree)
        .getByRole("button", { name: "Retry backoff" })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(engine.calls).toContain(
      "GET /notes?path=20-Reference%2FPatterns%2FRetry+backoff.md&tier=full&render=1",
    );

    // Read, and Edit not until the editor (Phase 5)
    const mode = screen.getByRole("group", { name: "Mode" });
    expect(
      within(mode)
        .getByRole("button", { name: "Read" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(within(mode).getByRole("button", { name: "Edit" })).toHaveProperty(
      "disabled",
      true,
    );

    await user.click(
      within(tree).getByRole("button", { name: "20-Reference" }),
    ); // a folder closes
    expect(within(tree).queryByRole("button", { name: "Patterns" })).toBeNull();
  });

  test("a note opened by its URL opens its folders and says who is editing it, until the lease ends", async () => {
    const engine = vault();
    engine.leases["20-Reference/Patterns/Retry backoff.md"] = {
      leases: [
        {
          lease: "l1",
          note: "20-Reference/Patterns/Retry backoff.md",
          scope: "20-Reference/Patterns/Retry backoff.md",
          section: null,
          block: null,
          agent: "Finch",
          role: "dev",
          session: "s",
          since: "2026-12-10T14:02:00Z",
          expires: "2026-12-10T14:12:00Z",
        },
      ],
      waiting: [],
    };
    openAt("20-Reference/Patterns/Retry backoff.md");
    const { events } = show(<NotesScreen />);
    const tree = await screen.findByRole("list", { name: "Vault folders" });
    expect(
      within(tree)
        .getByRole("button", { name: "Retry backoff" })
        .getAttribute("aria-current"),
    ).toBe("page");
    const editing = await screen.findByRole("list", { name: "Being edited" });
    expect(editing.textContent).toMatch(/^Being edited by Finch since /);

    engine.leases["20-Reference/Patterns/Retry backoff.md"] = {
      leases: [],
      waiting: [],
    };
    events.push(
      event("Finch", "release", "20-Reference/Patterns/Retry backoff.md"),
    );
    await waitFor(() => {
      expect(screen.queryByRole("list", { name: "Being edited" })).toBeNull();
    });
  });

  test("a write reads the note again; a rename follows it; a deletion says so", async () => {
    const engine = vault();
    openAt("Home.md");
    const { events } = show(<NotesScreen />);
    expect(await screen.findByText(/The catalog/)).toBeDefined();

    engine.notes["Home.md"] = renderedNote(
      "Home.md",
      "# Home\n\nThe catalog, with more.\n",
    );
    events.push(event("Finch", "append", "Home.md"));
    expect(await screen.findByText(/with more/)).toBeDefined();

    engine.notes["Index.md"] = renderedNote(
      "Index.md",
      "# Index\n\nRenamed.\n",
    );
    events.push(
      event("Finch", "rename", "Index.md", { renamed_from: "Home.md" }),
    );
    await waitFor(() => {
      expect(currentNote()).toBe("Index.md");
    });
    expect(location.pathname).toBe("/app/notes/Index.md");
    expect(await screen.findByText(/Renamed/)).toBeDefined();

    events.push(
      event("external", "external_change", "Index.md", {
        hash: null,
        deleted: true,
        source: "watcher",
      }),
    );
    const gone = await screen.findByRole("alert");
    expect(gone.textContent).toMatch(/isn't in the vault any more/);
    await userEvent.click(
      within(gone).getByRole("button", { name: "Close it" }),
    );
    expect(currentNote()).toBeNull();
    expect(screen.getByText("Pick a note in the tree.")).toBeDefined();
  });

  test("audit 3e M2: links follow changes elsewhere: a rename that rewrote them, a note created for one, a note deleted", async () => {
    const engine = vault();
    const reads = () =>
      engine.calls.filter((call) => call.startsWith("GET /notes?path=Home.md"))
        .length;
    engine.notes["Home.md"] = renderedNote(
      "Home.md",
      "See [[Old]], [[Someday]] and [[Idea]].\n",
      {
        Old: "Old.md",
        Someday: null,
        Idea: "00-Inbox/Idea.md",
      },
    );
    openAt("Home.md");
    const { events } = show(<NotesScreen />);
    const note = await screen.findByRole("article", { name: "Home" });
    await within(note).findByRole("link", { name: "Old" });
    const settle = { timeout: REFETCH_DEBOUNCE_MS + 2_000 };

    // a rename rewrites Home's link: one event, naming the renamed note, with Home in `rewritten`
    engine.notes["Home.md"] = renderedNote(
      "Home.md",
      "See [[New]], [[Someday]] and [[Idea]].\n",
      {
        New: "New.md",
        Someday: null,
        Idea: "00-Inbox/Idea.md",
      },
    );
    const before = reads();
    events.push(
      event("Finch", "rename", "New.md", {
        renamed_from: "Old.md",
        rewritten: ["Home.md"],
      }),
    );
    const renamed = await within(note).findByRole("link", { name: "New" }); // at once: Home itself was written
    expect(renamed.getAttribute("href")).toBe("/app/notes/New.md");
    expect(reads()).toBe(before + 1);

    // a note created for a link that led nowhere: the link comes alive once writes pause
    engine.notes["Home.md"] = renderedNote(
      "Home.md",
      "See [[New]], [[Someday]] and [[Idea]].\n",
      {
        New: "New.md",
        Someday: "Someday.md",
        Idea: "00-Inbox/Idea.md",
      },
    );
    events.push(event("Finch", "create", "Someday.md"));
    await waitFor(() => {
      expect(
        within(note)
          .getByRole("link", { name: "Someday" })
          .getAttribute("href"),
      ).toBe("/app/notes/Someday.md");
    }, settle);

    // a linked note deleted outside Praetorium: the link goes back to leading nowhere
    engine.notes["Home.md"] = renderedNote(
      "Home.md",
      "See [[New]], [[Someday]] and [[Idea]].\n",
      {
        New: "New.md",
        Someday: "Someday.md",
        Idea: null,
      },
    );
    events.push(
      event("external", "external_change", "00-Inbox/Idea.md", {
        hash: null,
        deleted: true,
        source: "watcher",
      }),
    );
    await waitFor(() => {
      expect(within(note).queryByRole("link", { name: "Idea" })).toBeNull();
    }, settle);
    expect(within(note).getByText("Idea").getAttribute("title")).toBe(
      "Not written yet",
    );
  });

  test("audit 3e M2: an embed follows the vault too: a note created for it fills it in", async () => {
    const engine = vault();
    engine.notes["Home.md"] = renderedNote("Home.md", "![[Someday]]\n", {
      Someday: null,
    });
    openAt("Home.md");
    const { events } = show(<NotesScreen />);
    const note = await screen.findByRole("article", { name: "Home" });
    await waitFor(() => {
      expect(note.querySelector(".embed.is-unresolved")).not.toBeNull();
    });
    engine.notes["Home.md"] = renderedNote("Home.md", "![[Someday]]\n", {
      Someday: "Someday.md",
    });
    engine.notes["Someday.md"] = renderedNote(
      "Someday.md",
      "Written at last.\n",
    );
    events.push(event("Finch", "create", "Someday.md"));
    expect(
      await within(note).findByText(
        "Written at last.",
        {},
        { timeout: REFETCH_DEBOUNCE_MS + 2_000 },
      ),
    ).toBeDefined();
  });

  test("audit 3e M3: a write to the note keeps its embeds in place, unread again, and what the reader opened or wrapped", async () => {
    const engine = vault();
    const reads = (path: string) =>
      engine.calls.filter((call) =>
        call.startsWith(`GET /notes?path=${encodeURIComponent(path)}`),
      ).length;
    const text = (extra: string) =>
      `![[Inner]]\n\n> [!tip]- Folded\n> Hidden at first.\n\n\`\`\`text\nsome long line\n\`\`\`\n\n${extra}\n`;
    engine.notes["Home.md"] = renderedNote("Home.md", text("First."), {
      Inner: "Inner.md",
    });
    engine.notes["Inner.md"] = renderedNote(
      "Inner.md",
      "Embedded words.\n\n> [!note]- Inside\n> Deep.\n",
    );
    openAt("Home.md");
    const user = userEvent.setup();
    const { events } = show(<NotesScreen />);
    const note = await screen.findByRole("article", { name: "Home" });
    await within(note).findByText("Embedded words.");
    expect(reads("Inner.md")).toBe(1);
    const inside = () => within(note).getByText("Inside").closest("details");
    await user.click(within(note).getByText("Inside")); // a callout in the embedded note
    expect(inside()?.open).toBe(true);

    const folded = () => within(note).getByText("Folded").closest("details");
    expect(folded()?.open).toBe(false);
    await user.click(within(note).getByText("Folded"));
    expect(folded()?.open).toBe(true);
    await user.click(within(note).getByRole("button", { name: "Wrap" }));
    expect(
      note.querySelector(".code-block")?.classList.contains("is-wrapped"),
    ).toBe(true);

    let blank = false; // whether the page was ever without the embedded words
    const watch = new MutationObserver(() => {
      if (!note.textContent.includes("Embedded words.")) blank = true;
    });
    watch.observe(note, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    engine.notes["Home.md"] = renderedNote(
      "Home.md",
      text("First. Then more."),
      { Inner: "Inner.md" },
    );
    events.push(event("Finch", "append", "Home.md"));
    await within(note).findByText("First. Then more.");
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    watch.disconnect();

    expect(blank).toBe(false);
    expect(within(note).getByText("Embedded words.")).toBeDefined();
    expect(reads("Inner.md")).toBe(1); // it didn't change: not read again
    expect(folded()?.open).toBe(true);
    expect(inside()?.open).toBe(true); // and the embed's own, though the embed was drawn afresh
    const block = note.querySelector(".code-block");
    expect(block?.classList.contains("is-wrapped")).toBe(true);
    expect(
      block
        ?.querySelector('[data-action="wrap"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");

    engine.notes["Inner.md"] = renderedNote(
      "Inner.md",
      "Embedded words, revised.\n",
    );
    events.push(event("Finch", "append", "Inner.md"));
    expect(
      await within(note).findByText("Embedded words, revised."),
    ).toBeDefined(); // its own change still reads it
    expect(reads("Inner.md")).toBe(2);
  });

  test("audit 3e M3: the reader's folds belong to the note: another note opened doesn't take them", async () => {
    const engine = vault();
    const callout = "> [!tip]- Folded\n> Hidden at first.\n";
    engine.notes["Home.md"] = renderedNote("Home.md", callout);
    engine.notes["20-Reference/Overview.md"] = renderedNote(
      "20-Reference/Overview.md",
      callout,
    );
    openAt("Home.md");
    const user = userEvent.setup();
    show(<NotesScreen />);
    const note = await screen.findByRole("article", { name: "Home" });
    await user.click(await within(note).findByText("Folded"));
    expect(
      note.querySelector<HTMLDetailsElement>("details.callout")?.open,
    ).toBe(true);
    act(() => {
      openNote("20-Reference/Overview.md");
    });
    const other = await screen.findByRole("article", { name: "Overview" });
    await waitFor(() => {
      expect(
        other.querySelector<HTMLDetailsElement>("details.callout")?.open,
      ).toBe(false);
    });
  });

  test("a note missing from the vault (an old link, a stale remembered note) says so", async () => {
    vault();
    openAt("Gone.md");
    show(<NotesScreen />);
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /isn't in the vault any more/,
    );
  });

  test("a new note joins the tree a moment after the write", async () => {
    const engine = vault();
    const { events } = show(<NotesScreen />);
    const tree = await screen.findByRole("list", { name: "Vault folders" });
    engine.graph = { ...VAULT, nodes: [...VAULT.nodes, note("Later.md")] };
    events.push(event("Finch", "create", "Later.md"));
    await waitFor(
      () => {
        expect(
          within(tree).getByRole("button", { name: "Later" }),
        ).toBeDefined();
      },
      { timeout: REFETCH_DEBOUNCE_MS + 2_000 },
    );
  });

  test("on a phone: the note fills the screen, and the folders come over it", async () => {
    media.phone = true;
    vault();
    openAt("Home.md");
    const user = userEvent.setup();
    show(<NotesScreen />);
    expect(await screen.findByText(/The catalog/)).toBeDefined();
    expect(screen.queryByRole("list", { name: "Vault folders" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show the folders" }));
    const tree = await screen.findByRole("list", { name: "Vault folders" });
    expect(screen.queryByText(/The catalog/)).toBeNull();
    await user.click(
      within(tree).getByRole("button", { name: "20-Reference" }),
    );
    await user.click(within(tree).getByRole("button", { name: "Overview" }));
    expect(currentNote()).toBe("20-Reference/Overview.md");
    expect(screen.queryByRole("list", { name: "Vault folders" })).toBeNull(); // back to the note
  });

  test("links: to another note at a heading, to a heading here, to a footnote; a new-tab click is the browser's", async () => {
    const engine = vault();
    engine.notes["Home.md"] = renderedNote(
      "Home.md",
      "# Home\n\nSee [[Retry backoff#Why]], [[#Later]], [[Someday]] and a claim.[^1]\n\n## Later\nBelow.\n\n[^1]: The note.\n",
      {
        "Retry backoff": "20-Reference/Patterns/Retry backoff.md",
        "": "Home.md",
        Someday: null,
      },
    );
    engine.notes["20-Reference/Patterns/Retry backoff.md"] = renderedNote(
      "20-Reference/Patterns/Retry backoff.md",
      "# Retry backoff\n\n## Why\nBecause.\n",
    );
    const scrolled: string[] = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (
      this: Element,
    ) {
      scrolled.push(this.textContent);
    });
    openAt("Home.md");
    const user = userEvent.setup();
    show(<NotesScreen />);
    const body = await screen.findByText(/See/);

    // a heading in this note: the URL names it, and the view goes there
    await user.click(within(body).getByRole("link", { name: "Later" }));
    expect(location.hash).toBe("#Later");
    expect(currentNote()).toBe("Home.md");
    expect(scrolled.at(-1)).toBe("Later");

    // a footnote: scrolled to, the URL stays the note's
    await user.click(within(body).getByRole("link", { name: "[1]" }));
    expect(location.hash).toBe("#Later");
    expect(scrolled.at(-1)).toContain("The note.");

    // not written yet: no link
    expect(within(body).getByText("Someday").tagName).toBe("SPAN");

    // a ctrl-click is left to the browser (a new tab): nothing opens here
    const other = within(body).getByRole("link", {
      name: "Retry backoff > Why",
    });
    expect(other.getAttribute("href")).toBe(
      "/app/notes/20-Reference/Patterns/Retry%20backoff.md#Why",
    );
    other.addEventListener(
      "click",
      (event) => {
        event.preventDefault(); // jsdom would follow it
      },
      { once: true },
    );
    await user.keyboard("{Control>}");
    await user.click(other);
    await user.keyboard("{/Control}");
    expect(currentNote()).toBe("Home.md");

    // another note, at its heading
    await user.click(other);
    expect(currentNote()).toBe("20-Reference/Patterns/Retry backoff.md");
    expect(location.pathname + location.hash).toBe(
      "/app/notes/20-Reference/Patterns/Retry%20backoff.md#Why",
    );
    expect(await screen.findByText("Because.")).toBeDefined();
    await waitFor(() => {
      expect(scrolled.at(-1)).toBe("Why");
    });
  });

  test("embeds: a note, a section and a block in place, kept current; a note inside itself once; past five deep, a link", async () => {
    const engine = vault();
    const levels = Object.fromEntries(
      Array.from({ length: 7 }, (_, i) => [
        `L${String(i + 1)}`,
        `L${String(i + 1)}.md`,
      ]),
    );
    engine.notes["Home.md"] = renderedNote(
      "Home.md",
      "# Home\n\n![[Part]]\n\n![[Part#Two]]\n\n![[Part#^b]]\n\n![[Part#Three]]\n\n![[Home]]\n\n![[L1]]\n",
      { Part: "Part.md", Home: "Home.md", L1: "L1.md" },
    );
    engine.notes["Part.md"] = renderedNote(
      "Part.md",
      "## One\nFirst part.\n\n## Two\nSecond part. ^b\n",
    );
    for (let i = 1; i <= 7; i += 1) {
      const next = `L${String(i + 1)}`;
      engine.notes[`L${String(i)}.md`] = renderedNote(
        `L${String(i)}.md`,
        `Level ${String(i)}\n\n![[${next}]]\n`,
        {
          [next]: levels[next] ?? null,
        },
      );
    }
    openAt("Home.md");
    const { events } = show(<NotesScreen />);

    // the whole note, the section Two and the block ^b: "Second part." three times; "First part." once
    await waitFor(() => {
      expect(screen.getAllByText("Second part.")).toHaveLength(3);
    });
    expect(screen.getAllByText("First part.")).toHaveLength(1);
    expect(screen.getByText("Part has no heading Three.")).toBeDefined();
    expect(
      screen.getByText("Home embeds itself here; it's shown once."),
    ).toBeDefined();

    // five deep, then the sixth stays a link
    expect(await screen.findByText("Level 5")).toBeDefined();
    expect(screen.queryByText("Level 6")).toBeNull();
    expect(screen.getByRole("link", { name: "L6" }).getAttribute("href")).toBe(
      "/app/notes/L6.md",
    );

    // an embedded note that changes is read again
    engine.notes["Part.md"] = renderedNote(
      "Part.md",
      "## One\nFirst part, rewritten.\n\n## Two\nSecond part. ^b\n",
    );
    events.push(event("Finch", "append", "Part.md"));
    expect(await screen.findByText("First part, rewritten.")).toBeDefined();

    // its header opens it
    const user = userEvent.setup();
    const [open] = screen.getAllByRole("link", { name: "Part" });
    if (open === undefined) throw new Error("no link to Part");
    await user.click(open);
    expect(currentNote()).toBe("Part.md");
  });

  test("code blocks: Wrap toggles, Copy copies the code without its line numbers", async () => {
    const engine = vault();
    engine.notes["Home.md"] = renderedNote(
      "Home.md",
      "```python\nprint('hi')\nx = 1\n```\n",
    );
    openAt("Home.md");
    const user = userEvent.setup(); // with a clipboard of its own
    show(<NotesScreen />);
    const wrap = await screen.findByRole("button", { name: "Wrap" });
    expect(wrap.getAttribute("aria-pressed")).toBe("false");
    await user.click(wrap);
    expect(wrap.getAttribute("aria-pressed")).toBe("true");
    expect(wrap.closest(".code-block")?.classList.contains("is-wrapped")).toBe(
      true,
    );
    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeDefined();
    // audit 3e L10: and a screen reader hears it
    expect(
      document.querySelector(".note-announce[role='status']")?.textContent,
    ).toBe("Code copied");
    expect(await navigator.clipboard.readText()).toBe("print('hi')\nx = 1");
    expect(currentNote()).toBe("Home.md");
  });

  test("properties: the frontmatter as written, links resolved, tags as tags; then who wrote the note", async () => {
    const engine = vault();
    engine.notes["Home.md"] = {
      ...renderedNote("Home.md", "---\ntype: hub\n---\n# Home\n", {
        "Retry backoff": "20-Reference/Patterns/Retry backoff.md",
      }),
      properties: {
        type: "hub",
        related: ["[[Retry backoff]]", "plain"],
        tags: ["catalog", "#start"],
        summary: "",
      },
    };
    engine.versions["Home.md"] = [
      {
        seq: 9,
        ts: "2026-12-11T10:00:00Z",
        op: "append",
        hash: "c",
        parent: "b",
        agent: "Finch",
        role: "scribe",
        session: "s",
        review: false,
        path: "Home.md",
      },
      {
        seq: 5,
        ts: "2026-12-10T10:00:00Z",
        op: "write",
        hash: "b",
        parent: "a",
        agent: "Wren",
        role: null,
        session: "s",
        review: false,
        path: "Home.md",
      },
      {
        seq: 2,
        ts: "2026-12-09T10:00:00Z",
        op: "write",
        hash: "a",
        parent: null,
        agent: "Finch",
        role: "scribe",
        session: "s",
        review: false,
        path: "Home.md",
      },
    ];
    const feed = stream();
    feed.profiles([agentProfile("Finch", { title: "The scribe" })]);
    openAt("Home.md");
    const user = userEvent.setup();
    show(<NotesScreen />, feed);
    const properties = await screen.findByRole("region", {
      name: "Properties",
    });
    const value = (name: string) =>
      within(properties).getByText(name).nextElementSibling;
    expect(value("type")?.textContent).toBe("hub");
    expect(value("tags")?.querySelectorAll(".tag").length).toBe(2);
    expect(value("tags")?.textContent).toBe("#catalog#start");
    expect(value("summary")?.textContent).toBe("Empty");
    const related = within(value("related") as HTMLElement).getByRole("link", {
      name: "Retry backoff",
    });

    const writers = await within(properties).findByRole("list", {
      name: "Written by",
    });
    expect(
      within(writers)
        .getAllByRole("img")
        .map((img) => img.getAttribute("aria-label")),
    ).toEqual(["Finch, The scribe", "Wren"]);
    expect(within(properties).getByText(/^last by Finch,/)).toBeDefined();

    await user.click(related);
    expect(currentNote()).toBe("20-Reference/Patterns/Retry backoff.md");
  });

  test("Task 3i: a source shows its kind, date and link above its properties; its backlinks are the bullets citing it", async () => {
    const path = "Sources/2026-12-16 LLM Wiki.md";
    const engine = vault();
    engine.graph = { ...VAULT, nodes: [...VAULT.nodes, note(path)] };
    engine.notes[path] = {
      ...renderedNote(
        path,
        "# LLM Wiki\n\nThree layers: sources, the wiki and a schema.\n",
      ),
      properties: {
        type: "source",
        kind: "paper",
        retrieved: "2026-12-16",
        url: "https://example.com/llm-wiki",
        summary: "An idea file for LLM-kept wikis.",
      },
    };
    engine.backlinks[path] = {
      linked: [
        {
          note: "20-Reference/Overview.md",
          line: 9,
          kind: "wikilink",
          embed: false,
          heading: null,
          block: null,
          text: "- 2026-12-16: wikis die of upkeep. Source: [[2026-12-16 LLM Wiki]] ^b-1a2b",
        },
      ],
      unlinked: [],
    };
    openAt(path);
    const user = userEvent.setup();
    show(<NotesScreen />);
    const card = await screen.findByRole("region", { name: "Source" });
    expect(card.querySelector(".source-kind")?.textContent).toBe("Paper");
    expect(
      within(card).getByRole("link", { name: "https://example.com/llm-wiki" }),
    ).toBeDefined();
    const properties = screen.getByRole("region", { name: "Properties" });
    expect(
      card.compareDocumentPosition(properties) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy(); // the card first, then the properties as written

    const side = await screen.findByRole("complementary", {
      name: "About this note",
    });
    await waitFor(() => {
      expect(
        within(side).getByRole("heading", { name: /Backlinks/ }).textContent,
      ).toBe("Backlinks 1");
    });
    const citing = within(side).getByRole("link", {
      name: /wikis die of upkeep\. Source:/,
    });
    await user.click(citing);
    expect(currentNote()).toBe("20-Reference/Overview.md");
  });

  test("the outline: each heading and its cost; a click goes to it", async () => {
    const engine = vault();
    engine.notes["Home.md"] = {
      ...renderedNote(
        "Home.md",
        "# Home\n\n## Notes\nA.\n\n## Other\n\n### Notes\nB.\n",
      ),
      tokens: 1240,
      outline: [
        { heading: "Home", level: 1, line: 1, tokens: 1240 },
        { heading: "Notes", level: 2, line: 3, tokens: 20 },
        { heading: "Other", level: 2, line: 6, tokens: 40 },
        { heading: "Notes", level: 3, line: 8, tokens: 18 },
      ],
    };
    const scrolled: Element[] = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (
      this: Element,
    ) {
      scrolled.push(this);
    });
    openAt("Home.md");
    const user = userEvent.setup();
    show(<NotesScreen />);
    const side = await screen.findByRole("complementary", {
      name: "About this note",
    });
    expect(
      within(side).getByRole("heading", { name: /Outline/ }).textContent,
    ).toBe("Outline 1.2k tokens");
    const entries = within(side).getAllByRole("button", {
      name: /Notes|Other|Home/,
    });
    expect(entries.map((b) => b.textContent)).toEqual([
      "Home1.2k",
      "Notes20",
      "Other40",
      "Notes18",
    ]);
    const length = history.length;
    await user.click(entries[3] as HTMLElement);
    expect(location.hash).toBe("#Home%23Other%23Notes");
    expect(history.length).toBe(length); // in place: no step in history
    const target = scrolled.at(-1);
    expect(target?.textContent).toBe("Notes");
    expect(target?.previousElementSibling?.textContent).toBe("Other"); // the second Notes, under Other
  });

  test("a first heading that repeats the note's title is hidden (owner decision 2026-12-13); a jump to it goes to the title", async () => {
    const engine = vault();
    engine.notes["Home.md"] = renderedNote(
      "Home.md",
      "# Home\n\nThe catalog.\n\n## Part\n![[Retry backoff]]\n\n# Home\n",
      { "Retry backoff": "20-Reference/Patterns/Retry backoff.md" },
    );
    engine.notes["00-Inbox/Idea.md"] = renderedNote(
      "00-Inbox/Idea.md",
      "Intro first.\n\n# Idea\n",
    );
    engine.notes["20-Reference/Overview.md"] = renderedNote(
      "20-Reference/Overview.md",
      "# Overview of it\n",
    );
    const scrolled: Element[] = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (
      this: Element,
    ) {
      scrolled.push(this);
    });
    openAt("Home.md");
    show(<NotesScreen />);
    await screen.findByText("Wait longer each time."); // the embed is in
    const body = document.querySelector(".note-body .markdown") as HTMLElement;
    const hidden = [...body.querySelectorAll("h1.is-repeated-title")];
    expect(hidden).toHaveLength(1); // the first one only: not the embed's own first heading, nor a later # Home
    expect(hidden[0]).toBe(
      body.querySelector(".markdown-part")?.firstElementChild,
    );
    expect(
      body
        .querySelector(".embed-content h1")
        ?.classList.contains("is-repeated-title"),
    ).toBe(false);

    act(() => {
      openNote("Home.md", { anchor: "Home" });
    });
    await waitFor(() => {
      expect(scrolled.at(-1)?.id).toBe("note-title"); // the title the reader shows, not the hidden heading
    });

    for (const [path, heading] of [
      ["00-Inbox/Idea.md", "Idea"],
      ["20-Reference/Overview.md", "Overview of it"],
    ] as const) {
      act(() => {
        openNote(path);
      });
      const first = await screen.findByText(heading, {
        selector: ".markdown h1",
      });
      expect(first.classList.contains("is-repeated-title")).toBe(false); // not first in the note, or not the title
    }
  });

  test("backlinks by note, with their context; unlinked mentions when asked", async () => {
    const engine = vault();
    engine.backlinks["Home.md"] = {
      linked: [
        {
          note: "00-Inbox/Idea.md",
          line: 3,
          kind: "wikilink",
          embed: false,
          heading: null,
          block: null,
          text: "- see [[Home|the catalog]] ^x",
        },
        {
          note: "00-Inbox/Idea.md",
          line: 7,
          kind: "wikilink",
          embed: true,
          heading: null,
          block: null,
          text: "![[Home]]",
        },
        {
          note: "20-Reference/Overview.md",
          line: 2,
          kind: "wikilink",
          embed: false,
          heading: null,
          block: null,
          text: "Back to [[Home]].",
        },
      ],
      unlinked: [
        {
          note: "20-Reference/Patterns/Retry backoff.md",
          line: 4,
          text: "Not on the Home page yet.",
        },
      ],
    };
    openAt("Home.md");
    const user = userEvent.setup();
    show(<NotesScreen />);
    const side = await screen.findByRole("complementary", {
      name: "About this note",
    });
    await waitFor(() => {
      expect(
        within(side).getByRole("heading", { name: /Backlinks/ }).textContent,
      ).toBe("Backlinks 2");
    });
    const idea = within(side).getByRole("link", { name: "Idea" }).closest("li");
    expect(
      within(idea as HTMLElement)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["Idea", "see the catalog", "Home"]);
    expect(idea?.textContent).toContain("00-Inbox");
    expect(engine.calls.filter((c) => c.includes("unlinked"))).toEqual([]);

    await user.click(within(side).getByText("Unlinked mentions"));
    expect(
      await within(side).findByRole("link", {
        name: "Not on the Home page yet.",
      }),
    ).toBeDefined();
    expect(engine.calls).toContain("GET /notes/Home.md/backlinks?unlinked=1");

    await user.click(within(side).getByRole("link", { name: "Back to Home." }));
    expect(currentNote()).toBe("20-Reference/Overview.md");
  });

  test("hover previews: a link shows its note after a moment, stays while the pointer is on it, Escape closes it", async () => {
    const engine = vault();
    engine.notes["Home.md"] = renderedNote(
      "Home.md",
      "# Home\n\nSee [[Retry backoff]] and [[Idea]].\n",
      {
        "Retry backoff": "20-Reference/Patterns/Retry backoff.md",
        Idea: "00-Inbox/Idea.md",
      },
    );
    engine.notes["00-Inbox/Idea.md"] = renderedNote(
      "00-Inbox/Idea.md",
      "An idea, with [[Home]].\n",
      {
        Home: "Home.md",
      },
    );
    engine.notes["20-Reference/Patterns/Retry backoff.md"] = {
      ...renderedNote(
        "20-Reference/Patterns/Retry backoff.md",
        "# Retry backoff\n\nWait longer each time.\n",
      ),
      properties: { summary: "How long to wait between tries." },
    };
    openAt("Home.md");
    const user = userEvent.setup();
    show(<NotesScreen />);
    const note = await screen.findByRole("article", { name: "Home" }); // the previews are drawn outside it
    const link = await within(note).findByRole("link", {
      name: "Retry backoff",
    });
    await user.hover(link);
    const preview = await findPreview("Retry backoff");
    expect(
      await within(preview).findByText("Wait longer each time."),
    ).toBeDefined();
    // the summary first, then the note (or the section the link names)
    expect(preview.querySelector(".preview-summary")?.textContent).toBe(
      "How long to wait between tries.",
    );
    expect(
      preview.querySelector(".preview-summary + .embed-body"),
    ).not.toBeNull();
    await user.hover(preview); // on its way into the preview, it stays
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(previewOf("Retry backoff")).toBeDefined();
    await user.keyboard("{Escape}");
    expect(document.querySelector(".hover-preview")).toBeNull();

    // a link in a preview opens its note, and the preview goes
    await user.hover(within(note).getByRole("link", { name: "Idea" }));
    const idea = await findPreview("Idea");
    await user.click(await within(idea).findByRole("link", { name: "Home" }));
    expect(currentNote()).toBe("Home.md");
    expect(document.querySelector(".hover-preview")).toBeNull();

    // the pointer leaves: it goes
    await user.hover(within(note).getByRole("link", { name: "Retry backoff" }));
    await findPreview("Retry backoff");
    await user.unhover(
      within(note).getByRole("link", { name: "Retry backoff" }),
    );
    await waitFor(() => {
      expect(document.querySelector(".hover-preview")).toBeNull();
    });
  });

  test("audit 3e L12: a preview waits for the pointer to rest; a pointer passing over a link opens none", async () => {
    const engine = vault();
    engine.notes["Home.md"] = renderedNote(
      "Home.md",
      "See [[Retry backoff]].\n",
      {
        "Retry backoff": "20-Reference/Patterns/Retry backoff.md",
      },
    );
    openAt("Home.md");
    const user = userEvent.setup();
    show(<NotesScreen />);
    const link = await screen.findByRole("link", { name: "Retry backoff" });
    const pause = (ms: number) =>
      act(() => new Promise((resolve) => setTimeout(resolve, ms)));

    await user.hover(link); // passing over: out again before the delay
    await pause(OPEN_AFTER_MS / 2);
    await user.unhover(link);
    await pause(OPEN_AFTER_MS + 200);
    expect(document.querySelector(".hover-preview")).toBeNull();

    await user.hover(link); // resting: nothing before the delay, the preview after it
    await pause(OPEN_AFTER_MS - 150);
    expect(document.querySelector(".hover-preview")).toBeNull();
    await findPreview("Retry backoff");
  });

  test("no hover previews on touch", async () => {
    media.hover = false;
    const engine = vault();
    openAt("Home.md");
    engine.notes["Home.md"] = renderedNote(
      "Home.md",
      "See [[Retry backoff]].\n",
      {
        "Retry backoff": "20-Reference/Patterns/Retry backoff.md",
      },
    );
    const user = userEvent.setup();
    show(<NotesScreen />);
    await user.hover(
      await screen.findByRole("link", { name: "Retry backoff" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(document.querySelector(".hover-preview")).toBeNull();
  });

  test("the parts: writers newest first, each once; a preview below its link, or above it, inside the window", () => {
    const v = (agent: string | null, ts: string) => ({
      seq: 1,
      ts,
      op: "write",
      hash: "h",
      parent: null,
      agent,
      role: null,
      session: null,
      review: false,
      path: "A.md",
    });
    expect(
      writersOf([
        v("Finch", "3"),
        v(null, "2"),
        v("Wren", "2"),
        v("Finch", "1"),
      ]).map((w) => [w.agent, w.last]),
    ).toEqual([
      ["Finch", "3"],
      ["Wren", "2"],
    ]);
    const at = (left: number, top: number) => new DOMRect(left, top, 80, 20);
    const viewport = { width: 1200, height: 800 };
    expect(previewPlace(at(100, 100), viewport)).toEqual({
      left: 100,
      top: 126,
    });
    expect(previewPlace(at(1150, 100), viewport)).toEqual({
      left: 752,
      top: 126,
    }); // kept inside on the right
    expect(previewPlace(at(100, 700), viewport)).toEqual({
      left: 100,
      top: 334,
    }); // above: more room there
  });
});

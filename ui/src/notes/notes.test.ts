// The Notes screen's pure parts (Task 3e): the folder tree, the open note and its URL, and what the event stream and
// the leases say about the open note.
import { describe, expect, test, vi } from "vitest";
import type { LeaseHeld } from "../api.ts";
import type { VaultEvent } from "../event.ts";
import { findAnchor, sectionOf } from "./anchor.ts";
import { renderNote } from "./markdown.ts";
import {
  anchorFromLocation,
  closeNote,
  currentNote,
  followLocation,
  NAVIGATE_EVENT,
  NOTE_KEY,
  notePathFromLocation,
  openNote,
  pathForNote,
  resetCurrentNote,
} from "./current.ts";
import { HOLD_MS, holdInView } from "./clicks.ts";
import { bySource, editingNotices, lastName, noteVersions, outlineAnchors, plainText, tokenCount } from "./reader.ts";
import { buildTree, foldersOf, type FolderNode, titleOfPath } from "./tree.ts";

const names = (folder: FolderNode): string[] => folder.children.map((c) => (c.kind === "folder" ? `${c.name}/` : c.name));

describe("the folder tree", () => {
  test("folders first, then notes, by name ignoring case, numbers in numeric order", () => {
    const root = buildTree(
      [
        "zeta.md",
        "Alpha.md",
        "20-Reference/Patterns/Retry backoff.md",
        "20-Reference/Patterns/Circuit breaker.md",
        "20-Reference/Overview.md",
        "3-Logs/day 10.md",
        "3-Logs/day 9.md",
        "00-Inbox/new.md",
        "b/Note.md",
      ].map((path) => ({ path, title: titleOfPath(path) })),
    );
    expect(names(root)).toEqual(["00-Inbox/", "3-Logs/", "20-Reference/", "b/", "Alpha", "zeta"]);
    const reference = root.children[2] as FolderNode;
    expect(reference.path).toBe("20-Reference");
    expect(names(reference)).toEqual(["Patterns/", "Overview"]);
    expect(names(reference.children[0] as FolderNode)).toEqual(["Circuit breaker", "Retry backoff"]);
    expect(names(root.children[1] as FolderNode)).toEqual(["day 9", "day 10"]);
  });

  test("a note's folders, outermost first, and its title", () => {
    expect(foldersOf("A/B/C.md")).toEqual(["A", "A/B"]);
    expect(foldersOf("Top.md")).toEqual([]);
    expect(titleOfPath("Knowledge/SQLite.md")).toBe("SQLite");
    expect(titleOfPath("v1.2 notes.md")).toBe("v1.2 notes");
  });
});

describe("the open note", () => {
  test("its URL names its path, each segment encoded, and reads back", () => {
    for (const path of ["Knowledge/SQLite.md", "Projects/a b/#1 ? 50%.md", "Café/naïve.md"]) {
      const url = pathForNote(path);
      expect(url.startsWith("/app/notes/")).toBe(true);
      expect(notePathFromLocation(url)).toBe(path);
    }
    expect(pathForNote("a b/c.md")).toBe("/app/notes/a%20b/c.md");
    expect(pathForNote(null)).toBe("/app/notes");
    expect(notePathFromLocation("/app/notes")).toBeNull();
    expect(notePathFromLocation("/app/notes/")).toBeNull();
    expect(notePathFromLocation("/app/graph")).toBeNull();
    expect(notePathFromLocation("/app/notes/%E0%A4%A.md")).toBeNull(); // a malformed escape
  });

  test("opening one: a step in history, the shell told, and remembered for the next visit", () => {
    const navigated = vi.fn();
    window.addEventListener(NAVIGATE_EVENT, navigated);
    const steps = history.length;
    openNote("Knowledge/SQLite.md");
    expect(location.pathname).toBe("/app/notes/Knowledge/SQLite.md");
    expect(history.length).toBe(steps + 1);
    expect(currentNote()).toBe("Knowledge/SQLite.md");
    expect(localStorage.getItem(NOTE_KEY)).toBe("Knowledge/SQLite.md");
    expect(navigated).toHaveBeenCalledTimes(1);

    openNote("Tools/SQLite.md", { replace: true }); // a rename followed: no new step
    expect(history.length).toBe(steps + 1);
    expect(location.pathname).toBe("/app/notes/Tools/SQLite.md");
    window.removeEventListener(NAVIGATE_EVENT, navigated);

    history.replaceState(null, "", "/app/graph"); // another screen: the note stays open
    resetCurrentNote();
    expect(currentNote()).toBe("Tools/SQLite.md"); // from storage

    history.replaceState(null, "", "/app/notes/Home.md"); // Back to a notes URL
    followLocation();
    expect(currentNote()).toBe("Home.md");

    closeNote();
    expect(currentNote()).toBeNull();
    expect(location.pathname).toBe("/app/notes");
    expect(localStorage.getItem(NOTE_KEY)).toBeNull();
  });

  test("a notes URL wins over the remembered note", () => {
    localStorage.setItem(NOTE_KEY, "Old.md");
    history.replaceState(null, "", "/app/notes/New.md");
    resetCurrentNote();
    expect(currentNote()).toBe("New.md");
  });
});

let seq = 0;
function ev(kind: string, note: string | null, detail: Record<string, unknown> = {}): VaultEvent {
  seq += 1;
  return { v: 1, seq, ts: "2026-12-10T10:00:00Z", agent: "finch", role: "", session: "s", kind, note, section: null, detail };
}

describe("the open note in the event stream", () => {
  test("a write changes it; a lease only touches it; other notes don't count", () => {
    const write = ev("append", "A.md");
    const lease = ev("lease", "A.md", { scope: "A.md" });
    const other = ev("append", "B.md");
    const read = ev("read", "A.md");
    const events = [read, other, lease, write]; // newest first
    expect(noteVersions(events, "A.md")).toEqual({
      changed: write.seq,
      touched: read.seq,
      renamedTo: null,
      deleted: false,
    });
    expect(noteVersions(events, "C.md")).toEqual({ changed: 0, touched: 0, renamedTo: null, deleted: false });
    expect(noteVersions(events, null).changed).toBe(0);
  });

  test("live re-check: renames one after another lead to the last name; one back to the start leads nowhere", () => {
    const first = ev("rename", "B.md", { renamed_from: "A.md" });
    const second = ev("rename", "Tools/C.md", { renamed_from: "B.md" });
    expect(lastName([second, first], "A.md")).toBe("Tools/C.md");
    expect(lastName([second, first], "B.md")).toBe("Tools/C.md");
    expect(lastName([second, first], "Tools/C.md")).toBeNull();
    expect(lastName([first], "A.md")).toBe("B.md");
    expect(lastName([ev("append", "A.md")], "A.md")).toBeNull();
    const back = ev("rename", "A.md", { renamed_from: "Tools/C.md" });
    expect(lastName([back, second, first], "A.md")).toBeNull(); // it is at its first name again
    expect(lastName([back, second, first], "B.md")).toBe("A.md");
  });

  test("a rename away is followed, unless something newer happened at the old name", () => {
    const rename = ev("rename", "Tools/A.md", { renamed_from: "A.md" });
    expect(noteVersions([rename, ev("append", "A.md")], "A.md").renamedTo).toBe("Tools/A.md");
    const recreated = ev("create", "A.md");
    expect(noteVersions([recreated, rename], "A.md")).toMatchObject({ renamedTo: null, changed: recreated.seq });
    expect(noteVersions([rename], "Tools/A.md")).toMatchObject({ changed: rename.seq, renamedTo: null });
  });

  test("audit 3e M2: a rename or create that rewrote the note's links changes it, though its event names another note", () => {
    const rename = ev("rename", "New.md", { renamed_from: "Old.md", rewritten: ["Host.md", "Other.md"] });
    expect(noteVersions([rename], "Host.md")).toEqual({ changed: rename.seq, touched: rename.seq, renamedTo: null, deleted: false });
    const shared = ev("create", "B/Same.md", { shared_name: true, rewritten: ["Host.md"] });
    expect(noteVersions([shared, rename], "Host.md").changed).toBe(shared.seq);
    expect(noteVersions([rename], "Elsewhere.md").changed).toBe(0);
    expect(noteVersions([ev("rename", "X.md", { renamed_from: "Y.md", rewritten: "Host.md" })], "Host.md").changed).toBe(0); // not a list
  });

  test("deleted outside Praetorium: the newest change is the file going away", () => {
    const gone = ev("external_change", "A.md", { hash: null, deleted: true, source: "watcher" });
    expect(noteVersions([gone], "A.md").deleted).toBe(true);
    const back = ev("external_change", "A.md", { hash: "h2", source: "watcher" });
    expect(noteVersions([back, gone], "A.md").deleted).toBe(false);
  });
});

describe("who is editing it", () => {
  const lease = (fields: Partial<LeaseHeld>): LeaseHeld => ({
    lease: "l1",
    note: "A.md",
    scope: "A.md",
    section: null,
    block: null,
    agent: "Finch",
    role: "dev",
    session: "s",
    since: "2026-12-10T14:02:00Z",
    expires: "2026-12-10T14:12:00Z",
    ...fields,
  });

  test("one line per lease: what it covers, who, since when", () => {
    const [whole, section, block] = editingNotices([
      lease({}),
      lease({ agent: "Iris", section: "Gotchas" }),
      lease({ agent: "Moss", block: "b-1" }),
    ]);
    expect(whole).toMatch(/^Being edited by Finch since \d{1,2}:\d{2}/);
    expect(section).toMatch(/^§ Gotchas is being edited by Iris since /);
    expect(block).toMatch(/^Block \^b-1 is being edited by Moss since /);
    expect(editingNotices([])).toEqual([]);
  });
});

describe("anchors in a rendered note", () => {
  const root = document.createElement("div");
  root.innerHTML = [
    '<h2 data-heading="Alpha">Alpha</h2><h3 data-heading="Notes">Notes</h3>',
    '<h2 data-heading="Beta">Beta</h2><h3 data-heading="Notes">Notes</h3>',
    '<p data-block="Para-1">A block</p>',
  ].join("");
  const [, alphaNotes, , betaNotes] = [...root.querySelectorAll("h2, h3")];

  test("a heading by its text, any letter case; the first when two share it", () => {
    expect(findAnchor(root, "beta")?.textContent).toBe("Beta");
    expect(findAnchor(root, "Notes")).toBe(alphaNotes);
  });

  test("a heading path finds the one under the others, as the engine does", () => {
    expect(findAnchor(root, "Beta#Notes")).toBe(betaNotes);
    expect(findAnchor(root, "Notes#Beta")).toBeNull();
  });

  test("a block by its ID; nothing for what isn't there", () => {
    expect(findAnchor(root, "^para-1")?.textContent).toBe("A block");
    expect(findAnchor(root, "^nope")).toBeNull();
    expect(findAnchor(root, "Gamma")).toBeNull();
    expect(findAnchor(root, "#")).toBeNull();
  });

  test("the URL's hash, decoded", () => {
    expect(anchorFromLocation("#Second%20heading")).toBe("Second heading");
    expect(anchorFromLocation("#%5Eblock")).toBe("^block");
    expect(anchorFromLocation("#")).toBeNull();
    expect(anchorFromLocation("")).toBeNull();
    expect(anchorFromLocation("#%E0%A4")).toBe("%E0%A4"); // malformed: as written
  });
});

describe("the part of a note an embed shows", () => {
  const html = [
    '<h1 data-heading="Top">Top</h1><p>Intro</p>',
    '<h2 data-heading="One">One</h2><p>Under one</p><h3 data-heading="Deeper">Deeper</h3><p>Deeper text</p>',
    '<h2 data-heading="Two">Two</h2><p data-block="para">A block</p>',
    '<ol><li>first</li><li data-block="item">second</li></ol>',
  ].join("");
  const shown = (anchor: string) => {
    const box = document.createElement("div");
    box.innerHTML = sectionOf(html, anchor) ?? "";
    return box;
  };

  test("a heading with its section, to the next heading as high", () => {
    expect(shown("One").textContent.replace(/\n/g, "")).toBe("OneUnder oneDeeperDeeper text");
    expect(shown("Deeper").textContent.replace(/\n/g, "")).toBe("DeeperDeeper text");
    expect(shown("Top").textContent).toContain("A block");
  });

  test("a block; a list item in a list of its own, the same kind", () => {
    expect(shown("^para").innerHTML).toBe('<p data-block="para">A block</p>');
    expect(shown("^item").innerHTML).toBe('<ol><li data-block="item">second</li></ol>');
  });

  test("audit 3e L3: a section or block embed brings the footnotes it refers to, numbered as in the note", () => {
    const note = renderNote(
      "# One\n\nFirst.[^a]\n\n# Two\n\nSecond.[^b] Third.[^c]\n\nA block.[^c] ^here\n\n[^a]: Note a.\n[^b]: Note b.\n[^c]: Note c.\n",
      "N.md",
      {},
    );
    const box = document.createElement("div");
    box.innerHTML = sectionOf(note, "Two") ?? "";
    const items = [...box.querySelectorAll<HTMLLIElement>("section.footnotes li")];
    expect(items.map((li) => li.value)).toEqual([2, 3]); // b and c, not a
    expect(items.map((li) => li.textContent.replaceAll("↩︎", "").trim())).toEqual(["Note b.", "Note c."]);
    expect(box.querySelectorAll("section.footnotes")).toHaveLength(1);
    for (const ref of box.querySelectorAll("sup.footnote-ref a")) {
      expect(box.querySelector(ref.getAttribute("href") ?? "#none")).not.toBeNull(); // each leads to one shown here
    }
    box.innerHTML = sectionOf(note, "^here") ?? "";
    expect([...box.querySelectorAll<HTMLLIElement>("section.footnotes li")].map((li) => li.value)).toEqual([3]);
    box.innerHTML = sectionOf(note, "One") ?? "";
    expect(box.querySelectorAll("section.footnotes li")).toHaveLength(1);
  });

  test("nothing for what isn't there", () => {
    expect(sectionOf(html, "Three")).toBeNull();
    expect(sectionOf(html, "^nope")).toBeNull();
  });

  test("a note's own headings, not those of a note embedded in it", () => {
    const root = document.createElement("div");
    root.innerHTML =
      '<span class="embed-content"><h2 data-heading="Shared">Shared</h2><p data-block="b">x</p></span><h2 data-heading="Shared">Shared</h2><p data-block="b">y</p>';
    expect(findAnchor(root, "Shared")).toBe(root.children[1]);
    expect(findAnchor(root, "^b")?.textContent).toBe("y");
  });
});

describe("the right column's parts", () => {
  test("a backlink's context as plain words", () => {
    expect(plainText("- [ ] see [[SQLite#Gotchas|the gotchas]] and **bold** ^abc")).toBe("see the gotchas and bold");
    expect(plainText("> [[Folder/Note#Heading#^id]] and [a link](x.md) ==here== %%hidden%%")).toBe(
      "Folder/Note > Heading > ^id and a link here",
    );
    expect(plainText("## A heading\n1. first line\nsecond line")).toBe("A heading first line second line");
  });

  test("token counts", () => {
    expect([0, 320, 999, 1000, 1240, 9950, 14_400].map(tokenCount)).toEqual(["0", "320", "999", "1k", "1.2k", "9.9k", "14k"]);
  });

  test("each outline entry's anchor names the headings above it", () => {
    const outline = [
      { heading: "Top", level: 1 },
      { heading: "Notes", level: 2 },
      { heading: "Deep", level: 3 },
      { heading: "Other", level: 2 },
      { heading: "Notes", level: 3 },
      { heading: "Next", level: 1 },
    ];
    expect(outlineAnchors(outline)).toEqual(["Top", "Top#Notes", "Top#Notes#Deep", "Top#Other", "Top#Other#Notes", "Next"]);
  });

  test("backlinks by the note they are in, in the engine's order", () => {
    const found = [
      { note: "B.md", line: 3 },
      { note: "A.md", line: 1 },
      { note: "B.md", line: 9 },
    ];
    expect(bySource(found)).toEqual([
      { note: "B.md", items: [found[0], found[2]] },
      { note: "A.md", items: [found[1]] },
    ]);
  });
});

describe("a jump to a heading", () => {
  class ManualResizeObserver {
    static last: ManualResizeObserver | null = null;
    observed: Element[] = [];
    constructor(readonly callback: () => void) {
      ManualResizeObserver.last = this;
    }
    observe(el: Element): void {
      this.observed.push(el);
    }
    unobserve(): void {
      // not used
    }
    disconnect(): void {
      this.observed = [];
    }
    grow(): void {
      if (this.observed.length > 0) this.callback();
    }
  }

  test("audit 3e L9: keeps its target in view while the note fills in above it, until the reader moves or time is up", () => {
    vi.useFakeTimers();
    vi.stubGlobal("ResizeObserver", ManualResizeObserver);
    try {
      const root = document.createElement("div");
      const target = document.createElement("h2");
      root.append(target);
      document.body.append(root);
      const scrolled = vi.spyOn(target, "scrollIntoView");

      holdInView(root, target);
      const observer = ManualResizeObserver.last;
      observer?.grow(); // an embed above filled in
      observer?.grow(); // an image loaded
      expect(scrolled).toHaveBeenCalledTimes(2);
      window.dispatchEvent(new WheelEvent("wheel")); // the reader scrolls: the page is theirs
      observer?.grow();
      expect(scrolled).toHaveBeenCalledTimes(2);

      const stop = holdInView(root, target);
      vi.advanceTimersByTime(HOLD_MS);
      ManualResizeObserver.last?.grow();
      expect(scrolled).toHaveBeenCalledTimes(2);
      stop(); // a second stop is harmless

      holdInView(root, target)();
      ManualResizeObserver.last?.grow();
      expect(scrolled).toHaveBeenCalledTimes(2);
      root.remove();
    } finally {
      vi.useRealTimers();
    }
  });
});

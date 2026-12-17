// The reading view's rendering (Task 3e), pinned on tests/fixtures/render as the engine reads it (fixtures/render.json,
// recorded by tools/record_events/record_graph.py). Checked by hand once against Obsidian; the snapshots in
// __snapshots__/render/ hold the whole output, and the tests below say what each part must do.
import { describe, expect, test } from "vitest";
import type { NoteRendered } from "../api.ts";
import recorded from "./fixtures/render.json";
import { findAnchor } from "./anchor.ts";
import {
  codeLines,
  fenceLanguage,
  imageSize,
  renderNote,
  renderProperty,
  splitFrontmatter,
  splitTarget,
} from "./markdown.ts";

const notes = recorded as unknown as Record<string, NoteRendered>;

function rendered(path: string): HTMLElement {
  const note = notes[path];
  if (note === undefined) throw new Error(`No fixture ${path}`);
  const box = document.createElement("div");
  box.innerHTML = renderNote(note.text, note.note, note.resolved);
  return box;
}

const text = (el: Element | null | undefined): string => (el?.textContent ?? "").replace(/\s+/g, " ").trim();

function item(box: HTMLElement, starts: string): HTMLElement {
  const found = [...box.querySelectorAll("li")].find((li) => text(li).startsWith(starts));
  if (found === undefined) throw new Error(`No item starting "${starts}"`);
  return found;
}

describe("the fixture vault, note by note", () => {
  test.each(Object.keys(notes))("%s matches its pinned rendering", async (path) => {
    const name = path.replace(/\//g, "__").replace(/\.md$/, "");
    await expect(rendered(path).innerHTML).toMatchFileSnapshot(`./__snapshots__/render/${name}.html`);
  });
});

describe("links", () => {
  const box = rendered("Links.md");
  const link = (starts: string) => item(box, starts).querySelector(".internal-link");

  test("a wikilink goes where the engine resolved it, with its heading or block", () => {
    expect(link("A note:")?.getAttribute("href")).toBe("/app/notes/Folder/Target.md");
    expect(text(link("A note:"))).toBe("Target");
    expect(text(link("With an alias:"))).toBe("the target");
    const heading = link("A heading:");
    expect(heading?.getAttribute("data-note")).toBe("Folder/Target.md");
    expect(heading?.getAttribute("data-anchor")).toBe("Second heading");
    expect(heading?.getAttribute("href")).toBe("/app/notes/Folder/Target.md#Second%20heading");
    expect(text(heading)).toBe("Target > Second heading");
    expect(text(link("A heading path:"))).toBe("Target > Second heading > Deeper");
    expect(link("A block:")?.getAttribute("data-anchor")).toBe("^the-block");
    expect(text(link("A block:"))).toBe("Target > ^the-block");
    expect(link("A heading here:")?.getAttribute("data-note")).toBe("Links.md");
    expect(text(link("A heading here:"))).toBe("Markdown links");
    expect(link("By path:")?.getAttribute("data-note")).toBe("Folder/Target.md");
    expect(link("A shared name")?.getAttribute("data-note")).toBe("Same name.md");
    expect(link("The other one")?.getAttribute("data-note")).toBe("Other/Same name.md");
    expect(link("Case doesn't matter")?.getAttribute("data-note")).toBe("Folder/Target.md");
  });

  test("a link to a note not written yet isn't a link", () => {
    const missing = link("Not written yet:");
    expect(missing?.tagName).toBe("SPAN");
    expect(missing?.classList.contains("is-unresolved")).toBe(true);
    expect(missing?.getAttribute("href")).toBeNull();
    const md = item(box, "Nowhere:").querySelector("a");
    expect(md?.classList.contains("is-unresolved")).toBe(true);
    expect(md?.hasAttribute("href")).toBe(false);
  });

  test("markdown links to vault files resolve; links to the web open in a new tab", () => {
    expect(link("Relative:")?.getAttribute("data-note")).toBe("Folder/Target.md");
    expect(link("With a heading:")?.getAttribute("data-anchor")).toBe("Second heading");
    expect(link("Spaces encoded:")?.getAttribute("data-note")).toBe("Same name.md");
    const here = item(box, "A heading here: wikilinks").querySelector("a");
    expect(here?.getAttribute("data-note")).toBe("Links.md");
    expect(here?.getAttribute("data-anchor")).toBe("Wikilinks");
    for (const starts of ["To the web:", "A bare address:"]) {
      const web = item(box, starts).querySelector("a");
      expect(web?.getAttribute("target")).toBe("_blank");
      expect(web?.getAttribute("rel")).toBe("noopener noreferrer");
      expect(web?.classList.contains("external-link")).toBe(true);
    }
  });

  test("code and escapes aren't links or tags", () => {
    expect(item(box, "In code:").querySelector(".internal-link, .tag")).toBeNull();
    expect(text(item(box, "Escaped:"))).toBe("Escaped: [[Target]]");
    expect(item(box, "Escaped:").querySelector(".internal-link")).toBeNull();
    expect(box.querySelector("pre")?.textContent).toContain("[[Target]] in a code block");
  });

  test("the frontmatter isn't drawn; headings keep their text and their line in the file", () => {
    expect(box.textContent).not.toContain("summary:");
    const heading = box.querySelector("h2");
    expect(heading?.getAttribute("data-heading")).toBe("Wikilinks");
    const line = Number(heading?.getAttribute("data-line"));
    expect(notes["Links.md"]?.text.split("\n")[line - 1]).toBe("## Wikilinks");
    expect(notes["Links.md"]?.outline.find((o) => o.heading === "Wikilinks")?.line).toBe(line);
  });
});

describe("callouts", () => {
  const box = rendered("Callouts.md");
  const callouts = [...box.querySelectorAll<HTMLElement>(".callout")];
  const titled = (title: string) => callouts.find((c) => text(c.querySelector(".callout-title")) === title);

  test("a type with no title is titled by its type", () => {
    const note = callouts[0];
    expect(note?.dataset.callout).toBe("note");
    expect(text(note?.querySelector(".callout-title"))).toBe("Note");
    expect(text(note?.querySelector(".callout-content"))).toBe("A note with no title: its title is its type.");
  });

  test("a title of its own is markdown, links included", () => {
    const tip = callouts[1];
    expect(text(tip?.querySelector(".callout-title"))).toBe("A title of its own, with Target in it");
    expect(tip?.querySelector(".callout-title .internal-link")?.getAttribute("data-note")).toBe("Folder/Target.md");
    expect(tip?.querySelector(".callout-content strong")).not.toBeNull();
    expect(text(tip?.querySelector(".callout-content .internal-link"))).toBe("link");
  });

  test("+ folds open, - folds closed, none doesn't fold", () => {
    const open = titled("Open, and can be folded");
    const shut = titled("Folded at first");
    expect(open?.tagName).toBe("DETAILS");
    expect(open?.hasAttribute("open")).toBe(true);
    expect(shut?.tagName).toBe("DETAILS");
    expect(shut?.hasAttribute("open")).toBe(false);
    expect(shut?.querySelector("summary")?.classList.contains("callout-title")).toBe(true);
    expect(callouts[0]?.tagName).toBe("DIV");
  });

  test("aliases look like their family; an unknown type looks like a note", () => {
    expect(titled("An alias of question")?.dataset.calloutKind).toBe("question");
    const own = titled("A type Obsidian doesn't know");
    expect(own?.dataset.callout).toBe("my-own-type");
    expect(own?.dataset.calloutKind).toBe("note");
  });

  test("a callout nests inside another; a plain quote stays a quote", () => {
    const outer = titled("Nested");
    expect(outer?.querySelector(".callout-content .callout[data-callout='example']")).not.toBeNull();
    expect(box.querySelectorAll("blockquote")).toHaveLength(1);
    expect(text(box.querySelector("blockquote"))).toBe("A plain quote stays a quote.");
  });
});

describe("blocks", () => {
  const box = rendered("Blocks.md");

  test("tags, as the engine finds them", () => {
    const tags = [...box.querySelectorAll<HTMLElement>(".tag")].map((t) => t.dataset.tag);
    expect(tags).toEqual(["alpha", "nested/tag", "with-dash"]);
  });

  test("highlights, strikethrough, comments hidden", () => {
    expect(text(box.querySelector("mark"))).toBe("highlighted");
    expect(text(box.querySelector("s"))).toBe("struck");
    expect(box.textContent).not.toContain("hidden");
    expect(box.textContent).not.toContain("A comment on lines of its own");
    expect(box.textContent).not.toContain("%%");
    expect(box.textContent).toContain("After the comment.");
  });

  test("live check: HTML comments are hidden as Obsidian hides them, and end the paragraph or list above", () => {
    expect(box.textContent).not.toContain("<!--");
    expect(box.textContent).not.toContain("generated:");
    expect(box.textContent).not.toContain("over two lines");
    expect(text(item(box, "Generated item"))).toBe("Generated item");
    expect(item(box, "Generated item").querySelector("br")).toBeNull(); // the marker below isn't a line of the item
    expect(box.textContent).toContain("After the HTML comments.");
    // raw HTML stays text; only a closed comment is hidden
    const other = document.createElement("div");
    other.innerHTML = renderNote("A <b>tag</b> and an open <!-- comment.\n", "A.md", {});
    expect(other.textContent.trim()).toBe("A <b>tag</b> and an open <!-- comment.");
  });

  test("block IDs are hidden and name their block", () => {
    expect(box.textContent).not.toMatch(/\^own-line|\^the-table/);
    expect(text(box.querySelector('[data-block="own-line"]'))).toBe("A paragraph named by an ID on its own line.");
    expect(box.querySelector('[data-block="the-table"]')?.tagName).toBe("TABLE");
    const target = document.createElement("div");
    const note = notes["Folder/Target.md"];
    target.innerHTML = renderNote(note?.text ?? "", "Folder/Target.md", note?.resolved ?? {});
    expect(text(target.querySelector('[data-block="the-block"]'))).toBe("A paragraph with a block ID.");
    expect(target.querySelector('[data-block="item-id"]')?.tagName).toBe("LI");
  });

  test("a wikilink with an escaped pipe inside a table keeps its alias", () => {
    const cell = box.querySelector("table .internal-link");
    expect(text(cell)).toBe("aliased in a table");
    expect(cell?.getAttribute("data-note")).toBe("Folder/Target.md");
  });

  test("task lists: open, done, and any other mark counts as done", () => {
    const box2 = [...box.querySelectorAll<HTMLInputElement>(".task-checkbox")];
    expect(box2.map((b) => [b.checked, b.dataset.task, b.disabled])).toEqual([
      [false, " ", true],
      [true, "x", true],
      [true, "-", true],
    ]);
    expect(text(item(box, "To do"))).toBe("To do");
    expect(item(box, "Not a task").querySelector("input")).toBeNull();
  });

  test("footnotes, code, and single line breaks", () => {
    const ref = box.querySelector(".footnote-ref a")?.getAttribute("href") ?? "";
    expect(ref).toMatch(/^#fn-n[0-9a-z]+-1$/); // each note's footnotes have ids of their own (an embed is on the page too)
    expect(box.querySelector(`[id="${ref.slice(1)}"]`)?.textContent).toContain("The footnote's text.");
    expect(text(box.querySelector(".footnotes"))).toContain("The footnote's text.");
    expect(box.querySelector("pre code.language-python")?.textContent).toContain("#not-a-tag");
    const lines = [...box.querySelectorAll("p")].find((p) => text(p).startsWith("Line one"));
    expect(lines?.querySelector("br")).not.toBeNull();
  });
});

describe("embeds and images", () => {
  const box = rendered("Embeds.md");
  const under = (heading: string): Element[] => {
    const start = [...box.querySelectorAll("h2")].find((h) => text(h) === heading);
    const found: Element[] = [];
    for (let el = start?.nextElementSibling; el && el.tagName !== "H2"; el = el.nextElementSibling) found.push(el);
    return found;
  };
  const embedUnder = (heading: string) => under(heading)[0]?.querySelector<HTMLElement>(".embed");

  test("a note, a section, a block: placeholders the reader fills, with a link meanwhile", () => {
    const whole = embedUnder("A whole note");
    expect(whole?.classList.contains("embed-note")).toBe(true);
    expect(whole?.dataset.note).toBe("Same name.md");
    expect(whole?.dataset.anchor).toBeUndefined();
    expect(whole?.querySelector("a.embed-fallback")?.getAttribute("href")).toBe("/app/notes/Same%20name.md");
    expect(embedUnder("A section")?.dataset.anchor).toBe("Second heading");
    expect(embedUnder("A block")?.dataset.anchor).toBe("^the-block");
    expect(embedUnder("Itself")?.dataset.note).toBe("Embeds.md");
  });

  test("an embed of a note not written yet is named, not linked", () => {
    const missing = embedUnder("Not written yet");
    expect(missing?.classList.contains("is-unresolved")).toBe(true);
    expect(missing?.querySelector("a")).toBeNull();
    expect(text(missing)).toBe("Someday embed");
  });

  test("images come through /files, with the size and text written after them", () => {
    const images = under("Images").flatMap((el) => [...el.querySelectorAll("img")]);
    expect(
      images.map((img) => [
        img.getAttribute("src"),
        img.getAttribute("alt"),
        img.getAttribute("width"),
        img.getAttribute("height"),
      ]),
    ).toEqual([
      ["/files/Diagram.svg", "Diagram.svg", null, null],
      ["/files/Diagram.svg", "Diagram.svg", "120", null],
      ["/files/Diagram.svg", "A diagram", "120", "60"],
      ["/files/Diagram.svg", "A diagram", "80", null],
    ]);
    expect(images.every((img) => img.getAttribute("loading") === "lazy")).toBe(true);
    const link = under("Images").at(-1)?.querySelector("a");
    expect(link?.getAttribute("href")).toBe("/files/Diagram.svg");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.hasAttribute("data-note")).toBe(false);
  });

  test("a file Praetorium doesn't show (a PDF) is named, not linked or embedded", () => {
    const box2 = document.createElement("div");
    box2.innerHTML = renderNote("![[Manual.pdf]] [[Manual.pdf]] [the manual](Manual.pdf) ![x](Manual.pdf)", "A.md", {
      "Manual.pdf": "Docs/Manual.pdf",
    });
    expect(box2.querySelector(".embed-file")?.textContent).toBe("Manual.pdf");
    expect(box2.querySelectorAll("a[href]")).toHaveLength(0);
    expect(box2.querySelectorAll(".is-file")).toHaveLength(2);
    expect(box2.querySelector("img")?.hasAttribute("src")).toBe(false);
  });

  test("sizes after an image", () => {
    expect(imageSize("200")).toEqual({ alt: null, width: 200, height: null });
    expect(imageSize("200x100")).toEqual({ alt: null, width: 200, height: 100 });
    expect(imageSize("A cat|200 x 100")).toEqual({ alt: "A cat", width: 200, height: 100 });
    expect(imageSize("A cat")).toEqual({ alt: "A cat", width: null, height: null });
    expect(imageSize("A|cat")).toEqual({ alt: "A|cat", width: null, height: null });
    expect(imageSize(null)).toEqual({ alt: null, width: null, height: null });
  });
});

describe("code blocks", () => {
  const box = rendered("Blocks.md");
  const blocks = [...box.querySelectorAll<HTMLElement>(".code-block")];

  test("each carries its language, a line per line, and Wrap and Copy", () => {
    expect(blocks.map((b) => b.dataset.lang)).toEqual(["python", "mermaid", ""]);
    const python = blocks[0];
    expect(text(python?.querySelector(".code-lang"))).toBe("python");
    expect([...(python?.querySelectorAll("button") ?? [])].map((b) => [b.dataset.action, text(b)])).toEqual([
      ["wrap", "Wrap"],
      ["copy", "Copy"],
    ]);
    expect(python?.querySelectorAll(".line")).toHaveLength(2);
    expect(python?.querySelector("code")?.textContent).toBe('def hello():\n    return "[[not a link]] #not-a-tag"');
  });

  test("Mermaid is rendered as its code (diagram.ts draws it in the browser); an indented block has no toolbar", () => {
    expect(text(blocks[1]?.querySelector("code"))).toBe("graph LR; A --> B");
    expect(blocks[2]?.querySelector(".code-toolbar")).toBeNull();
    expect(text(blocks[2])).toBe("indented code");
  });

  test("the parts", () => {
    expect(fenceLanguage(" Python {title=x}")).toBe("python");
    expect(fenceLanguage("")).toBe("");
    expect(codeLines("a\nb\n")).toBe('<span class="line">a</span>\n<span class="line">b</span>');
  });
});

describe("safety", () => {
  test("raw HTML is text, and script links are refused", () => {
    const box = document.createElement("div");
    box.innerHTML = renderNote(
      '<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\n[click](javascript:alert(1)) [[x" onmouseover="alert(1)]]',
      "A.md",
      {},
    );
    expect(box.querySelector("script, img")).toBeNull();
    expect(box.textContent).toContain("<script>alert(1)</script>");
    expect(box.querySelector("a[href^='javascript']")).toBeNull();
    expect(box.querySelector("[onmouseover]")).toBeNull();
  });
});

describe("parts", () => {
  test("the frontmatter is split as the engine splits it", () => {
    expect(splitFrontmatter("---\na: 1\n---\n# Hi\n")).toEqual({ body: "# Hi\n", offset: 3 });
    expect(splitFrontmatter("﻿---\na: 1\n...\nbody")).toEqual({ body: "body", offset: 3 });
    expect(splitFrontmatter("---\nnever closed\n")).toEqual({ body: "---\nnever closed\n", offset: 0 });
    expect(splitFrontmatter("# No frontmatter")).toEqual({ body: "# No frontmatter", offset: 0 });
  });

  test("a target splits into its note and its heading or block", () => {
    expect(splitTarget("Note#Head")).toEqual({ target: "Note", heading: "Head", block: null });
    expect(splitTarget(" Note #^id ")).toEqual({ target: "Note", heading: null, block: "id" });
    expect(splitTarget("#Here")).toEqual({ target: "", heading: "Here", block: null });
    expect(splitTarget("Plain")).toEqual({ target: "Plain", heading: null, block: null });
  });
});

describe("audit 3e: rendering edges", () => {
  const html = (body: string, resolved: Record<string, string | null> = {}, place = ""): HTMLElement => {
    const box = document.createElement("div");
    box.innerHTML = renderNote(body, "Host.md", resolved, place);
    return box;
  };

  test("audit 3e L1: an image on the web is a link to it, never an image the CSP would refuse", () => {
    const box = html("![A cat|200](https://example.com/pics/cat.png) and ![](https://example.com/pics/my%20dog.jpg)\n");
    expect(box.querySelectorAll("img")).toHaveLength(0);
    const shown = [...box.querySelectorAll<HTMLAnchorElement>("a.is-web-image")];
    expect(shown.map((a) => a.textContent)).toEqual(["Image: A cat", "Image: my dog.jpg"]);
    expect(shown[0]?.getAttribute("href")).toBe("https://example.com/pics/cat.png");
    expect(shown[0]?.getAttribute("target")).toBe("_blank");
    expect(shown[0]?.getAttribute("rel")).toBe("noopener noreferrer");
    // a data: image is the page's own and stays an image
    expect(html("![dot](data:image/png;base64,iVBORw0KGgo=)\n").querySelector("img")?.getAttribute("src")).toMatch(
      /^data:image\/png/,
    );
  });

  test("audit 3e L3: each rendering of a note has its own footnote ids", () => {
    const body = "A claim.[^1]\n\n[^1]: Why.\n";
    const one = html(body, {}, "r1");
    const two = html(body, {}, "r2");
    const id = (box: HTMLElement) => box.querySelector("li.footnote-item")?.id ?? "";
    expect(id(one)).not.toBe("");
    expect(id(one)).not.toBe(id(two));
    expect(one.querySelector("sup a")?.getAttribute("href")).toBe(`#${id(one)}`);
  });

  test("audit 3e L5: a callout type named like an Object member is an unknown type, styled as a note", () => {
    for (const type of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const callout = html(`> [!${type}] Odd\n> Text.\n`).querySelector(".callout");
      expect(callout?.getAttribute("data-callout-kind")).toBe("note");
      expect(callout?.getAttribute("data-callout")).toBe(type.toLowerCase());
    }
  });

  test("audit 3e L6: a heading with a block ID is named as the engine names it, the ID hidden", () => {
    const heading = html("## Foo ^bar\n\nText.\n").querySelector("h2");
    expect(heading?.dataset.heading).toBe("Foo ^bar");
    expect(heading?.dataset.block).toBe("bar");
    expect(heading?.textContent).toBe("Foo");
    expect(findAnchor(heading?.parentElement ?? document, "Foo ^bar")).toBe(heading);
    expect(findAnchor(heading?.parentElement ?? document, "^bar")).toBe(heading);
  });

  test("audit 3e L7: a reference-style link the engine didn't index is its text, not a link to nowhere", () => {
    const box = html("See [the note][n] and [a missing one](Missing.md).\n\n[n]: Target.md\n", { "Missing.md": null });
    const unindexed = box.querySelector(".link-unindexed");
    expect(unindexed?.tagName).toBe("SPAN");
    expect(unindexed?.textContent).toBe("the note");
    expect(unindexed?.hasAttribute("href")).toBe(false);
    expect(box.querySelectorAll(".is-unresolved")).toHaveLength(1); // the inline link the engine knows leads nowhere
    expect(box.querySelector(".is-unresolved")?.textContent).toBe("a missing one");
  });
});

describe("audit 3e L4: a property is shown as typed, with its links live", () => {
  test("no emphasis, code, highlight, tags or footnotes; wikilinks, markdown links and URLs work", () => {
    const box = document.createElement("span");
    box.innerHTML = renderProperty(
      "2*3*4 = 24, `x`, ==y==, #word^[aside] see [[Target]], [doc](Target.md) and https://example.com/a",
      "Host.md",
      { Target: "Folder/Target.md", "Target.md": "Folder/Target.md" },
    );
    expect(box.textContent).toBe("2*3*4 = 24, `x`, ==y==, #word^[aside] see Target, doc and https://example.com/a");
    expect(box.querySelectorAll("em, code, mark, .tag, sup, section")).toHaveLength(0);
    const hrefs = [...box.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["/app/notes/Folder/Target.md", "/app/notes/Folder/Target.md", "https://example.com/a"]);
    expect(renderProperty("<b>bold</b>", "Host.md", {})).toBe("&lt;b&gt;bold&lt;/b&gt;");
  });
});

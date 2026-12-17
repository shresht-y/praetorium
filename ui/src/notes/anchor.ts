// Where an anchor is in a rendered note (Task 3e): `^id` is the block with that ID, anything else a heading. A heading
// path (`Beta#Notes`) finds `Notes` inside the section of `Beta`, as the engine does (each heading in the path is a
// section around the next, not necessarily its direct parent); letter case doesn't matter, as in Obsidian.
/** The class of a note's first heading when it only repeats the note's title, which the reader shows above the note:
 * it is hidden, and a jump to it goes to the title (owner decision 2026-12-13). */
export const REPEATED_TITLE = "is-repeated-title";

/** Mark `part`'s first element when it is a level-1 heading named exactly `title` (as the engine names it). */
export function markRepeatedTitle(part: Element, title: string): void {
  const first = part.firstElementChild;
  if (first?.tagName === "H1" && first.getAttribute("data-heading")?.trim() === title.trim())
    first.classList.add(REPEATED_TITLE);
}

const levelOf = (el: HTMLElement): number => Number(/^H([1-6])$/.exec(el.tagName)?.[1] ?? 7);

export function findAnchor(root: ParentNode, anchor: string): HTMLElement | null {
  const wanted = anchor.trim();
  // the note's own headings and blocks, not those of a note embedded in it
  const own = (el: HTMLElement): boolean => {
    const embed = el.closest(".embed-content");
    return embed === null || !(root as Node).contains(embed);
  };
  if (wanted.startsWith("^")) {
    const id = wanted.slice(1).toLowerCase();
    return (
      [...root.querySelectorAll<HTMLElement>("[data-block]")].find(
        (el) => own(el) && el.dataset.block?.toLowerCase() === id,
      ) ?? null
    );
  }
  const path = wanted
    .split("#")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (path.length === 0) return null;
  const headings = [...root.querySelectorAll<HTMLElement>("[data-heading]")].filter(own);
  let from = 0;
  let until = headings.length; // the end of the section the next part must be in
  let found: HTMLElement | null = null;
  for (const part of path) {
    let at = -1;
    for (let i = from; i < until; i += 1) {
      if (headings[i]?.dataset.heading?.toLowerCase() === part) {
        at = i;
        break;
      }
    }
    const heading = headings[at];
    if (heading === undefined) return null;
    found = heading;
    from = at + 1;
    const level = levelOf(heading);
    const next = headings.findIndex((el, i) => i > at && levelOf(el) <= level);
    until = next === -1 ? headings.length : next;
  }
  return found;
}

/** The part of a rendered note an embed shows (`![[Note#Heading]]`, `![[Note#^id]]`): a heading with its section (up
 * to the next heading as high or higher), or the block, a list item in a list of its own. Null when it isn't there.
 * The footnotes it refers to come with it, numbered as in the note (audit L3). Parsed in a template, so nothing in it
 * (an image) loads. */
export function sectionOf(html: string, anchor: string): string | null {
  const template = document.createElement("template");
  template.innerHTML = html;
  const target = findAnchor(template.content, anchor);
  if (target === null) return null;
  const part = document.createElement("template");
  if (anchor.trim().startsWith("^")) {
    if (target.tagName !== "LI") part.content.append(target.cloneNode(true));
    else {
      const list = document.createElement(target.parentElement?.tagName === "OL" ? "ol" : "ul");
      list.append(target.cloneNode(true));
      part.content.append(list);
    }
  } else {
    const level = levelOf(target);
    part.content.append(target.cloneNode(true));
    for (let el = target.nextElementSibling; el !== null; el = el.nextElementSibling) {
      if (el instanceof HTMLElement && /^H[1-6]$/.test(el.tagName) && levelOf(el) <= level) break;
      if (el.matches("hr.footnotes-sep, section.footnotes")) continue; // the note's own list: below, as needed
      part.content.append("\n", el.cloneNode(true));
    }
  }
  const notes = footnotesFor(template.content, part.content);
  if (notes !== null) part.content.append("\n", notes);
  return part.innerHTML;
}

/** The footnotes `part` refers to, from the note's list in `whole`, as a list of their own; null when it refers to
 * none. Each keeps its number (`value`), so `[3]` in the text is 3 in the list. */
function footnotesFor(whole: ParentNode, part: ParentNode): DocumentFragment | null {
  const ids = new Set<string>();
  for (const ref of part.querySelectorAll<HTMLAnchorElement>("sup.footnote-ref a[href^='#']")) {
    ids.add(decodeURIComponent(ref.getAttribute("href")?.slice(1) ?? ""));
  }
  const items = [...whole.querySelectorAll<HTMLLIElement>("section.footnotes li.footnote-item")].filter((li) =>
    ids.has(li.id),
  );
  if (items.length === 0) return null;
  const list = document.createElement("ol");
  list.className = "footnotes-list";
  for (const li of items) {
    const copy = li.cloneNode(true) as HTMLLIElement;
    const n = /-(\d+)$/.exec(li.id)?.[1];
    if (n !== undefined) copy.value = Number(n);
    list.append(copy);
  }
  const section = document.createElement("section");
  section.className = "footnotes";
  section.append(list);
  const rule = document.createElement("hr");
  rule.className = "footnotes-sep";
  const fragment = document.createDocumentFragment();
  fragment.append(rule, section);
  return fragment;
}

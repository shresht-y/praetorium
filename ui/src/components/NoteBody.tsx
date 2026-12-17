// A note's body in the reading view (Task 3e): its markdown rendered as Obsidian renders it (notes/markdown.ts).
// - A link to a note opens it here, at the heading or block it names; a link inside the note (a footnote) scrolls to
//   its target. A link opened in a new tab, or to the web, goes as the browser takes it.
// - `![[Note]]`, `![[Note#Heading]]` and `![[Note#^id]]` show that note, section or block in place, read from the
//   engine and kept current as it changes, to a depth of 5. A note embedded inside itself is shown once, with a
//   notice; deeper than 5, the embed stays a link.
// - Code blocks are coloured once Shiki has loaded (notes/highlight.ts); their Copy and Wrap buttons work here.
// - A source shows its kind, retrieved date and link first (SourceCard.tsx, Task 3i).
// - The note's properties come first, read-only, with the agents who wrote it (NoteProperties.tsx).
// - Resting the pointer on a link to a note shows that note (or its section) in a preview, with a mouse or trackpad
//   only; the preview stays while the pointer is on it, and Escape closes it.
import {
  createContext,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { type NoteRendered, api } from "../api.ts";
import { type AnswerCache, useNoteAnswer } from "../answer.ts";
import { useCanHover } from "../hooks.ts";
import { useEvents } from "../live.ts";
import {
  findAnchor,
  markRepeatedTitle,
  REPEATED_TITLE,
  sectionOf,
} from "../notes/anchor.ts";
import { handleNoteClick, holdInView, reveal } from "../notes/clicks.ts";
import {
  anchorFromLocation,
  currentNote,
  NAVIGATE_EVENT,
  pathForNote,
} from "../notes/current.ts";
import { drawDiagrams } from "../notes/diagram.ts";
import { highlightAll } from "../notes/highlight.ts";
import { renderNote } from "../notes/markdown.ts";
import { noteVersions } from "../notes/reader.ts";
import { SHAPE_KINDS, useSettledChange } from "../notes/settled.ts";
import { titleOfPath } from "../notes/tree.ts";
import { NoteProperties } from "./NoteProperties.tsx";
import { SourceCard } from "./SourceCard.tsx";

export const MAX_EMBED_DEPTH = 5; // as Obsidian: deeper embeds stay links

/** The embedded notes' last answers, for the note on screen and its previews: an embed drawn again after its host
 * changed shows its note at once, and is read again only if that note changed too (audit M3). */
const EmbedCache = createContext<AnswerCache<NoteRendered> | null>(null);

/** Each rendering's last `div`, by where it is drawn (the note and the embeds leading to it): a note drawn again (its
 * text changed, or the note embedding it did) carries over what the reader did to the one before (audit M3). */
const Drawn = createContext<Map<string, HTMLElement> | null>(null);
const DRAWN_MAX = 50; // places kept; the oldest goes first

export function NoteBody({ note }: { note: NoteRendered }) {
  const place = useId(); // this rendering's own footnote ids (audit L3)
  const html = useMemo(
    () => renderNote(note.text, note.note, note.resolved, place),
    [note, place],
  );
  const box = useRef<HTMLDivElement | null>(null);
  const shown = useRef<string | null>(null); // the note and anchor last scrolled to: a re-read after a write stays put

  useEffect(() => {
    let release: (() => void) | null = null; // the hold on the last target jumped to
    const go = (force: boolean) => {
      const anchor = anchorFromLocation();
      const root = box.current;
      if (root === null || currentNote() !== note.note) return; // the link opens another note: its own view scrolls
      const key = `${note.note}#${anchor ?? ""}`;
      if (!force && shown.current === key) return;
      shown.current = key;
      if (anchor === null) return;
      const found = findAnchor(root, anchor);
      if (found === null) return;
      // the note's first heading, hidden as it repeats the title: the title the reader shows stands for it
      const title = found.classList.contains(REPEATED_TITLE)
        ? root.closest(".note-body")?.querySelector(".note-title")
        : null;
      const target = title ?? found;
      reveal(target);
      release?.();
      release = holdInView(root, target); // the embeds and images above it are still to come
    };
    go(false);
    const navigated = () => {
      go(true);
    };
    window.addEventListener(NAVIGATE_EVENT, navigated);
    window.addEventListener("popstate", navigated);
    return () => {
      release?.();
      window.removeEventListener(NAVIGATE_EVENT, navigated);
      window.removeEventListener("popstate", navigated);
    };
  }, [html, note.note]);

  const hover = useHoverPreview();
  const [embeds] = useState<AnswerCache<NoteRendered>>(() => new Map());
  const [drawn] = useState(() => new Map<string, HTMLElement>());

  return (
    // the links and buttons inside are the controls (Enter on one is a click); their clicks are handled here, once
    <div
      ref={box}
      className="markdown"
      onClick={(event) => {
        handleNoteClick(event, box.current);
      }}
      {...hover.handlers}
    >
      <p className="visually-hidden note-announce" role="status" />
      <SourceCard note={note} />
      <NoteProperties note={note} />
      <EmbedCache value={embeds}>
        <Drawn value={drawn}>
          <Markdown
            html={html}
            depth={0}
            chain={[`${note.note}#`]}
            title={titleOfPath(note.note)}
          />
          {hover.preview}
        </Drawn>
      </EmbedCache>
    </div>
  );
}

/** Rendered HTML, with its embeds filled in (below the depth limit) and its code coloured. */
function Markdown({
  html,
  depth,
  chain,
  title = null,
}: {
  html: string;
  depth: number;
  chain: readonly string[];
  title?: string | null;
}) {
  const [slots, setSlots] = useState<readonly HTMLElement[]>([]);
  const drawn = useContext(Drawn);
  const where = chain.join("\n");
  // the div is new for each html (its key), so this runs once per rendering: the embeds in it, and its code; what the
  // reader did to the one before at the same place (a callout opened, a block wrapped) and its colours carry over
  const attach = useCallback(
    (el: HTMLDivElement | null) => {
      if (el === null) return;
      const before = drawn?.get(where);
      if (drawn !== null) {
        drawn.delete(where);
        drawn.set(where, el);
        if (drawn.size > DRAWN_MAX)
          drawn.delete(drawn.keys().next().value ?? "");
      }
      if (title !== null) markRepeatedTitle(el, title); // the reader's own note only: an embed shows its heading
      if (before !== undefined && before !== el) carryOver(before, el);
      setSlots(
        depth < MAX_EMBED_DEPTH
          ? [...el.querySelectorAll<HTMLElement>(".embed-note[data-note]")]
          : [],
      );
      highlightAll(el, () => el.isConnected);
      drawDiagrams(el, () => el.isConnected);
    },
    [depth, drawn, where, title],
  );
  return (
    <>
      <div
        key={html}
        ref={attach}
        className="markdown-part"
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {slots.map((slot, i) =>
        createPortal(
          <NoteEmbed
            path={slot.dataset.note ?? ""}
            anchor={slot.dataset.anchor ?? null}
            depth={depth + 1}
            chain={chain}
          />,
          slot,
          `${String(i)}:${slot.dataset.note ?? ""}#${slot.dataset.anchor ?? ""}`,
        ),
      )}
    </>
  );
}

/** Elements of `root` itself, not of the notes embedded in it, each with a key that names it across renderings (the
 * nth with the same text): what `carryOver` matches. */
function keyed(
  root: HTMLElement,
  selector: string,
  text: (el: HTMLElement) => string,
): Map<string, HTMLElement> {
  const found = new Map<string, HTMLElement>();
  const seen = new Map<string, number>();
  for (const el of root.querySelectorAll<HTMLElement>(selector)) {
    const host = el.closest(".embed-content");
    if (host !== null && root.contains(host)) continue; // an embedded note's: its own rendering carries it
    const base = text(el);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    found.set(`${String(n)}:${base}`, el);
  }
  return found;
}

/** A note drawn again (its text changed): the callouts the reader folded or opened stay so, wrapped code stays
 * wrapped, and code already coloured keeps its colours instead of showing plain until Shiki is done (audit M3). Each
 * is matched by its text, so a write elsewhere in the note doesn't move them. */
export function carryOver(from: HTMLElement, to: HTMLElement): void {
  const title = (el: HTMLElement) =>
    el.querySelector(":scope > summary")?.textContent ?? "";
  const was = keyed(from, "details.callout", title);
  for (const [key, el] of keyed(to, "details.callout", title)) {
    const old = was.get(key);
    if (old instanceof HTMLDetailsElement && el instanceof HTMLDetailsElement)
      el.open = old.open;
  }
  const code = (el: HTMLElement) =>
    `${el.dataset.lang ?? ""}\n${el.querySelector("code")?.textContent ?? ""}`;
  const blocks = keyed(from, ".code-block", code);
  for (const [key, el] of keyed(to, ".code-block", code)) {
    const old = blocks.get(key);
    if (old === undefined) continue;
    if (old.classList.contains("is-wrapped")) {
      el.classList.add("is-wrapped");
      el.querySelector('[data-action="wrap"]')?.setAttribute(
        "aria-pressed",
        "true",
      );
    }
    const colours = old.querySelector("code");
    const plain = el.querySelector("code");
    if (
      old.dataset.highlighted === "yes" &&
      colours !== null &&
      plain !== null
    ) {
      plain.innerHTML = colours.innerHTML; // Shiki's spans, for the same text
      el.dataset.highlighted = "yes";
    }
    const figure = old.querySelector(":scope > .diagram");
    if (old.dataset.diagram === "yes" && figure !== null) {
      el.querySelector(":scope > pre")?.before(figure.cloneNode(true)); // the same diagram, not drawn again
      el.dataset.diagram = "yes";
    }
  }
}

/** One embed: the note, or its section or block, read from the engine and read again when it changes. */
export function NoteEmbed({
  path,
  anchor,
  depth,
  chain,
  summary = false,
}: {
  path: string;
  anchor: string | null;
  depth: number;
  chain: readonly string[];
  summary?: boolean; // a hover preview: the note's summary property first, then the linked section
}) {
  const key = `${path}#${anchor ?? ""}`;
  const looped = chain.includes(key) || chain.includes(`${path}#`);
  const { events } = useEvents();
  const shape = useSettledChange(SHAPE_KINDS); // as the reader: a note created, renamed or deleted elsewhere (audit M2)
  const version = useMemo(
    () => Math.max(noteVersions(events, path).changed, shape),
    [events, path, shape],
  );
  const note = useNoteAnswer<NoteRendered>(
    looped ? null : path,
    version,
    api.note,
    useContext(EmbedCache),
  );
  const place = useId(); // two embeds of one note, or an embed and a preview, keep their footnotes apart (audit L3)
  const html = useMemo(() => {
    if (note?.state !== "ready") return null;
    const whole = renderNote(
      note.value.text,
      note.value.note,
      note.value.resolved,
      place,
    );
    return anchor === null ? whole : sectionOf(whole, anchor);
  }, [note, anchor, place]);
  const inner = useMemo(() => [...chain, key], [chain, key]);

  if (looped) {
    const host = chain.at(-1) ?? "";
    const itself = host === key || host.startsWith(`${path}#`); // in its own text, or through other notes
    return (
      <span className="embed-content">
        <span className="embed-notice">
          {itself
            ? `${titleOfPath(path)} embeds itself here; it's shown once.`
            : `${titleOfPath(path)} is already shown above (a loop of embeds); it's shown once.`}
        </span>
      </span>
    );
  }
  if (note === null) return null; // the link stays until the note comes
  if (note.state === "failed" || html === null) {
    const why =
      note.state === "failed"
        ? note.status === 404
          ? "isn't in the vault any more"
          : "didn't load"
        : `has no ${anchor?.startsWith("^") === true ? "block" : "heading"} ${anchor ?? ""}`;
    return (
      <span className="embed-content">
        <span className="embed-notice">
          {titleOfPath(path)} {why}.
        </span>
      </span>
    );
  }
  const href =
    pathForNote(path) +
    (anchor === null ? "" : `#${encodeURIComponent(anchor)}`);
  return (
    <span className="embed-content" data-embed-depth={depth}>
      <span className="embed-header">
        <a
          className="internal-link"
          href={href}
          data-note={path}
          data-anchor={anchor ?? undefined}
          title={`Open ${titleOfPath(path)}`}
        >
          {titleOfPath(path)}
          {anchor === null ? "" : ` › ${anchor}`}
        </a>
      </span>
      {summary &&
        typeof note.value.properties.summary === "string" &&
        note.value.properties.summary.trim() !== "" && (
          <span className="preview-summary">
            {note.value.properties.summary}
          </span>
        )}
      <span className="embed-body">
        <Markdown html={html} depth={depth} chain={inner} />
      </span>
    </span>
  );
}

export const OPEN_AFTER_MS = 400; // the pointer rests on a link this long before its preview opens
const CLOSE_AFTER_MS = 250; // and may leave for this long, on its way into the preview
const PREVIEW = { width: 440, height: 360, gap: 6, margin: 8 }; // px; markdown.css draws the same size

interface Previewed {
  path: string;
  anchor: string | null;
  at: DOMRect; // the link's box, when the preview opened
}

/** Where a preview goes: below the link, or above it when there's more room there; inside the window. */
export function previewPlace(
  at: DOMRect,
  viewport: { width: number; height: number },
): { left: number; top: number } {
  const left = Math.max(
    PREVIEW.margin,
    Math.min(at.left, viewport.width - PREVIEW.width - PREVIEW.margin),
  );
  const below = viewport.height - at.bottom;
  const top =
    below >= PREVIEW.height + PREVIEW.gap || below >= at.top
      ? at.bottom + PREVIEW.gap
      : Math.max(PREVIEW.margin, at.top - PREVIEW.gap - PREVIEW.height);
  return { left, top };
}

/** Previews of the notes links lead to, for the links inside the element the handlers go on. */
export function useHoverPreview(): {
  handlers: {
    onMouseOver: (event: MouseEvent<HTMLElement>) => void;
    onMouseOut: (event: MouseEvent<HTMLElement>) => void;
  };
  preview: ReactNode;
} {
  const canHover = useCanHover();
  const [shown, setShown] = useState<Previewed | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const wait = useCallback((ms: number, then: () => void) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(then, ms);
  }, []);
  const stay = useCallback(() => {
    window.clearTimeout(timer.current);
  }, []);
  const close = useCallback(() => {
    window.clearTimeout(timer.current);
    setShown(null);
  }, []);

  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
    },
    [],
  );
  useEffect(() => {
    if (shown === null) return;
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("keydown", key);
    window.addEventListener(NAVIGATE_EVENT, close); // a note opened: the preview was of where it went, or is moot
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener(NAVIGATE_EVENT, close);
    };
  }, [shown, close]);

  const linkIn = (event: MouseEvent<HTMLElement>): HTMLAnchorElement | null => {
    const link = (event.target as Element).closest<HTMLAnchorElement>(
      "a[data-note]",
    );
    // a link in the preview itself (a portal, whose events still come through here) doesn't open another
    return link !== null && event.currentTarget.contains(link) ? link : null;
  };
  const onMouseOver = (event: MouseEvent<HTMLElement>) => {
    if (!canHover) return;
    const link = linkIn(event);
    if (link === null) return;
    const path = link.dataset.note ?? "";
    const anchor = link.dataset.anchor ?? null;
    wait(OPEN_AFTER_MS, () => {
      setShown({ path, anchor, at: link.getBoundingClientRect() });
    });
  };
  const onMouseOut = (event: MouseEvent<HTMLElement>) => {
    const link = linkIn(event);
    if (
      link === null ||
      (event.relatedTarget instanceof Node &&
        link.contains(event.relatedTarget))
    )
      return;
    wait(CLOSE_AFTER_MS, () => {
      setShown(null);
    });
  };

  const preview =
    shown === null
      ? null
      : createPortal(
          <HoverPreview
            shown={shown}
            onStay={stay}
            onLeave={() => {
              wait(CLOSE_AFTER_MS, () => {
                setShown(null);
              });
            }}
            onDone={close}
          />,
          document.body,
        );
  return { handlers: { onMouseOver, onMouseOut }, preview };
}

function HoverPreview({
  shown,
  onStay,
  onLeave,
  onDone,
}: {
  shown: Previewed;
  onStay: () => void;
  onLeave: () => void;
  onDone: () => void;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const { left, top } = previewPlace(shown.at, {
    width: window.innerWidth,
    height: window.innerHeight,
  });
  const title =
    titleOfPath(shown.path) +
    (shown.anchor === null ? "" : ` › ${shown.anchor}`);
  return (
    <div
      ref={box}
      className="hover-preview markdown"
      // no dialog role (audit L10): it opens on a pointer's rest and no key reaches it; what it shows is a link away
      data-preview={title}
      style={{ left, top }}
      onMouseEnter={onStay}
      onMouseLeave={onLeave}
      onClick={(event) => {
        if (handleNoteClick(event, box.current)) onDone(); // the note's own handler leaves it: it's outside the note
      }}
    >
      <NoteEmbed
        path={shown.path}
        anchor={shown.anchor}
        depth={1}
        chain={[]}
        summary
      />
    </div>
  );
}

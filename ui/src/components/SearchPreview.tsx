// The search screen's preview (Task 3f, as in the concept art): the picked result's note under three tabs. Summary is
// the note's summary, its properties and the result itself, Links what it links to and what links to it, and Full note
// the note as the reading view renders it, scrolled to the result. Open note opens it in the Notes screen at the
// result: its block by its ID, else its section. The note is read again when an agent changes it.
import { ArrowLeft, ExternalLink } from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, type NoteRendered, type SearchResult } from "../api.ts";
import { useNoteAnswer } from "../answer.ts";
import { useEvents } from "../live.ts";
import { findAnchor } from "../notes/anchor.ts";
import { handleNoteClick } from "../notes/clicks.ts";
import { openNote, pathForNote } from "../notes/current.ts";
import { bySource, noteVersions, plainText } from "../notes/reader.ts";
import { useSettledChange } from "../notes/settled.ts";
import { foldersOf, titleOfPath } from "../notes/tree.ts";
import { NoteBody } from "./NoteBody.tsx";
import { NoteProperties } from "./NoteProperties.tsx";

/** What the preview needs of a result: where it is and its text (a recall near miss has no `match`). */
export type Located = Omit<SearchResult, "match">;

export type PreviewTab = "summary" | "links" | "full";
const TABS: readonly { id: PreviewTab; label: string }[] = [
  { id: "summary", label: "Summary" },
  { id: "links", label: "Links" },
  { id: "full", label: "Full note" },
];

/** Where in its note a result is, as the reading view finds it: its block (`^id`), else its section's heading. */
export function resultAnchor(result: Located): string | null {
  if (result.block !== null) return `^${result.block}`;
  return result.section === "" ? null : result.section;
}

export function SearchPreview({
  result,
  onBack,
}: {
  result: Located;
  onBack: (() => void) | null;
}) {
  const ids = useId();
  const [tab, setTab] = useState<PreviewTab>("summary");
  const { events } = useEvents();
  const versions = useMemo(
    () => noteVersions(events, result.note),
    [events, result.note],
  );
  const note = useNoteAnswer<NoteRendered>(
    result.note,
    versions.changed,
    api.note,
  );
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);

  // arrows move between the tabs, as a tab list does
  const key = (event: KeyboardEvent) => {
    const at = TABS.findIndex((t) => t.id === tab);
    const step =
      event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = TABS[(at + step + TABS.length) % TABS.length];
    if (next === undefined) return;
    setTab(next.id);
    tabs.current[TABS.indexOf(next)]?.focus();
  };

  return (
    <div className="search-preview-body">
      {onBack !== null && (
        <button type="button" className="search-back" onClick={onBack}>
          <ArrowLeft size={16} aria-hidden /> Results
        </button>
      )}
      <div
        className="preview-tabs"
        role="tablist"
        aria-label="Preview"
        onKeyDown={key}
      >
        {TABS.map((t, i) => (
          <button
            key={t.id}
            ref={(el) => {
              tabs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`${ids}-${t.id}`}
            className="preview-tab"
            aria-selected={tab === t.id}
            aria-controls={`${ids}-panel`}
            tabIndex={tab === t.id ? 0 : -1}
            onClick={() => {
              setTab(t.id);
            }}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div
        className="preview-panel"
        role="tabpanel"
        id={`${ids}-panel`}
        aria-labelledby={`${ids}-${tab}`}
      >
        <h2 className="preview-title">{titleOfPath(result.note)}</h2>
        <p className="preview-where">
          {[...foldersOf(result.note).slice(-1), result.section]
            .filter(Boolean)
            .join(" › ")}
        </p>
        {note === null && <p className="screen-note">Reading the note…</p>}
        {note?.state === "failed" && (
          <p className="screen-note" role="alert">
            {note.status === 404
              ? "This note isn't in the vault any more."
              : `The note didn't load: ${note.message}`}
          </p>
        )}
        {note?.state === "ready" && tab === "summary" && (
          <SummaryTab note={note.value} result={result} />
        )}
        {note?.state === "ready" && tab === "links" && (
          <LinksTab note={note.value} />
        )}
        {note?.state === "ready" && tab === "full" && (
          <FullTab note={note.value} result={result} />
        )}
        <button
          type="button"
          className="button button-primary preview-open"
          onClick={() => {
            openNote(result.note, { anchor: resultAnchor(result) });
          }}
        >
          Open note <ExternalLink size={16} aria-hidden />
        </button>
      </div>
    </div>
  );
}

function SummaryTab({ note, result }: { note: NoteRendered; result: Located }) {
  const summary = note.properties.summary;
  return (
    <>
      {typeof summary === "string" && summary.trim() !== "" && (
        <p className="preview-summary">{summary}</p>
      )}
      <div className="markdown">
        <NoteProperties note={note} />
      </div>
      {result.unit !== "note" && result.text !== "" && (
        <figure className="preview-hit">
          <figcaption className="preview-hit-caption">
            This {result.unit} · line {result.line}
          </figcaption>
          <p className="preview-hit-text">{result.text}</p>
        </figure>
      )}
    </>
  );
}

function LinksTab({ note }: { note: NoteRendered }) {
  const settled = useSettledChange();
  const backlinks = useNoteAnswer(note.note, settled, api.backlinks);
  const outgoing = useMemo(() => {
    const found = new Map<string, string | null>(); // target as written -> where it leads
    for (const [target, dest] of Object.entries(note.resolved)) {
      if (target === "" || dest === note.note) continue; // a link to the note itself
      if (dest !== null && !dest.toLowerCase().endsWith(".md")) continue; // an image or other file: not a note (audit 3f L9)
      const key = dest ?? `?${target}`;
      if (!found.has(key)) found.set(key, dest);
    }
    return [...found.entries()].map(([key, dest]) => ({
      key,
      dest,
      label: dest === null ? key.slice(1) : titleOfPath(dest),
    }));
  }, [note]);
  const linked =
    backlinks?.state === "ready" ? bySource(backlinks.value.linked) : null;
  return (
    <div
      className="preview-links"
      onClick={(event) => {
        handleNoteClick(event, event.currentTarget);
      }}
    >
      <h3 className="side-title">Links from this note</h3>
      {outgoing.length === 0 ? (
        <p className="side-empty">It links to no other note.</p>
      ) : (
        <ul className="preview-link-list">
          {outgoing.map((link) => (
            <li key={link.key}>
              {link.dest === null ? (
                <span
                  className="preview-unresolved"
                  title="No note has this name yet"
                >
                  {link.label}
                </span>
              ) : (
                <a
                  className="internal-link"
                  href={pathForNote(link.dest)}
                  data-note={link.dest}
                >
                  {link.label}
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
      <h3 className="side-title">Links to this note</h3>
      {backlinks === null && <p className="side-empty">Looking for links…</p>}
      {backlinks?.state === "failed" && (
        <p className="side-empty" role="alert">
          Couldn't find the backlinks: {backlinks.message}
        </p>
      )}
      {linked !== null &&
        (linked.length === 0 ? (
          <p className="side-empty">No other note links here.</p>
        ) : (
          <ul className="preview-link-list">
            {linked.map(({ note: from, items }) => (
              <li key={from}>
                <a
                  className="internal-link"
                  href={pathForNote(from)}
                  data-note={from}
                >
                  {titleOfPath(from)}
                </a>
                <span className="preview-link-context">
                  {plainText(items[0]?.text ?? "")}
                </span>
              </li>
            ))}
          </ul>
        ))}
    </div>
  );
}

/** The whole note, scrolled to the result and marked there. */
function FullTab({ note, result }: { note: NoteRendered; result: Located }) {
  const box = useRef<HTMLDivElement | null>(null);
  const anchor = resultAnchor(result);
  useEffect(() => {
    const root = box.current;
    if (root === null || anchor === null) return;
    // the markdown is drawn after this render: look for the result once it is there
    let marked: HTMLElement | null = null;
    const frame = window.requestAnimationFrame(() => {
      marked = findAnchor(root, anchor);
      if (marked === null) return;
      marked.classList.add("search-hit");
      // only the preview scrolls: scrollIntoView would move the screen under the query box as well
      const pane = root.closest<HTMLElement>(".search-preview");
      if (pane === null) return;
      const offset =
        marked.getBoundingClientRect().top - pane.getBoundingClientRect().top;
      pane.scrollTop += offset - pane.clientHeight / 3;
    });
    return () => {
      window.cancelAnimationFrame(frame);
      marked?.classList.remove("search-hit");
    };
  }, [note, anchor]);
  return (
    <div ref={box} className="preview-full">
      <NoteBody note={note} />
    </div>
  );
}

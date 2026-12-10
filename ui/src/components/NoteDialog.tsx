// "Open note" on the live graph (Task 3c): the note's summary tier (its props, summary and outline) in a dialog over
// the graph, until the reading view (Task 3d) shows the note itself. Reading it here isn't logged: the hub watches.
import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, type NoteSummary, SignedOut } from "../api.ts";

export const SETTLE_MS = 500; // a click on the backdrop this soon after opening is the opening double click's tail

type Loaded = { state: "loading" } | { state: "ready"; note: NoteSummary } | { state: "failed"; message: string };

interface NoteDialogProps {
  path: string;
  title: string;
  onClose: () => void;
}

export function NoteDialog({ path, title, onClose }: NoteDialogProps) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const close = useRef<HTMLButtonElement | null>(null);
  const dialog = useRef<HTMLDivElement | null>(null);
  const openedAt = useRef(0);

  useEffect(() => {
    let live = true;
    api.summary(path).then(
      (note) => {
        if (live) setLoaded({ state: "ready", note });
      },
      (error: unknown) => {
        if (!live || error instanceof SignedOut) return;
        setLoaded({ state: "failed", message: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => {
      live = false;
    };
  }, [path]);

  useEffect(() => {
    const before = document.activeElement;
    openedAt.current = Date.now();
    close.current?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key === "Tab") {
        trapTab(event, dialog.current); // modal: Tab stays in the dialog (audit L7)
        return;
      }
      if (event.key !== "Escape") return;
      event.stopPropagation(); // the dialog closes, not the fullscreen under it
      onClose();
    };
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      if (before instanceof HTMLElement) before.focus(); // back where the reader was
    };
  }, [onClose]);

  return (
    <div
      className="note-dialog-backdrop"
      onClick={(event) => {
        // a click outside closes it, but not a quick click right after it opened (a triple click on a note)
        if (event.target === event.currentTarget && Date.now() - openedAt.current >= SETTLE_MS) onClose();
      }}
    >
      <div ref={dialog} className="note-dialog" role="dialog" aria-modal="true" aria-labelledby="note-dialog-title">
        <header className="note-dialog-header">
          <div>
            <h2 id="note-dialog-title" className="note-dialog-title">
              {title}
            </h2>
            <p className="note-dialog-path">{path}</p>
          </div>
          <button ref={close} type="button" className="icon-button" aria-label="Close" title="Close" onClick={onClose}>
            <X aria-hidden size={20} />
          </button>
        </header>
        {loaded.state === "loading" && <p className="screen-note">Loading the note…</p>}
        {loaded.state === "failed" && (
          <p className="screen-note graph-error" role="alert">
            The note didn't load: {loaded.message}
          </p>
        )}
        {loaded.state === "ready" && <Summary note={loaded.note} />}
      </div>
    </div>
  );
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])';

/** Keep Tab inside `box`: from its last control to its first, from its first (with Shift) to its last, and from
 * anywhere outside it back in. */
export function trapTab(event: KeyboardEvent, box: HTMLElement | null): void {
  if (box === null) return;
  const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)];
  const first = items[0];
  const last = items.at(-1);
  if (first === undefined || last === undefined) {
    event.preventDefault();
    return;
  }
  const active = document.activeElement;
  const inside = active !== null && box.contains(active);
  if (!inside || (event.shiftKey ? active === first : active === last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

function Summary({ note }: { note: NoteSummary }) {
  const facts: [string, string][] = [
    ["Type", note.type ?? "none"],
    ["Status", note.status ?? "none"],
    ["Updated", note.updated ?? "not set"],
    ["Size", `about ${note.tokens.toLocaleString()} tokens`],
    ["Links out", String(note.links.length)],
  ];
  if (note.aliases.length > 0) facts.push(["Also called", note.aliases.join(", ")]);
  return (
    <div className="note-dialog-body">
      <p className="note-dialog-summary">{note.summary ?? "No summary yet."}</p>
      <dl className="note-dialog-facts">
        {facts.map(([term, value]) => (
          <div key={term}>
            <dt>{term}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {note.outline.length > 0 && (
        <>
          <h3 className="note-dialog-subtitle">Outline</h3>
          <ol className="note-dialog-outline">
            {note.outline.map((section) => (
              <li key={section.line} style={{ paddingLeft: `${String((section.level - 1) * 16)}px` }}>
                {section.heading}
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  );
}

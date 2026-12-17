// The quick switcher (Task 3e): Ctrl+O (⌘O on a Mac), or the top bar's button, opens a box over the screen; typing
// finds notes by title, alias or path, fuzzily, and Enter opens the one picked. With nothing typed it lists the
// notes opened lately, then the rest, last updated first. The notes come from `GET /graph`, asked for each time it
// opens, so a note written a moment ago is there.
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, SignedOut } from "../api.ts";
import { openNote } from "../notes/current.ts";
import { type Candidate, type Hit, switcherHits } from "../notes/fuzzy.ts";
import { recentNotes } from "../notes/recent.ts";
import { foldersOf, notesOf } from "../notes/tree.ts";

type Listing =
  | { state: "loading" }
  | { state: "ready"; notes: Candidate[] }
  | { state: "failed"; message: string };

/** The shortcut, as this platform writes it. */
export function switcherShortcut(
  platform: string = navigator.platform,
): string {
  return /mac|iphone|ipad/iu.test(platform) ? "⌘O" : "Ctrl+O";
}

/** Whether a key press is the switcher's shortcut: Ctrl or ⌘ with O. On a layout whose keys aren't Latin letters (Greek,
 * Cyrillic …) `key` is the local letter, so the key in O's place counts too (audit L10); on a Latin layout only the
 * letter does, so Dvorak's Ctrl+R (in O's place) still reloads. */
export function isSwitcherKey(
  event: Pick<
    KeyboardEvent,
    "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "key" | "code"
  >,
): boolean {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey)
    return false;
  const key = event.key.toLowerCase();
  return key === "o" || (!/^[a-z]$/u.test(key) && event.code === "KeyO");
}

export function Marked({
  text,
  marks,
}: {
  text: string;
  marks: readonly number[];
}) {
  if (marks.length === 0) return <>{text}</>;
  const marked = new Set(marks);
  const parts: { text: string; mark: boolean; at: number }[] = [];
  for (const [i, char] of Array.from(text).entries()) {
    const mark = marked.has(i);
    const last = parts.at(-1);
    if (last?.mark === mark) last.text += char;
    else parts.push({ text: char, mark, at: i });
  }
  return (
    <>
      {parts.map((part) =>
        part.mark ? (
          <mark key={part.at} className="switcher-mark">
            {part.text}
          </mark>
        ) : (
          <span key={part.at}>{part.text}</span>
        ),
      )}
    </>
  );
}

function Option({
  hit,
  id,
  active,
  onPick,
  onPoint,
}: {
  hit: Hit;
  id: string;
  active: boolean;
  onPick: () => void;
  onPoint: () => void;
}) {
  const folder = foldersOf(hit.path).at(-1) ?? "";
  return (
    <li
      id={id}
      role="option"
      aria-selected={active}
      className={active ? "switcher-option is-active" : "switcher-option"}
      onMouseDown={(event) => {
        event.preventDefault(); // the focus stays in the box
      }}
      onClick={onPick}
      onMouseMove={onPoint}
    >
      <span className="switcher-title">
        <Marked
          text={hit.title}
          marks={hit.field === "title" ? hit.marks : []}
        />
      </span>
      {hit.field === "alias" && (
        <span className="switcher-alias">
          <span className="visually-hidden">alias </span>
          <Marked text={hit.text} marks={hit.marks} />
        </span>
      )}
      <span className="switcher-path">
        {hit.field === "path" ? (
          <Marked text={hit.text} marks={hit.marks} />
        ) : (
          folder
        )}
      </span>
    </li>
  );
}

export function QuickSwitcher({ onClose }: { onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState(0);
  const [listing, setListing] = useState<Listing>({ state: "loading" });
  const recent = useMemo(() => recentNotes(), []);
  const list = useRef<HTMLUListElement | null>(null);
  const ids = useId();

  useEffect(() => {
    let live = true;
    api.graph().then(
      (graph) => {
        if (!live) return;
        const notes = notesOf(graph).map((node) => ({
          path: node.path,
          title: node.title,
          aliases: node.aliases,
          updated: node.updated,
        }));
        setListing({ state: "ready", notes });
      },
      (error: unknown) => {
        if (!live || error instanceof SignedOut) return;
        setListing({
          state: "failed",
          message: error instanceof Error ? error.message : String(error),
        });
      },
    );
    return () => {
      live = false;
    };
  }, []);

  // the shell gives the focus back when the last box closes (3g audit M4)

  const hits = useMemo(
    () =>
      listing.state === "ready"
        ? switcherHits(query, listing.notes, recent)
        : [],
    [listing, query, recent],
  );
  const active = Math.min(picked, hits.length - 1);
  const optionId = (i: number) => `${ids}-option-${String(i)}`;

  useEffect(() => {
    list.current
      ?.querySelector(".is-active")
      ?.scrollIntoView({ block: "nearest" });
  }, [active, hits]);

  const pick = (hit: Hit | undefined) => {
    if (hit === undefined) return;
    onClose();
    openNote(hit.path);
  };

  const key = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    const count = hits.length;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        if (count > 0) setPicked((active + 1) % count);
        return;
      case "ArrowUp":
        event.preventDefault();
        if (count > 0) setPicked((active - 1 + count) % count);
        return;
      case "Enter":
        event.preventDefault();
        pick(hits[active]);
        return;
      case "Escape":
        event.preventDefault();
        onClose();
        return;
      case "Tab":
        event.preventDefault(); // the box is modal: the focus stays in it
        return;
    }
  };

  const status =
    listing.state === "loading"
      ? "Reading the vault…"
      : listing.state === "failed"
        ? `Couldn't list the notes: ${listing.message}`
        : listing.notes.length === 0
          ? "No notes in the vault yet."
          : hits.length === 0
            ? `No note matches “${query.trim()}”.`
            : null;

  return (
    <div
      className="switcher-backdrop"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault(); // the click outside mustn't take the focus the box gives back
        onClose();
      }}
    >
      <div
        className="switcher"
        role="dialog"
        aria-modal="true"
        aria-label="Open a note"
        onMouseDown={(event) => {
          // a click on the box (its padding, the status, the help) keeps the keys in the input (audit L10)
          if (!(event.target instanceof HTMLInputElement))
            event.preventDefault();
        }}
      >
        <input
          className="switcher-input"
          type="text"
          role="combobox"
          aria-label="Find a note"
          aria-expanded={hits.length > 0}
          aria-controls={`${ids}-list`}
          aria-autocomplete="list"
          aria-activedescendant={active >= 0 ? optionId(active) : undefined}
          placeholder="Find a note by title, alias or path"
          autoComplete="off"
          spellCheck={false}
          autoFocus // the box opens to be typed in
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPicked(0);
          }}
          onKeyDown={key}
        />
        <ul
          ref={list}
          id={`${ids}-list`}
          role="listbox"
          aria-label="Notes"
          className="switcher-list"
        >
          {hits.map((hit, i) => (
            <Option
              key={hit.path}
              hit={hit}
              id={optionId(i)}
              active={i === active}
              onPick={() => {
                pick(hit);
              }}
              onPoint={() => {
                if (i !== active) setPicked(i);
              }}
            />
          ))}
        </ul>
        {status !== null && (
          <p className="switcher-status" role="status">
            {status}
          </p>
        )}
        <p className="switcher-help" aria-hidden="true">
          <kbd>↑</kbd> <kbd>↓</kbd> to move · <kbd>Enter</kbd> to open ·{" "}
          <kbd>Esc</kbd> to close
        </p>
      </div>
    </div>
  );
}

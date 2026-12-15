// The reading view's right column (Task 3e, as in the concept art): the note's outline, each heading with what its
// section costs an agent to read in tokens, then its backlinks (the notes that link here, each with the block the
// link is in) and, opened on request, its unlinked mentions (the notes that name it without a link). A click opens
// the heading or the note; resting on a backlink previews it.
import { useState } from "react";
import { api, type Backlink, type Mention, type NoteRendered } from "../api.ts";
import { useNoteAnswer } from "../answer.ts";
import { handleNoteClick } from "../notes/clicks.ts";
import { openNote, pathForNote } from "../notes/current.ts";
import {
  bySource,
  outlineAnchors,
  plainText,
  tokenCount,
} from "../notes/reader.ts";
import { useSettledChange } from "../notes/settled.ts";
import { titleOfPath } from "../notes/tree.ts";
import { useHoverPreview } from "./NoteBody.tsx";

const folderOf = (path: string): string =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

function Sources({ found }: { found: readonly (Backlink | Mention)[] }) {
  return (
    <ul className="backlinks">
      {bySource(found).map(({ note, items }) => (
        <li key={note} className="backlink">
          <a
            className="internal-link backlink-note"
            href={pathForNote(note)}
            data-note={note}
          >
            {titleOfPath(note)}
          </a>
          {folderOf(note) !== "" && (
            <span className="backlink-folder">{folderOf(note)}</span>
          )}
          <ul className="backlink-contexts">
            {items.map((item) => (
              <li
                key={`${String(item.line)}:${"embed" in item && item.embed ? "embed" : "link"}`}
              >
                <a
                  className="backlink-context"
                  href={pathForNote(note)}
                  data-note={note}
                >
                  {plainText(item.text) || titleOfPath(note)}
                </a>
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}

export function NoteSide({ note }: { note: NoteRendered }) {
  const settled = useSettledChange();
  const linked = useNoteAnswer(note.note, settled, api.backlinks);
  const [mentionsOpen, setMentionsOpen] = useState(false);
  const mentions = useNoteAnswer(
    mentionsOpen ? note.note : null,
    settled,
    api.mentions,
  );
  const hover = useHoverPreview();
  const anchors = outlineAnchors(note.outline);
  const top = Math.min(...note.outline.map((entry) => entry.level));
  const count =
    linked?.state === "ready" ? bySource(linked.value.linked).length : null;

  return (
    <aside
      className="note-side"
      aria-label="About this note"
      onClick={(event) => {
        handleNoteClick(event, event.currentTarget);
      }}
      {...hover.handlers}
    >
      <section className="side-section" aria-labelledby="note-outline-title">
        <h2 id="note-outline-title" className="side-title">
          Outline{" "}
          <span className="side-count">{tokenCount(note.tokens)} tokens</span>
        </h2>
        {note.outline.length === 0 ? (
          <p className="side-empty">No headings.</p>
        ) : (
          <ol className="outline">
            {note.outline.map((entry, i) => (
              <li
                key={`${String(entry.line)}:${entry.heading}`}
                className={`outline-level-${String(Math.min(entry.level - top, 4))}`}
              >
                <button
                  type="button"
                  className="outline-entry"
                  onClick={() => {
                    openNote(note.note, {
                      anchor: anchors[i] ?? entry.heading,
                      replace: true,
                    });
                  }}
                >
                  <span className="outline-heading">{entry.heading}</span>
                  <span
                    className="outline-tokens"
                    title={`${String(entry.tokens)} tokens to read this section`}
                  >
                    {tokenCount(entry.tokens)}
                  </span>
                </button>
              </li>
            ))}
          </ol>
        )}
      </section>
      <section className="side-section" aria-labelledby="note-backlinks-title">
        <h2 id="note-backlinks-title" className="side-title">
          Backlinks{" "}
          {count !== null && <span className="side-count">{count}</span>}
        </h2>
        {linked === null && <p className="side-empty">Looking for links…</p>}
        {linked?.state === "failed" && (
          <p className="side-empty" role="alert">
            Couldn't find the backlinks: {linked.message}
          </p>
        )}
        {linked?.state === "ready" &&
          (linked.value.linked.length === 0 ? (
            <p className="side-empty">No other note links here.</p>
          ) : (
            <Sources found={linked.value.linked} />
          ))}
        <details
          className="side-mentions"
          onToggle={(event) => {
            setMentionsOpen(event.currentTarget.open);
          }}
        >
          <summary>Unlinked mentions</summary>
          {mentionsOpen && mentions === null && (
            <p className="side-empty">Looking for mentions…</p>
          )}
          {mentions?.state === "failed" && (
            <p className="side-empty" role="alert">
              Couldn't find the mentions: {mentions.message}
            </p>
          )}
          {mentions?.state === "ready" &&
            (mentions.value.unlinked.length === 0 ? (
              <p className="side-empty">No note names it without a link.</p>
            ) : (
              <Sources found={mentions.value.unlinked} />
            ))}
        </details>
      </section>
      {hover.preview}
    </aside>
  );
}

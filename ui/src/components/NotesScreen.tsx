// The Notes screen (Task 3e), as in the concept art: the vault's folder tree on the left, the open note in the middle
// with the Read / Edit switch (Edit comes with the editor, Phase 5) and who is editing it. The note is read again
// when it changes, follows a rename, and says so when it is deleted. Reading it here isn't logged: the hub watches.
import { FolderTree as FolderIcon, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type NoteRendered, SignedOut, type VaultGraph } from "../api.ts";
import { useNoteAnswer } from "../answer.ts";
import { useIsPhone } from "../hooks.ts";
import { useEvents } from "../live.ts";
import { closeNote, followRename, openNote, useCurrentNote } from "../notes/current.ts";
import { editingNotices, lastName, noteVersions } from "../notes/reader.ts";
import { SHAPE_KINDS, useSettledChange } from "../notes/settled.ts";
import { buildTree, foldersOf, notesOf, titleOfPath } from "../notes/tree.ts";
import { FolderTree } from "./FolderTree.tsx";
import { NoteBody } from "./NoteBody.tsx";
import { NoteSide } from "./NoteSide.tsx";

type Listing = { state: "loading" } | { state: "ready"; graph: VaultGraph } | { state: "failed"; message: string };

/** The vault's notes from `/graph`, asked again a moment after anything changes the vault. */
function useVaultListing(): Listing {
  const asked = useSettledChange(); // a burst of writes is one fetch
  const [listing, setListing] = useState<Listing>({ state: "loading" });
  useEffect(() => {
    let live = true;
    api.graph().then(
      (graph) => {
        if (live) setListing({ state: "ready", graph });
      },
      (error: unknown) => {
        if (!live || error instanceof SignedOut) return;
        const message = error instanceof Error ? error.message : String(error);
        setListing((was) => (was.state === "ready" ? was : { state: "failed", message })); // keep what was shown
      },
    );
    return () => {
      live = false;
    };
  }, [asked]);
  return listing;
}

export function NotesScreen() {
  const phone = useIsPhone();
  const open = useCurrentNote();
  const listing = useVaultListing();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(open === null ? [] : foldersOf(open)));
  const [treeShown, setTreeShown] = useState(false); // on a phone, the tree over the note
  const tree = useMemo(() => (listing.state === "ready" ? buildTree(notesOf(listing.graph)) : null), [listing]);

  // a note opened (here, from the graph, by a link) opens its folders in the tree
  const [shownFor, setShownFor] = useState(open);
  if (open !== shownFor) {
    setShownFor(open);
    const missing = open === null ? [] : foldersOf(open).filter((folder) => !expanded.has(folder));
    if (missing.length > 0) setExpanded(new Set([...expanded, ...missing]));
  }

  const toggle = useCallback((folder: string) => {
    setExpanded((was) => {
      const next = new Set(was);
      if (!next.delete(folder)) next.add(folder);
      return next;
    });
  }, []);
  const pick = useCallback((path: string) => {
    setTreeShown(false);
    openNote(path);
  }, []);

  const showTree = !phone || treeShown || open === null;
  return (
    <section className="screen notes-screen" aria-labelledby="screen-notes" data-phone={phone || undefined}>
      <h1 id="screen-notes" className="visually-hidden">
        Notes
      </h1>
      {showTree && (
        <nav className="notes-tree" aria-label="Notes">
          <header className="notes-tree-header">
            <h2 className="notes-tree-title">Notes</h2>
            {phone && open !== null && (
              <button
                type="button"
                className="icon-button"
                aria-label="Back to the note"
                title="Back to the note"
                onClick={() => {
                  setTreeShown(false);
                }}
              >
                <X size={18} aria-hidden />
              </button>
            )}
          </header>
          {listing.state === "loading" && <p className="screen-note">Loading the vault…</p>}
          {listing.state === "failed" && (
            <p className="screen-note" role="alert">
              Couldn't list the notes: {listing.message}
            </p>
          )}
          {tree !== null &&
            (tree.children.length === 0 ? (
              <p className="screen-note">The vault has no notes yet.</p>
            ) : (
              <FolderTree root={tree} open={open} expanded={expanded} onToggle={toggle} onOpen={pick} />
            ))}
        </nav>
      )}
      {open !== null && !(phone && treeShown) && (
        <NoteReader
          path={open}
          onShowTree={
            phone
              ? () => {
                  setTreeShown(true);
                }
              : null
          }
        />
      )}
      {open === null && !phone && (
        <div className="notes-empty">
          <p className="screen-note">Pick a note in the tree.</p>
        </div>
      )}
    </section>
  );
}

function NoteReader({ path: opened, onShowTree }: { path: string; onShowTree: (() => void) | null }) {
  const { events } = useEvents();
  // renamed, perhaps while another screen was in front: read it under its last name from the start, never a gone one
  const moved = useMemo(() => lastName(events, opened), [events, opened]);
  const path = moved ?? opened;
  const versions = useMemo(() => noteVersions(events, path), [events, path]);
  const shape = useSettledChange(SHAPE_KINDS); // a note created, renamed or deleted elsewhere: its links may lead elsewhere
  const note = useNoteAnswer<NoteRendered>(path, Math.max(versions.changed, shape), api.note);
  const leases = useNoteAnswer(path, versions.touched, api.leases);

  useEffect(() => {
    if (moved !== null) followRename(moved); // the Notes screen and its address take the new name, on any screen
  }, [moved]);

  const notices = leases?.state === "ready" ? editingNotices(leases.value.leases) : [];
  const gone = versions.deleted || (note?.state === "failed" && note.status === 404);
  return (
    <article className="note-reader" aria-labelledby="note-title" aria-busy={note === null}>
      <header className="note-header">
        {onShowTree !== null && (
          <button type="button" className="icon-button" aria-label="Show the folders" title="Show the folders" onClick={onShowTree}>
            <FolderIcon size={18} aria-hidden />
          </button>
        )}
        <div className="mode-switch" role="group" aria-label="Mode">
          <button type="button" className="mode-option" aria-pressed="true">
            Read
          </button>
          <button type="button" className="mode-option" aria-pressed="false" disabled title="Editing comes with the editor (Phase 5)">
            Edit
          </button>
        </div>
      </header>
      <div className="note-columns">
        <div className="note-body">
          <h1 id="note-title" className="note-title">
            {titleOfPath(path)}
          </h1>
          <div role="status">
            {notices.length > 0 && (
              <ul className="note-editing" aria-label="Being edited">
                {notices.map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
            )}
          </div>
          {note === null && <p className="screen-note">Loading the note…</p>}
          {gone ? (
            <div className="note-gone" role="alert">
              <p>This note isn't in the vault any more.</p>
              <button type="button" className="button" onClick={closeNote}>
                Close it
              </button>
            </div>
          ) : (
            note?.state === "failed" && (
              <p className="screen-note" role="alert">
                The note didn't load: {note.message}
              </p>
            )
          )}
          {!gone && note?.state === "ready" && <NoteBody note={note.value} />}
        </div>
        {!gone && note?.state === "ready" && <NoteSide note={note.value} />}
      </div>
    </article>
  );
}

// The live graph's list view (Task 3c; the list icon beside the graph's in the concept art): the notes agents are on
// now, strongest state first, each with who is on it. Picking one shows it in the side panel, as a click on the
// graph does.
import { RANK, type Ring } from "../graph/presence.ts";
import { STATE_TEXT } from "../presence.ts";

interface ActiveNotesProps {
  rings: readonly Ring[]; // the rings now, fading ones left out
  titleOf: (path: string) => string | null;
  selected: string | null;
  onPick: (path: string) => void;
}

export function ActiveNotes({
  rings,
  titleOf,
  selected,
  onPick,
}: ActiveNotesProps) {
  const rows = rings
    .map((ring) => ({ ring, title: titleOf(ring.note) ?? ring.note }))
    .sort(
      (a, b) =>
        RANK[b.ring.state] - RANK[a.ring.state] ||
        a.title.localeCompare(b.title),
    );
  if (rows.length === 0)
    return (
      <p className="screen-note active-notes-empty">
        No agent is on a note right now.
      </p>
    );
  return (
    <ul className="active-notes" aria-label="Active notes">
      {rows.map(({ ring, title }) => (
        <li key={ring.note} data-state={ring.state}>
          <button
            type="button"
            className="active-note"
            aria-pressed={ring.note === selected}
            onClick={() => {
              onPick(ring.note);
            }}
          >
            <span
              className={`active-note-ring graph-ring-${ring.state}`}
              aria-hidden
            />
            <span className="active-note-title">{title}</span>
            <span className={`active-note-state graph-state-${ring.state}`}>
              {STATE_TEXT[ring.state]}
            </span>
            <span className="active-note-agents">{ring.agents.join(", ")}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

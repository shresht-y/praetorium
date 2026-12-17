// A note's properties in the reading view (Task 3e), read-only: its frontmatter in file order, values rendered as
// Obsidian shows them (links resolved as the note's, tags as tags), then the agents who wrote the note, newest first,
// from its stored versions: each by its profile's avatar, found by name or role as the Agents screen finds it.
import { useMemo } from "react";
import { api, type NoteRendered, type NoteVersion } from "../api.ts";
import { useNoteAnswer } from "../answer.ts";
import { useEvents, useProfiles } from "../live.ts";
import { renderProperty } from "../notes/markdown.ts";
import { noteVersions } from "../notes/reader.ts";
import { Avatar } from "./Avatar.tsx";

export interface Writer {
  agent: string;
  role: string | null;
  last: string; // when it last wrote the note (ISO)
}

/** The agents who wrote a note, newest first, from its versions (newest first): each once. */
export function writersOf(versions: readonly NoteVersion[]): Writer[] {
  const found = new Map<string, Writer>();
  for (const version of versions) {
    if (version.agent === null || version.agent === "") continue;
    if (!found.has(version.agent))
      found.set(version.agent, {
        agent: version.agent,
        role: version.role,
        last: version.ts,
      });
  }
  return [...found.values()];
}

function when(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime())
    ? iso
    : at.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

const listOf = (value: string | string[]): string[] =>
  Array.isArray(value) ? value : [value];

function Value({
  name,
  value,
  note,
}: {
  name: string;
  value: string | string[];
  note: NoteRendered;
}) {
  const items = listOf(value).filter((item) => item.trim() !== "");
  if (items.length === 0) return <span className="property-empty">Empty</span>;
  if (name === "tags") {
    return (
      <>
        {items.map((tag) => (
          <span key={tag} className="tag" data-tag={tag.replace(/^#/, "")}>
            #{tag.replace(/^#/, "")}
          </span>
        ))}
      </>
    );
  }
  if (!Array.isArray(value)) {
    return (
      <span
        dangerouslySetInnerHTML={{
          __html: renderProperty(value, note.note, note.resolved),
        }}
      />
    );
  }
  return (
    <>
      {items.map((item, i) => (
        // a list may hold the same item twice: its place keeps them apart
        <span
          key={`${String(i)}:${item}`}
          className="property-item"
          dangerouslySetInnerHTML={{
            __html: renderProperty(item, note.note, note.resolved),
          }}
        />
      ))}
    </>
  );
}

export function NoteProperties({ note }: { note: NoteRendered }) {
  const { events } = useEvents();
  const { profileOf } = useProfiles();
  const changed = useMemo(
    () => noteVersions(events, note.note).changed,
    [events, note.note],
  );
  const versions = useNoteAnswer(note.note, changed, api.versions);
  const writers = useMemo(
    () =>
      versions?.state === "ready" ? writersOf(versions.value.versions) : [],
    [versions],
  );
  const entries = Object.entries(note.properties);
  if (entries.length === 0 && writers.length === 0) return null;
  return (
    <section className="note-properties" aria-label="Properties">
      {entries.length > 0 && (
        <dl className="property-list">
          {entries.map(([name, value]) => (
            <div key={name} className="property">
              <dt className="property-name">{name}</dt>
              <dd className="property-value">
                <Value name={name} value={value} note={note} />
              </dd>
            </div>
          ))}
        </dl>
      )}
      {writers.length > 0 && (
        <div className="property note-writers">
          <span className="property-name" id={`writers-${note.hash}`}>
            Written by
          </span>
          <ul className="writer-list" aria-labelledby={`writers-${note.hash}`}>
            {writers.map((writer) => {
              const match = profileOf(writer.agent, writer.role);
              return (
                <li key={writer.agent} className="writer">
                  <Avatar
                    name={writer.agent}
                    profile={match?.profile ?? null}
                    by={match?.by}
                    size="sm"
                  />
                </li>
              );
            })}
          </ul>
          <span className="writer-last">
            last by {writers[0]?.agent}, {when(writers[0]?.last ?? "")}
          </span>
        </div>
      )}
    </section>
  );
}

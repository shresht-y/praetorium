// What the reading view (Task 3e) takes from the event stream and the engine's leases: when to read the open note
// again, where a rename took it, whether it was deleted, and who is editing it. Pure, so it is tested on its own.
import type { LeaseHeld } from "../api.ts";
import type { VaultEvent } from "../event.ts";
import { GRAPH_KINDS } from "../graph/refresh.ts";

export interface NoteVersions {
  changed: number; // seq of the newest event that changed the note's text (a write, a rename, an outside edit), or 0
  touched: number; // seq of the newest event of any kind on the note (a lease, a release …), or 0
  renamedTo: string | null; // where a rename took it, when the newest event naming it is that rename
  deleted: boolean; // the newest change was the file going away outside Praetorium
}

/** The open note's state in the event feed (`events` newest first). */
export function noteVersions(events: readonly VaultEvent[], path: string | null): NoteVersions {
  const found: NoteVersions = { changed: 0, touched: 0, renamedTo: null, deleted: false };
  if (path === null) return found;
  for (const event of events) {
    if (event.kind === "rename" && event.detail.renamed_from === path && event.note !== null) {
      if (found.touched === 0) found.renamedTo = event.note; // nothing newer happened at the old name
      break;
    }
    // a rename (or a create with a shared name) that rewrote this note's links wrote to it too: its event names the
    // other note, and lists this one in `rewritten` (docs/events.md; audit M2)
    const rewrote = Array.isArray(event.detail.rewritten) && event.detail.rewritten.includes(path);
    if (event.note !== path && !rewrote) continue;
    if (found.touched === 0) found.touched = event.seq;
    if (found.changed === 0 && (rewrote || GRAPH_KINDS.has(event.kind))) {
      found.changed = event.seq;
      found.deleted = !rewrote && event.kind === "external_change" && event.detail.deleted === true;
    }
    if (found.changed !== 0) break;
  }
  return found;
}

const RENAMES_FOLLOWED = 20; // a cap, so renames that come back round can't hold the reader

/** Where renames took the note, one after another, or null when none did. The reader asks the engine only for this
 * name: a note renamed while Notes was away would otherwise be asked for under a name that is gone (a 404). */
export function lastName(events: readonly VaultEvent[], path: string): string | null {
  let at = path;
  for (let hop = 0; hop < RENAMES_FOLLOWED; hop += 1) {
    const next = noteVersions(events, at).renamedTo;
    if (next === null) break;
    at = next;
  }
  return at === path ? null : at;
}

function clock(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** "Being edited by Finch since 14:02", one line per lease on the note: what it covers, who holds it, since when. */
export function editingNotices(leases: readonly LeaseHeld[]): string[] {
  return leases.map((lease) => {
    const who = `${lease.agent} since ${clock(lease.since)}`;
    if (lease.block !== null) return `Block ^${lease.block} is being edited by ${who}`;
    if (lease.section !== null) return `§ ${lease.section} is being edited by ${who}`;
    return `Being edited by ${who}`;
  });
}

/** A line of markdown as plain words, for a backlink's context: no list marker, block ID, link brackets or emphasis;
 * a link shows its alias, else its target (`Note > Heading`). */
export function plainText(markdown: string): string {
  return markdown
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+(?:\[.\]\s+)?/u, "")
        .replace(/^\s*(?:>\s*)+/u, "")
        .replace(/^#{1,6}\s+/u, "")
        .replace(/\s\^[A-Za-z0-9-]+\s*$/u, ""),
    )
    .join(" ")
    .replace(/%%.*?%%/gu, "")
    .replace(/!?\[\[([^\]|]*)\|([^\]]*)\]\]/gu, "$2")
    .replace(/!?\[\[([^\]]*)\]\]/gu, (_, target: string) =>
      target
        .split("#")
        .map((part) => part.trim())
        .filter(Boolean)
        .join(" > "),
    )
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/(\*\*|__|==|~~)(.+?)\1/gu, "$2")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Token counts as the outline shows them: 320, 1.2k, 14k. */
export function tokenCount(n: number): string {
  if (n < 1000) return String(n);
  const k = n / 1000;
  return `${k < 10 ? k.toFixed(1).replace(/\.0$/u, "") : String(Math.round(k))}k`;
}

/** Each outline entry's anchor: its heading after those it sits under, so two headings of one name stay apart. */
export function outlineAnchors(outline: readonly { heading: string; level: number }[]): string[] {
  const above: { heading: string; level: number }[] = [];
  return outline.map((entry) => {
    while (above.length > 0 && (above.at(-1)?.level ?? 0) >= entry.level) above.pop();
    const anchor = [...above.map((a) => a.heading), entry.heading].join("#");
    above.push(entry);
    return anchor;
  });
}

/** Backlinks or mentions, by the note they are in, in the engine's order. */
export function bySource<T extends { note: string }>(items: readonly T[]): { note: string; items: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(item.note);
    if (group === undefined) groups.set(item.note, [item]);
    else group.push(item);
  }
  return [...groups].map(([note, found]) => ({ note, items: found }));
}

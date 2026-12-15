// What the log's detail panel adds to an event (Task 3g): the note's revision number, and the links out to legion's
// run records and Grafana from the engine's `--link` templates (`GET /health`'s `links`, docs/http-api.md).
import type { NoteVersion } from "../api.ts";
import type { VaultEvent } from "../event.ts";

export interface LinkTemplate {
  name: string;
  template: string;
}

export interface LinkOut {
  name: string;
  label: string;
  url: string;
}

const LABELS: Readonly<Record<string, string>> = {
  run: "Run record",
  grafana: "Grafana",
};
export const AROUND_MS = 5 * 60_000; // `{from}` and `{to}`: this long before and after the event

/** A template filled in for an event, each value URL-encoded; null if the result isn't an http(s) URL. The engine
 * checked the template at start (linkouts.py), so its host is fixed; this checks again, in case. */
export function fillLink(template: string, event: VaultEvent): string | null {
  const at = Date.parse(event.ts);
  const values: Record<string, string> = {
    agent: event.agent,
    role: event.role,
    session: event.session,
    note: event.note ?? "",
    seq: String(event.seq),
    ts: event.ts,
    from: Number.isFinite(at) ? String(at - AROUND_MS) : "",
    to: Number.isFinite(at) ? String(at + AROUND_MS) : "",
  };
  const url = template.replace(
    /\{\{|\}\}|\{([a-z]+)\}/gu,
    (whole, name: string | undefined) => {
      if (whole === "{{") return "{";
      if (whole === "}}") return "}";
      const value = name === undefined ? undefined : values[name];
      return value === undefined ? whole : encodeURIComponent(value);
    },
  );
  // a value of `.` or `..` alone in a path segment would move the link to another path on its host (3g audit L4);
  // no encoding stops that (the URL standard reads `%2E%2E` as `..` too), so such a link is left out
  const path = (url.split(/[?#]/u, 1)[0] ?? "").replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/iu, "");
  if (path.split("/").some((segment) => /^(?:\.|%2e){1,2}$/iu.test(segment)))
    return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? url
      : null;
  } catch {
    return null;
  }
}

/** The event's links out, in the engine's order: "Run record", "Grafana", else the link's own name. */
export function linksFor(
  templates: readonly LinkTemplate[],
  event: VaultEvent,
): LinkOut[] {
  const links: LinkOut[] = [];
  for (const { name, template } of templates) {
    const url = fillLink(template, event);
    if (url !== null)
      links.push({
        name,
        label: Object.hasOwn(LABELS, name) ? (LABELS[name] ?? name) : name, // not `constructor` (3g audit L3)
        url,
      });
  }
  return links;
}

/** Kinds whose `detail.hash` is the version they stored. */
const WROTE: ReadonlySet<string> = new Set([
  "append",
  "supersede",
  "set-props",
  "create",
  "draft",
  "write",
  "rename",
  "migration",
  "external_change",
]);

/** The note's revision as of the event: for a write, the version it stored (its hash, the nearest in time when a
 * text came back); for anything else, the newest version at or before it. Null when the versions given don't say
 * (a note with no history, or one older than the page asked for). */
export function revisionAt(
  versions: readonly NoteVersion[],
  event: VaultEvent,
): number | null {
  const at = Date.parse(event.ts);
  const hash = event.detail.hash;
  if (WROTE.has(event.kind) && typeof hash === "string") {
    let best: NoteVersion | null = null;
    for (const version of versions) {
      if (version.hash !== hash) continue;
      if (
        best === null ||
        Math.abs(Date.parse(version.ts) - at) <
          Math.abs(Date.parse(best.ts) - at)
      )
        best = version;
    }
    return best?.revision ?? null;
  }
  const before = versions.find((version) => Date.parse(version.ts) <= at); // newest first
  return before?.revision ?? null;
}

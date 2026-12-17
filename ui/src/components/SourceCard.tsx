// A source's card at the top of the reading view (Task 3i): what kind of source it is, when it was retrieved, and its
// link. A source (`type: source`, docs/schema.md "Sources") is a summary of an outside source plus its link; its
// backlinks, in the side column, are the bullets that cite it. Only a web address (http or https) becomes a link,
// opened in a new tab; anything else, such as the repo path of a fleet report, is shown as text, never followed.
import {
  ClipboardList,
  Code,
  FileText,
  type LucideIcon,
  MessagesSquare,
  Newspaper,
  Quote,
} from "lucide-react";
import type { NoteRendered } from "../api.ts";

const KINDS: Record<string, { label: string; icon: LucideIcon }> = {
  article: { label: "Article", icon: Newspaper },
  paper: { label: "Paper", icon: FileText },
  gist: { label: "Gist", icon: Code },
  report: { label: "Report", icon: ClipboardList },
  conversation: { label: "Conversation", icon: MessagesSquare },
};

/** A property's single text value, or null (missing, blank or a list). */
function single(value: string | string[] | undefined): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** `url` as a web address the card may link to, or null: only http and https, so never `javascript:` or a file. */
export function webAddress(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.href
      : null;
  } catch {
    return null; // a repo path, a run record or anything else that isn't an absolute URL
  }
}

/** `YYYY-MM-DD` as a day that exists, or null: `Date` would roll 2026-02-30 over to March 2 (audit 3i L3). */
export function realDay(text: string): Date | null {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (parts === null) return null;
  const [year, month, day] = parts.slice(1).map(Number) as [
    number,
    number,
    number,
  ];
  const at = new Date(year, month - 1, day); // local midnight: the day as written, whatever the time zone
  return at.getFullYear() === year &&
    at.getMonth() === month - 1 &&
    at.getDate() === day
    ? at
    : null;
}

export function SourceCard({ note }: { note: NoteRendered }) {
  const props = note.properties;
  if (single(props.type) !== "source") return null;
  const kind = single(props.kind);
  const known = kind === null ? undefined : KINDS[kind];
  const Icon = known?.icon ?? Quote;
  const retrieved = single(props.retrieved);
  const day = retrieved === null ? null : realDay(retrieved);
  const url = single(props.url);
  const web = url === null ? null : webAddress(url);
  return (
    <section className="source-card" aria-label="Source">
      <p className="source-meta">
        <span className="source-kind">
          <Icon size={14} aria-hidden />
          {known?.label ?? kind ?? "Source"}
        </span>
        {retrieved !== null && (
          <span className="source-retrieved">
            retrieved{" "}
            {day !== null ? (
              <time dateTime={retrieved}>
                {day.toLocaleDateString([], { dateStyle: "medium" })}
              </time>
            ) : (
              <span className="source-date-text">{retrieved}</span> // as written, never another day
            )}
          </span>
        )}
      </p>
      {url !== null &&
        (web !== null ? (
          <a
            className="source-link external-link"
            href={web}
            target="_blank"
            rel="noopener noreferrer"
          >
            {url}
          </a>
        ) : (
          <code className="source-link source-path">{url}</code>
        ))}
    </section>
  );
}

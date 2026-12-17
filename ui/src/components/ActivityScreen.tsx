// The activity log (Task 3g): the vault's events in words, newest first, filtered by agent, note, kind and time, as
// in the concept art. The rows come from `GET /events` with the filters, a page at a time ("Load older"); events that
// arrive afterwards join at the top when they pass the same filters (`matches`, the engine's rule). Picking a row
// opens its detail: the event in a sentence, the note's revision then, Open note, and the links out to legion's run
// records and Grafana that the engine was given (`serve --link`).
import { ChevronDown } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  type LinkTemplate,
  linksFor,
  revisionAt,
} from "../activity/details.ts";
import {
  type EventQuery,
  filtersFromSearch,
  initialFilters,
  KIND_GROUPS,
  logUrl,
  type LogFilters,
  matches,
  PATH,
  queryOf,
  RANGES,
  type RangeId,
  rememberFilters,
} from "../activity/filters.ts";
import { useLinkTemplates } from "../activity/links.ts";
import { useLiveRows } from "../activity/tail.ts";
import { openAgent } from "../agents/current.ts";
import { type AgentProfile, api } from "../api.ts";
import { clock } from "../clock.ts";
import type { VaultEvent } from "../event.ts";
import { usePresence, useProfiles } from "../live.ts";
import { onAddressChange } from "../navigate.ts";
import { openNote } from "../notes/current.ts";
import type { Match } from "../profiles.ts";
import { screen } from "../screens.ts";
import { KIND_NAMES, wording } from "../wording.ts";
import { Avatar } from "./Avatar.tsx";

export const PAGE = 200; // events asked for at a time
export const ROWS = 500; // the rows new events grow the log to; the oldest then go, for "Load older" to bring back

const firstPage = (query: EventQuery) =>
  api.eventLog({ ...query, limit: PAGE }).then(({ events }) => events);

const noteName = (path: string) =>
  (path.split("/").at(-1) ?? path).replace(/\.md$/u, "");

type Page =
  | { status: "loading" }
  | { status: "failed"; message: string }
  | { status: "ready"; rows: VaultEvent[]; more: boolean };

interface Log {
  rows: VaultEvent[]; // newest first: the live tail, then the pages asked for
  page: Page;
  older: () => void;
  loadingOlder: boolean;
}

/** The log's rows for a query (made when the filters were set: `since` is then): pages of `GET /events`, and the
 * stream's newer events that pass it, kept by the log itself (`useLiveRows`, 3g audit M2). A new query object asks
 * again, a retry included. */
function useLog(query: EventQuery): Log {
  const { rows: live, extend } = useLiveRows(
    query,
    firstPage,
    matches,
    PAGE,
    ROWS,
  );
  const [loadingOlder, setLoadingOlder] = useState(false);
  const page: Page =
    live.status === "ready"
      ? { status: "ready", rows: live.rows, more: live.full }
      : live;

  const older = () => {
    if (live.status !== "ready" || loadingOlder) return;
    const oldest = live.rows.at(-1);
    if (oldest === undefined) return;
    setLoadingOlder(true);
    api.eventLog({ ...query, before: oldest.seq, limit: PAGE }).then(
      ({ events: more }) => {
        setLoadingOlder(false);
        extend(more, more.length === PAGE);
      },
      () => {
        setLoadingOlder(false); // the button stays: try again
      },
    );
  };
  return {
    rows: page.status === "ready" ? page.rows : [],
    page,
    older,
    loadingOlder,
  };
}

function FilterMenu({
  label,
  value,
  onChange,
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  return (
    <label className="filter-menu">
      <span className="visually-hidden">{label}</span>
      <select
        className="filter-menu-select"
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      >
        {children}
      </select>
      <ChevronDown size={16} aria-hidden className="filter-menu-chevron" />
    </label>
  );
}

const byName = (a: string, b: string) =>
  a.localeCompare(b, undefined, { sensitivity: "base" });

function Filters({
  filters,
  onChange,
  rows,
}: {
  filters: LogFilters;
  onChange: (f: LogFilters) => void;
  rows: readonly VaultEvent[];
}) {
  const { profiles } = useProfiles();
  const present = usePresence();
  const agents = useMemo(() => {
    const names = new Map<string, string>(); // folded -> as written
    for (const name of [
      ...profiles.map((p) => p.name),
      ...present.map((a) => a.agent),
      ...rows.map((e) => e.agent),
    ]) {
      if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
    if (filters.agent !== null)
      names.set(filters.agent.toLowerCase(), filters.agent);
    return [...names.values()].sort(byName);
  }, [profiles, present, rows, filters.agent]);
  const notes = useMemo(() => {
    const paths = new Set(
      rows.flatMap((e) => (e.note === null ? [] : [e.note])),
    );
    if (filters.note !== null) paths.add(filters.note);
    return [...paths].sort((a, b) => byName(noteName(a), noteName(b)));
  }, [rows, filters.note]);
  const kinds = filters.kinds.join(",");
  const known =
    kinds === "" ||
    KIND_GROUPS.some((g) => g.kinds.join(",") === kinds) ||
    Object.hasOwn(KIND_NAMES, kinds); // its own names only: not `constructor` (3g audit L3)
  return (
    <div className="log-filters" role="group" aria-label="Filters">
      <FilterMenu
        label="Agent"
        value={filters.agent ?? ""}
        onChange={(v) => {
          onChange({ ...filters, agent: v || null });
        }}
      >
        <option value="">All agents</option>
        {agents.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </FilterMenu>
      <FilterMenu
        label="Note"
        value={filters.note ?? ""}
        onChange={(v) => {
          onChange({ ...filters, note: v || null });
        }}
      >
        <option value="">All notes</option>
        {notes.map((path) => (
          <option key={path} value={path} title={path}>
            {noteName(path)}
          </option>
        ))}
      </FilterMenu>
      <FilterMenu
        label="Kind"
        value={kinds}
        onChange={(v) => {
          onChange({ ...filters, kinds: v === "" ? [] : v.split(",") });
        }}
      >
        <option value="">All kinds</option>
        {!known && (
          <option value={kinds}>Kinds: {filters.kinds.join(", ")}</option>
        )}
        {KIND_GROUPS.map((group) => (
          <option key={group.label} value={group.kinds.join(",")}>
            {group.label}
          </option>
        ))}
        <optgroup label="One kind">
          {Object.entries(KIND_NAMES).map(([kind, name]) => (
            <option key={kind} value={kind}>
              {name}
            </option>
          ))}
        </optgroup>
      </FilterMenu>
      <FilterMenu
        label="Time"
        value={filters.range}
        onChange={(v) => {
          onChange({ ...filters, range: v as RangeId });
        }}
      >
        {RANGES.map((range) => (
          <option key={range.id} value={range.id}>
            {range.label}
          </option>
        ))}
      </FilterMenu>
    </div>
  );
}

const DETAIL_ID = "log-detail";

/** The picked event's detail. It takes the focus when an event is picked, since it is drawn after the whole table
 * (beside it on a wide screen); Close or Escape gives it back to the row (3g audit L6). */
function Detail({
  event,
  match,
  links,
  filters,
  onFilter,
  onClose,
}: {
  event: VaultEvent;
  match: Match<AgentProfile> | null;
  links: readonly LinkTemplate[];
  filters: LogFilters;
  onFilter: (f: LogFilters) => void;
  onClose: () => void;
}) {
  const words = wording(event);
  const heading = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    heading.current?.focus();
  }, [event.seq]);
  const [revision, setRevision] = useState<{
    seq: number;
    n: number | null;
  } | null>(null);
  useEffect(() => {
    if (event.note === null) return;
    let live = true;
    api.versions(event.note, 1000).then(
      ({ versions }) => {
        if (live)
          setRevision({ seq: event.seq, n: revisionAt(versions, event) });
      },
      () => undefined, // a note renamed or deleted since: no number
    );
    return () => {
      live = false;
    };
  }, [event]);
  const n = revision?.seq === event.seq ? revision.n : null;
  const out = linksFor(links, event);
  return (
    <section
      id={DETAIL_ID}
      className="log-detail"
      aria-label="Event detail"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <Avatar
        name={event.agent}
        profile={match?.profile ?? null}
        by={match?.by}
        size="lg"
        decorative
      />
      <div className="log-detail-body">
        <h2 className="log-detail-title" ref={heading} tabIndex={-1}>
          {words.title}
        </h2>
        <p className="log-detail-sentence">{words.sentence}</p>
        <p className="log-detail-meta">
          {event.note !== null && (
            <span title={event.note}>{noteName(event.note)}</span>
          )}
          {n !== null && <span>Revision {n}</span>}
          <time dateTime={event.ts}>{new Date(event.ts).toLocaleString()}</time>
          {event.session !== "" && <span>Session {event.session}</span>}
        </p>
        <div className="log-detail-actions">
          <button type="button" className="button" onClick={onClose}>
            Close
          </button>
          {out.map((link) => (
            <a
              key={link.name}
              className="button"
              href={link.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              {link.label} ↗
            </a>
          ))}
          <button
            type="button"
            className="button"
            onClick={() => {
              openAgent(event.agent);
            }}
          >
            {event.agent}’s page
          </button>
          {filters.agent === null && (
            <button
              type="button"
              className="button"
              onClick={() => {
                onFilter({ ...filters, agent: event.agent });
              }}
            >
              Only {event.agent}
            </button>
          )}
          {event.note !== null && filters.note === null && (
            <button
              type="button"
              className="button"
              onClick={() => {
                onFilter({ ...filters, note: event.note });
              }}
            >
              Only this note
            </button>
          )}
          {event.note !== null && (
            <button
              type="button"
              className="button button-primary"
              onClick={() => {
                if (event.note !== null) openNote(event.note);
              }}
            >
              Open note
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

/** The filters, and the query they made when they were set (a range's start is then). */
function viewOf(filters: LogFilters): {
  filters: LogFilters;
  query: EventQuery;
} {
  return { filters, query: queryOf(filters, Date.now()) };
}

export function ActivityScreen() {
  const [view, setView] = useState(() => viewOf(initialFilters()));
  const { filters } = view;
  const setFilters = (next: LogFilters) => {
    setView(viewOf(next));
  };
  const retry = () => {
    setView(viewOf(filters));
  };
  useEffect(() => {
    rememberFilters(filters);
  }, [filters]);
  const links = useLinkTemplates();
  // the address changed while the log stays open in its pane (Back, or a link from an agent page): its filters
  useEffect(
    () =>
      onAddressChange(() => {
        if (location.pathname !== PATH) return;
        const named = filtersFromSearch(location.search);
        setView((v) =>
          logUrl(v.filters) === logUrl(named) ? v : viewOf(named),
        );
      }),
    [],
  );
  const log = useLog(view.query);
  const { profileOf } = useProfiles();
  const [picked, setPicked] = useState<number | null>(null);
  const event = log.rows.find((row) => row.seq === picked) ?? null;
  const { title } = screen("activity");
  const filtered =
    filters.agent !== null || filters.note !== null || filters.kinds.length > 0;
  return (
    <section className="screen activity" aria-labelledby="screen-activity">
      <header className="log-header">
        <h1 id="screen-activity" className="screen-title">
          {title}
        </h1>
        <Filters filters={filters} onChange={setFilters} rows={log.rows} />
      </header>
      {log.page.status === "loading" && <p className="panel-empty">Loading…</p>}
      {log.page.status === "failed" && (
        <p className="panel-empty" role="alert">
          The log couldn't be read: {log.page.message}{" "}
          <button type="button" className="button" onClick={retry}>
            Try again
          </button>
        </p>
      )}
      {log.page.status === "ready" && log.rows.length === 0 && (
        <p className="panel-empty">
          No events match these filters.{" "}
          {filtered && (
            <button
              type="button"
              className="button"
              onClick={() => {
                setFilters({ ...filters, agent: null, note: null, kinds: [] });
              }}
            >
              Clear filters
            </button>
          )}
        </p>
      )}
      {log.rows.length > 0 && (
        <table className="log-table">
          <caption className="visually-hidden">Events, newest first</caption>
          <thead>
            <tr>
              <th scope="col">Time</th>
              <th scope="col">Agent</th>
              <th scope="col">Event</th>
              <th scope="col">Note</th>
            </tr>
          </thead>
          <tbody>
            {log.rows.map((row) => {
              const match = profileOf(row.agent, row.role);
              const isPicked = row.seq === picked;
              return (
                <tr
                  key={row.seq}
                  className={isPicked ? "log-row is-picked" : "log-row"}
                  onClick={() => {
                    setPicked(isPicked ? null : row.seq);
                  }}
                >
                  <td className="log-time">
                    <time dateTime={row.ts}>{clock(row.ts)}</time>
                  </td>
                  <td className="log-agent">
                    <Avatar
                      name={row.agent}
                      profile={match?.profile ?? null}
                      by={match?.by}
                      size="sm"
                      decorative
                    />
                    <span>{row.agent}</span>
                  </td>
                  <td className="log-event">
                    <button
                      type="button"
                      className="log-pick"
                      data-seq={row.seq}
                      aria-expanded={isPicked}
                      aria-controls={isPicked ? DETAIL_ID : undefined}
                    >
                      {wording(row).title}
                    </button>
                  </td>
                  <td className="log-note" title={row.note ?? undefined}>
                    {row.note === null
                      ? ""
                      : noteName(row.note) +
                        (row.section === null ? "" : ` › ${row.section}`)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {log.page.status === "ready" && log.page.more && (
        <button
          type="button"
          className="button log-older"
          onClick={log.older}
          disabled={log.loadingOlder}
        >
          {log.loadingOlder ? "Loading…" : "Load older"}
        </button>
      )}
      {event !== null && (
        <Detail
          event={event}
          match={profileOf(event.agent, event.role)}
          links={links}
          filters={filters}
          onFilter={setFilters}
          onClose={() => {
            setPicked(null);
            document
              .querySelector<HTMLElement>(`.log-pick[data-seq="${String(event.seq)}"]`)
              ?.focus();
          }}
        />
      )}
    </section>
  );
}

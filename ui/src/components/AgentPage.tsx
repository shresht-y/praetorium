// An agent's page (Task 3g, `/app/agents/<name>`): who it is (its profile: avatar, title, summary, whom it reports to,
// its color), what it is doing now (its state, its edit locks and waits), its recent sessions and edits, and the way
// to its profile note in the graph and to its whole history in the log. An agent seen without a profile gets a page
// too, from what it did; one whose profile was found by its role is shown so, never as that profile's agent (3b L5).
import { linksFor, type LinkTemplate } from "../activity/details.ts";
import {
  DEFAULT_FILTERS,
  KIND_GROUPS,
  logUrl,
  matches,
  sinceOf,
} from "../activity/filters.ts";
import { useLiveRows } from "../activity/tail.ts";
import { useLinkTemplates } from "../activity/links.ts";
import { openAgent } from "../agents/current.ts";
import { type AgentProfile, api } from "../api.ts";
import { clock } from "../clock.ts";
import type { VaultEvent } from "../event.ts";
import { showInGraph } from "../graph/address.ts";
import { useNow, usePresence, useProfiles } from "../live.ts";
import { timeLeft, useLocks } from "../locks.ts";
import { go } from "../navigate.ts";
import { openNote } from "../notes/current.ts";
import { safeColor } from "../profiles.ts";
import { wording } from "../wording.ts";
import { Avatar } from "./Avatar.tsx";

export const HISTORY = 1000; // the agent's events asked for: its last 30 days, at most this many
export const RECENT_EDITS = 20;
export const RECENT_SESSIONS = 10;
const WRITES: ReadonlySet<string> = new Set(
  KIND_GROUPS.find((group) => group.label === "Writes")?.kinds ?? [],
);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase(); // the engine's rule for names
const noteName = (path: string) =>
  (path.split("/").at(-1) ?? path).replace(/\.md$/u, "");

type History =
  | { status: "loading" }
  | { status: "failed"; message: string }
  | { status: "ready"; events: VaultEvent[]; capped: string | null }; // capped: the oldest event read, at the cap

const historyOf = (name: string) =>
  api
    .eventLog({ agent: name, since: sinceOf("30d", Date.now()), limit: HISTORY })
    .then(({ events }) => events);
const byAgent = (event: VaultEvent, name: string) => matches(event, { agent: name });

/** The agent's events of the last 30 days, newest first: one `GET /events` when the page opens, and the stream's
 * newer ones after it, kept by the page itself (`useLiveRows`, 3g audit M2). */
function useHistory(name: string): History {
  const { rows } = useLiveRows(name, historyOf, byAgent, HISTORY, HISTORY);
  if (rows.status !== "ready") return rows;
  // a full page, or one new events trimmed: older events of the 30 days are left out, so the counts start at the
  // oldest one read
  const capped = rows.full ? (rows.rows.at(-1)?.ts ?? null) : null;
  return { status: "ready", events: rows.rows, capped };
}

interface Session {
  session: string;
  role: string;
  first: string;
  last: VaultEvent; // newest first: the session's last event, for its links out
  events: number;
  notes: number;
  writes: number;
}

/** The agent's sessions in `events` (newest first), the latest first. */
export function sessionsOf(events: readonly VaultEvent[]): Session[] {
  const found = new Map<string, Session & { seen: Set<string> }>();
  for (const event of events) {
    const key = event.session;
    let session = found.get(key);
    if (session === undefined) {
      session = {
        session: key,
        role: event.role,
        first: event.ts,
        last: event,
        events: 0,
        notes: 0,
        writes: 0,
        seen: new Set(),
      };
      found.set(key, session);
    }
    session.first = event.ts; // older as it goes
    session.events += 1;
    if (WRITES.has(event.kind)) session.writes += 1;
    if (event.note !== null) session.seen.add(event.note);
  }
  return [...found.values()].map(({ seen, ...session }) => ({
    ...session,
    notes: seen.size,
  }));
}

function seconds(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${String(s)} s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${String(m)} min` : `${String(Math.round(m / 60))} h`;
}

function Locks({ name, now }: { name: string; now: number }) {
  const all = useLocks();
  if (all === null) return null;
  const locks = {
    held: all.held.filter((l) => same(l.agent, name)),
    waiting: all.waiting.filter((w) => same(w.agent, name)),
  };
  if (locks.held.length === 0 && locks.waiting.length === 0)
    return (
      <p className="panel-empty">Holds no edit lock and waits for none.</p>
    );
  return (
    <ul className="agent-locks">
      {locks.held.map((lease) => (
        <li key={lease.lease}>
          Holds the edit lock on{" "}
          <button
            type="button"
            className="link-button"
            onClick={() => {
              openNote(lease.note);
            }}
          >
            {lease.scope}
          </button>{" "}
          <span className="agent-muted">
            for {seconds(timeLeft(lease.expires, now))} more
          </span>
        </li>
      ))}
      {locks.waiting.map((waiter) => (
        <li key={waiter.ticket}>
          Waiting for{" "}
          <button
            type="button"
            className="link-button"
            onClick={() => {
              openNote(waiter.note);
            }}
          >
            {waiter.scope}
          </button>{" "}
          <span className="agent-muted">
            for {seconds(now - Date.parse(waiter.since))}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Sessions({
  events,
  links,
}: {
  events: readonly VaultEvent[];
  links: readonly LinkTemplate[];
}) {
  const sessions = sessionsOf(events).slice(0, RECENT_SESSIONS);
  if (sessions.length === 0)
    return <p className="panel-empty">No sessions in the last 30 days.</p>;
  return (
    <table className="log-table agent-sessions">
      <caption className="visually-hidden">
        Recent sessions, latest first
      </caption>
      <thead>
        <tr>
          <th scope="col">Session</th>
          <th scope="col">When</th>
          <th scope="col">Events</th>
          <th scope="col">Links</th>
        </tr>
      </thead>
      <tbody>
        {sessions.map((session) => (
          <tr key={session.session}>
            <td>
              <span className="agent-session">
                {session.session || "(none)"}
              </span>
              <span className="agent-muted"> · {session.role}</span>
            </td>
            <td className="log-time">
              {clock(session.first)} – {clock(session.last.ts)}
            </td>
            <td>
              {session.events} events · {session.notes}{" "}
              {session.notes === 1 ? "note" : "notes"} · {session.writes}{" "}
              {session.writes === 1 ? "write" : "writes"}
            </td>
            <td>
              {linksFor(links, session.last).map((link) => (
                <a
                  key={link.name}
                  className="agent-link"
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {link.label} ↗
                </a>
              ))}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Edits({ events }: { events: readonly VaultEvent[] }) {
  const edits = events
    .filter((event) => WRITES.has(event.kind))
    .slice(0, RECENT_EDITS);
  if (edits.length === 0)
    return <p className="panel-empty">No edits in the last 30 days.</p>;
  return (
    <ul className="agent-edits">
      {edits.map((event) => (
        <li key={event.seq}>
          <time className="log-time" dateTime={event.ts}>
            {clock(event.ts)}
          </time>
          <span>{wording(event).title}</span>
          {event.note !== null && (
            <button
              type="button"
              className="link-button"
              title={event.note}
              onClick={() => {
                if (event.note !== null) openNote(event.note);
              }}
            >
              {noteName(event.note)}
              {event.section === null ? "" : ` › ${event.section}`}
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

function Fact({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <div className="agent-fact">
      <dt>{term}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function AgentPage({ name }: { name: string }) {
  const { profiles, profileOf } = useProfiles();
  const now = useNow();
  const presence =
    usePresence().find((agent) => same(agent.agent, name)) ?? null;
  const history = useHistory(name);
  const events = history.status === "ready" ? history.events : [];
  const shown =
    presence?.agent ??
    events[0]?.agent ??
    profiles.find((p) => same(p.name, name))?.name ??
    name;
  const role = presence?.role ?? events[0]?.role ?? null;
  const match = profileOf(shown, role);
  const own: AgentProfile | null = match?.by === "name" ? match.profile : null;
  const lent: AgentProfile | null = match?.by === "role" ? match.profile : null;
  const color = safeColor(own?.color);
  const reports = own?.reports_to ?? null;
  const team =
    own === null
      ? []
      : profiles.filter(
          (p) => p.reports_to !== null && same(p.reports_to, own.name),
        );
  const links = useLinkTemplates();
  const inGraph = own?.path ?? presence?.note ?? null;
  const unknown =
    own === null &&
    history.status === "ready" &&
    events.length === 0 &&
    presence === null;
  return (
    <section className="screen agent-page" aria-labelledby="agent-name">
      <button
        type="button"
        className="link-button agent-back"
        onClick={() => {
          openAgent(null);
        }}
      >
        ← All agents
      </button>
      <header
        className="agent-head"
        style={color === null ? undefined : { borderColor: color }}
      >
        <Avatar
          name={shown}
          profile={match?.profile ?? null}
          by={match?.by}
          size="lg"
        />
        <div className="agent-head-body">
          <h1 id="agent-name" className="screen-title">
            {own?.name ?? shown}
          </h1>
          <p className="agent-title">
            {own?.title ?? own?.role ?? role ?? ""}
            {own !== null && !own.active && (
              <span className="agent-muted"> · retired</span>
            )}
          </p>
          {own?.summary !== null && own?.summary !== undefined && (
            <p className="agent-summary">{own.summary}</p>
          )}
          <dl className="agent-facts">
            {role !== null && <Fact term="Role">{role}</Fact>}
            {reports !== null && (
              <Fact term="Reports to">
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    openAgent(reports);
                  }}
                >
                  {reports}
                </button>
              </Fact>
            )}
            {color !== null && (
              <Fact term="Color">
                <span
                  className="agent-swatch"
                  style={{ background: color }}
                  aria-hidden="true"
                />{" "}
                {color}
              </Fact>
            )}
            {own !== null && (
              <Fact term="Profile">
                <button
                  type="button"
                  className="link-button"
                  title={own.path}
                  onClick={() => {
                    openNote(own.path);
                  }}
                >
                  {noteName(own.path)}
                </button>
              </Fact>
            )}
          </dl>
          <div className="log-detail-actions">
            {inGraph !== null && (
              <button
                type="button"
                className="button"
                onClick={() => {
                  showInGraph(inGraph);
                }}
              >
                View in graph
              </button>
            )}
            <button
              type="button"
              className="button"
              onClick={() => {
                go(logUrl({ ...DEFAULT_FILTERS, agent: shown, range: "30d" }));
              }}
            >
              All activity in the log
            </button>
          </div>
        </div>
      </header>
      {lent !== null && (
        <p className="screen-note">
          No profile of its own: shown with {lent.name}’s look, found by its
          role ({role}).
        </p>
      )}
      {own === null && lent === null && !unknown && (
        <p className="screen-note">
          No profile yet: add a note with <code>type: agent</code> named{" "}
          <code>{shown}</code>, usually in <code>Agents/</code>.
        </p>
      )}
      {unknown && (
        <p className="screen-note">
          No agent called {name} has done anything in the last 30 days.
        </p>
      )}

      <section aria-labelledby="agent-now" className="panel">
        <h2 id="agent-now" className="panel-title">
          Now
        </h2>
        <p>
          {presence === null ? (
            "Not seen in the last hour."
          ) : (
            <>
              <span className={`agent-state state-${presence.state}`}>
                {presence.state}
              </span>
              {presence.note !== null && (
                <>
                  {" "}
                  on{" "}
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => {
                      if (presence.note !== null) openNote(presence.note);
                    }}
                  >
                    {noteName(presence.note)}
                    {presence.section === null ? "" : ` › ${presence.section}`}
                  </button>
                </>
              )}
              <span className="agent-muted">
                {" "}
                · last seen {clock(presence.ts, now)}
              </span>
            </>
          )}
        </p>
        <Locks name={name} now={now} />
      </section>

      {history.status === "loading" && <p className="panel-empty">Loading…</p>}
      {history.status === "failed" && (
        <p className="panel-empty" role="alert">
          Its history couldn't be read: {history.message}
        </p>
      )}
      {history.status === "ready" && (
        <>
          <section aria-labelledby="agent-sessions" className="panel">
            <h2 id="agent-sessions" className="panel-title">
              Recent sessions
            </h2>
            {history.capped !== null && (
              <p className="screen-note">
                Counted from its latest {HISTORY.toLocaleString()} events, back
                to {clock(history.capped, now)}: its oldest session here may
                have begun earlier. The log has every event.
              </p>
            )}
            <Sessions events={events} links={links} />
          </section>
          <section aria-labelledby="agent-edits" className="panel">
            <h2 id="agent-edits" className="panel-title">
              Recent edits
            </h2>
            <Edits events={events} />
          </section>
        </>
      )}
      {team.length > 0 && (
        <section aria-labelledby="agent-team" className="panel">
          <h2 id="agent-team" className="panel-title">
            Reporting to {own?.name ?? shown}
          </h2>
          <ul className="agent-team">
            {team.map((p) => (
              <li key={p.path}>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    openAgent(p.name);
                  }}
                >
                  <Avatar name={p.name} profile={p} size="sm" decorative />{" "}
                  {p.name}
                </button>
                <span className="agent-muted"> {p.title ?? p.role ?? ""}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

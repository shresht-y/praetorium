import type { VaultEvent } from "../event.ts";
import { useEvents, usePresence } from "../live.ts";
import { screen } from "../screens.ts";

/** 14:03:27, in the browser's time zone. */
export function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

function where(note: string | null, section: string | null): string {
  if (note === null) return "";
  return section === null ? note : `${note} › ${section}`;
}

function FeedRow({ event }: { event: VaultEvent }) {
  return (
    <li className="feed-row">
      <time className="feed-time" dateTime={event.ts}>
        {clock(event.ts)}
      </time>
      <span className="feed-agent">{event.agent}</span>
      <span className="feed-kind">{event.kind}</span>
      <span className="feed-where">{where(event.note, event.section)}</span>
    </li>
  );
}

/** The activity screen, as far as Task 3a goes: who is doing what now, and the live feed. The full log, with its
 * filters, is Task 3f. */
export function ActivityScreen() {
  const { events } = useEvents();
  const agents = usePresence();
  const { title, builtIn } = screen("activity");
  return (
    <section className="screen activity" aria-labelledby="screen-activity">
      <h1 id="screen-activity" className="screen-title">
        {title}
      </h1>
      <p className="screen-note">The live feed. Filters and the full log come in {builtIn}.</p>
      <div className="activity-columns">
        <section aria-labelledby="agents-now" className="panel">
          <h2 id="agents-now" className="panel-title">
            Agents now
          </h2>
          {agents.length === 0 ? (
            <p className="panel-empty">No agents in the last hour.</p>
          ) : (
            <ul className="presence-list">
              {agents.map((agent) => (
                <li key={agent.agent} className={`presence-row state-${agent.state}`}>
                  <span className="presence-dot" aria-hidden="true" />
                  <span className="presence-agent">{agent.agent}</span>
                  <span className="presence-state">{agent.state}</span>
                  <span className="presence-where">{where(agent.note, agent.section)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section aria-labelledby="live-feed" className="panel">
          <h2 id="live-feed" className="panel-title">
            Live feed
          </h2>
          {events.length === 0 ? (
            <p className="panel-empty">No events yet.</p>
          ) : (
            <ol className="feed" aria-label="Events, newest first">
              {events.map((event) => (
                <FeedRow key={event.seq} event={event} />
              ))}
            </ol>
          )}
        </section>
      </div>
    </section>
  );
}

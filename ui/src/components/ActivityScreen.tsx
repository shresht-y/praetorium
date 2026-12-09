import type { AgentProfile } from "../api.ts";
import type { VaultEvent } from "../event.ts";
import { useEvents, usePresence, useProfiles } from "../live.ts";
import type { Match } from "../profiles.ts";
import { screen } from "../screens.ts";
import { Avatar } from "./Avatar.tsx";

/** 14:03:27, in the browser's time zone. */
export function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

function where(note: string | null, section: string | null): string {
  if (note === null) return "";
  return section === null ? note : `${note} › ${section}`;
}

/** What a presence row says the agent is: its profile's title (or role) when the profile is its own; for a profile
 * found by role, the agent's role and whose profile it borrows (audit 3b L5). */
function describe(match: Match<AgentProfile> | null, role: string): string {
  if (match === null) return role;
  if (match.by === "role") return `${role} · by role: ${match.profile.name}`;
  return match.profile.title ?? match.profile.role ?? role;
}

function FeedRow({ event, match }: { event: VaultEvent; match: Match<AgentProfile> | null }) {
  return (
    <li className="feed-row">
      <time className="feed-time" dateTime={event.ts}>
        {clock(event.ts)}
      </time>
      <span className="feed-agent">
        <Avatar name={event.agent} profile={match?.profile ?? null} by={match?.by} size="sm" decorative />
        <span className="feed-agent-name">{event.agent}</span>
      </span>
      <span className="feed-kind">{event.kind}</span>
      <span className="feed-where">{where(event.note, event.section)}</span>
    </li>
  );
}

/** The activity screen, as far as Task 3b goes: who is doing what now, with their avatars, and the live feed. The
 * full log, with its filters, is Task 3f. */
export function ActivityScreen() {
  const { events } = useEvents();
  const agents = usePresence();
  const { profileOf } = useProfiles();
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
              {agents.map((agent) => {
                const match = profileOf(agent.agent, agent.role);
                return (
                  <li key={agent.agent} className={`presence-row state-${agent.state}`}>
                    <span className="presence-avatar">
                      <Avatar name={agent.agent} profile={match?.profile ?? null} by={match?.by} size="md" decorative />
                      <span className="presence-dot" aria-hidden="true" />
                    </span>
                    <span className="presence-agent">{agent.agent}</span>
                    <span className="presence-state">{agent.state}</span>
                    <span className="presence-title">{describe(match, agent.role)}</span>
                    <span className="presence-where">{where(agent.note, agent.section)}</span>
                  </li>
                );
              })}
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
                <FeedRow key={event.seq} event={event} match={profileOf(event.agent, event.role)} />
              ))}
            </ol>
          )}
        </section>
      </div>
    </section>
  );
}

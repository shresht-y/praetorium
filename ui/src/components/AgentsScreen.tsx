import { openAgent, useCurrentAgent } from "../agents/current.ts";
import type { AgentProfile } from "../api.ts";
import { usePresence, useProfiles } from "../live.ts";
import type { Match } from "../profiles.ts";
import { screen } from "../screens.ts";
import { AgentPage } from "./AgentPage.tsx";
import { Avatar } from "./Avatar.tsx";

/** An agent's name, leading to its page. */
function AgentLink({ name, className }: { name: string; className: string }) {
  return (
    <button
      type="button"
      className={`link-button ${className}`}
      onClick={() => {
        openAgent(name);
      }}
    >
      {name}
    </button>
  );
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

/** Who is doing what now: each agent seen in the last hour, its state and where (moved here from the activity
 * screen in Task 3g, which became the log). */
function AgentsNow() {
  const agents = usePresence();
  const { profileOf } = useProfiles();
  return (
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
              <li
                key={agent.agent}
                className={`presence-row state-${agent.state}`}
              >
                <span className="presence-avatar">
                  <Avatar
                    name={agent.agent}
                    profile={match?.profile ?? null}
                    by={match?.by}
                    size="md"
                    decorative
                  />
                  <span className="presence-dot" aria-hidden="true" />
                </span>
                <AgentLink name={agent.agent} className="presence-agent" />
                <span className="presence-state">{agent.state}</span>
                <span className="presence-title">
                  {describe(match, agent.role)}
                </span>
                <span className="presence-where">
                  {where(agent.note, agent.section)}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** The agents screen: who is doing what now, every profile in the vault (avatar, name, title, what it does), and
 * the agents seen in the last hour that have none, as badges (Task 3b); each name leads to the agent's page
 * (`/app/agents/<name>`, Task 3g). Editing profiles comes in Phase 4. */
export function AgentsScreen() {
  const agent = useCurrentAgent();
  return agent === null ? (
    <AgentList />
  ) : (
    <AgentPage key={agent} name={agent} />
  );
}

function AgentList() {
  const { profiles, profileOf } = useProfiles();
  const unprofiled = usePresence().filter(
    (agent) => profileOf(agent.agent, agent.role) === null,
  );
  const { title } = screen("agents");
  return (
    <section className="screen agents" aria-labelledby="screen-agents">
      <h1 id="screen-agents" className="screen-title">
        {title}
      </h1>
      <p className="screen-note">
        Profiles are the vault's notes with <code>type: agent</code>, usually in{" "}
        <code>Agents/</code>. Pick a name for the agent's page.
      </p>
      <AgentsNow />
      <section aria-labelledby="agent-profiles" className="panel">
        <h2 id="agent-profiles" className="panel-title">
          Profiles
        </h2>
        {profiles.length === 0 ? (
          <p className="panel-empty">
            No profiles yet: add a note with <code>type: agent</code>, such as{" "}
            <code>Agents/&lt;Name&gt;.md</code>.
          </p>
        ) : (
          <ul className="profile-list">
            {profiles.map((profile) => (
              <li key={profile.path} className="profile-row">
                <Avatar
                  name={profile.name}
                  profile={profile}
                  size="lg"
                  decorative
                />
                <AgentLink name={profile.name} className="profile-name" />
                <span className="profile-title">
                  {profile.title ?? profile.role ?? ""}
                </span>
                {profile.summary !== null && (
                  <span className="profile-summary">{profile.summary}</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      {unprofiled.length > 0 && (
        <section aria-labelledby="agents-unprofiled" className="panel">
          <h2 id="agents-unprofiled" className="panel-title">
            Seen without a profile
          </h2>
          <ul className="profile-list">
            {unprofiled.map((agent) => (
              <li key={agent.agent} className="profile-row">
                <Avatar
                  name={agent.agent}
                  profile={null}
                  size="lg"
                  decorative
                />
                <AgentLink name={agent.agent} className="profile-name" />
                <span className="profile-title">{agent.role}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

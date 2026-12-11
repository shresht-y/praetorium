import { usePresence, useProfiles } from "../live.ts";
import { screen } from "../screens.ts";
import { Avatar } from "./Avatar.tsx";

/** The agents screen, as far as Task 3b goes: every profile in the vault (avatar, name, title, what it does), and
 * the agents seen in the last hour that have none, as badges. The profile page, each agent's activity, lease and
 * sessions come in Task 3g; editing in Phase 4. */
export function AgentsScreen() {
  const { profiles, profileOf } = useProfiles();
  const unprofiled = usePresence().filter((agent) => profileOf(agent.agent, agent.role) === null);
  const { title } = screen("agents");
  return (
    <section className="screen agents" aria-labelledby="screen-agents">
      <h1 id="screen-agents" className="screen-title">
        {title}
      </h1>
      <p className="screen-note">
        Profiles are the vault's notes with <code>type: agent</code>, usually in <code>Agents/</code>. Profile pages
        come in Task 3g.
      </p>
      <section aria-labelledby="agent-profiles" className="panel">
        <h2 id="agent-profiles" className="panel-title">
          Profiles
        </h2>
        {profiles.length === 0 ? (
          <p className="panel-empty">
            No profiles yet: add a note with <code>type: agent</code>, such as <code>Agents/&lt;Name&gt;.md</code>.
          </p>
        ) : (
          <ul className="profile-list">
            {profiles.map((profile) => (
              <li key={profile.path} className="profile-row">
                <Avatar name={profile.name} profile={profile} size="lg" decorative />
                <span className="profile-name">{profile.name}</span>
                <span className="profile-title">{profile.title ?? profile.role ?? ""}</span>
                {profile.summary !== null && <span className="profile-summary">{profile.summary}</span>}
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
                <Avatar name={agent.agent} profile={null} size="lg" decorative />
                <span className="profile-name">{agent.agent}</span>
                <span className="profile-title">{agent.role}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

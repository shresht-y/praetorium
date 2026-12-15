// The agents active now, in the shared top bar (Task 3f, as in the concept art): each agent whose latest event is
// recent enough that it is reading, editing or waiting, newest first, by its profile's avatar and name, with its
// state as a dot and in words. Presence is the engine's rule, worked out from the event stream (presence.ts), so
// the bar changes as agents work and an agent drops out once it has gone quiet. On a phone it collapses to one
// button, a few avatars and the count, that opens the list.
import { useEffect, useId, useRef, useState } from "react";
import { usePresence, useProfiles } from "../live.ts";
import { titleOfPath } from "../notes/tree.ts";
import {
  type ActiveState,
  type AgentPresence,
  STATE_TEXT,
} from "../presence.ts";
import { Avatar } from "./Avatar.tsx";

/** Shown by name in the bar; the rest are counted. */
export const BAR_AGENTS = 4;

/** The agents at work now: seen recently enough that they aren't idle, newest first. */
export function activeNow(
  presence: readonly AgentPresence[],
): (AgentPresence & { state: ActiveState })[] {
  return presence.filter(
    (agent): agent is AgentPresence & { state: ActiveState } =>
      agent.state !== "idle",
  );
}

/** What an agent is doing: its state, and the note it is on. */
export function activity(
  agent: AgentPresence & { state: ActiveState },
): string {
  const where =
    agent.note === null
      ? ""
      : ` ${titleOfPath(agent.note)}${agent.section === null ? "" : ` › ${agent.section}`}`;
  return `${STATE_TEXT[agent.state]}${where}`;
}

/** Who is doing what, in a line. */
export const doing = (agent: AgentPresence & { state: ActiveState }): string =>
  `${agent.agent}: ${activity(agent)}`;

function Face({
  agent,
  size,
}: {
  agent: AgentPresence & { state: ActiveState };
  size: "sm" | "md";
}) {
  const { profileOf } = useProfiles();
  const match = profileOf(agent.agent, agent.role);
  return (
    <span className={`presence-avatar state-${agent.state}`}>
      <Avatar
        name={agent.agent}
        profile={match?.profile ?? null}
        by={match?.by}
        size={size}
        decorative
      />
      <span className="presence-dot" aria-hidden="true" />
    </span>
  );
}

export function ActiveAgents({ compact }: { compact: boolean }) {
  const agents = activeNow(usePresence());
  if (agents.length === 0) return null; // nobody at work: the bar stays quiet
  return compact ? <Collapsed agents={agents} /> : <Strip agents={agents} />;
}

function Strip({
  agents,
}: {
  agents: (AgentPresence & { state: ActiveState })[];
}) {
  const shown = agents.slice(0, BAR_AGENTS);
  const more = agents.slice(BAR_AGENTS);
  return (
    <ul className="bar-agents" aria-label="Agents active now">
      {shown.map((agent) => (
        <li key={agent.agent} className="bar-agent" title={doing(agent)}>
          <Face agent={agent} size="md" />
          <span className="bar-agent-name">{agent.agent}</span>
          <span className="visually-hidden">{`, ${activity(agent)}`}</span>
        </li>
      ))}
      {more.length > 0 && (
        <li
          className="bar-agent bar-agent-more"
          title={more.map(doing).join("\n")}
        >
          +{more.length}
          <span className="visually-hidden">{` more: ${more.map((agent) => `${agent.agent}, ${activity(agent)}`).join("; ")}`}</span>
        </li>
      )}
    </ul>
  );
}

function Collapsed({
  agents,
}: {
  agents: (AgentPresence & { state: ActiveState })[];
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const box = useRef<HTMLDivElement | null>(null);
  // a tap elsewhere or Escape closes the list
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (box.current !== null && !box.current.contains(event.target as Node))
        setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  const count = `${String(agents.length)} ${agents.length === 1 ? "agent" : "agents"} active now`;
  return (
    <div className="bar-agents-collapsed" ref={box}>
      <button
        type="button"
        className="bar-agents-button"
        aria-label={count}
        title={count}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          setOpen((was) => !was);
        }}
      >
        <span className="bar-agents-stack" aria-hidden="true">
          {agents.slice(0, 3).map((agent) => (
            <Face key={agent.agent} agent={agent} size="sm" />
          ))}
        </span>
        <span aria-hidden="true">{agents.length}</span>
      </button>
      {open && (
        <ul id={id} className="bar-agents-list" aria-label="Agents active now">
          {agents.map((agent) => (
            <li key={agent.agent} className="bar-agents-row">
              <Face agent={agent} size="md" />
              <span className="bar-agent-name">{agent.agent}</span>
              <span className="bar-agent-doing">{activity(agent)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// The live graph's side panel (Task 3c), as in the concept art: the agents at work, each with its state and note.
// Picking a note focuses the panel on it (live check F1): the agents list gives way to the note alone, with who is on
// it, who holds it ("Exclusive edit") and how many wait, its summary, its links each way, and Open note, until the
// pick is cleared (the back button, Escape, or a click on the graph's background).
import { ArrowLeft, ExternalLink, FileText, Hourglass, Lock, LockOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { type AgentProfile, api, type NoteLeases, type NoteSummary, SignedOut } from "../api.ts";
import type { NodeAttributes } from "../graph/model.ts";
import type { AgentPresence, ActiveState } from "../presence.ts";
import type { Match } from "../profiles.ts";
import { Avatar } from "./Avatar.tsx";

export const STATE_TEXT: Record<ActiveState, string> = {
  reading: "Reading",
  editing: "Editing",
  waiting: "Waiting for access",
};

/** What a lease covers, in words: the whole note is the art's "Exclusive edit". */
export function leaseText(lease: { section: string | null; block: string | null }): string {
  if (lease.block !== null) return `Editing block ^${lease.block}`;
  if (lease.section !== null) return `Editing § ${lease.section}`;
  return "Exclusive edit";
}

/** Writers queued on the note: one per ticket (a ticket has a row per scope it waits for). */
export function waitingCount(leases: NoteLeases): number {
  return new Set(leases.waiting.map((waiter) => waiter.ticket)).size;
}

type Answer<T> = { path: string } & ({ state: "ready"; value: T } | { state: "failed" });

/** One of the engine's answers about the note (its leases, its summary), asked again whenever something happens on
 * the note (`version`, the newest event's seq there). What was shown stays until the new answer comes, so the panel
 * doesn't flicker; null while the first answer for this note is on its way. */
function useNoteAnswer<T>(path: string | null, version: number, ask: (path: string) => Promise<T>): Answer<T> | null {
  const [answer, setAnswer] = useState<Answer<T> | null>(null);
  useEffect(() => {
    if (path === null) return;
    let live = true;
    ask(path).then(
      (value) => {
        if (live) setAnswer({ path, state: "ready", value });
      },
      (error: unknown) => {
        if (live && !(error instanceof SignedOut)) setAnswer({ path, state: "failed" });
      },
    );
    return () => {
      live = false;
    };
  }, [path, version, ask]);
  return path === null || answer?.path !== path ? null : answer;
}

/** A note one link away from the picked one. */
export interface PanelLink {
  key: string;
  label: string;
  unresolved: boolean;
}

export const LINKS_SHOWN = 100; // per direction: a hub's hundreds of links end with "and N more"

export interface PanelNote {
  key: string;
  attributes: NodeAttributes;
}

interface GraphPanelProps {
  agents: readonly AgentPresence[]; // the agents at work now (not idle), newest first
  profileOf: (agent: string, role: string | null) => Match<AgentProfile> | null;
  titleOf: (path: string) => string | null; // a note's title, or null when the graph has no such note
  note: PanelNote | null; // the note picked in the graph
  links: { out: PanelLink[]; in: PanelLink[] }; // its links each way, by title (empty without a pick)
  version: number; // the newest event's seq on that note: its leases and summary are asked again when it changes
  onPick: (path: string) => void;
  onOpen: (path: string) => void;
  onClear: () => void; // unpick: the panel goes back to the agents
}

export function GraphPanel(props: GraphPanelProps) {
  const { note } = props;
  const key = note?.key ?? null;
  const panel = useRef<HTMLElement | null>(null);
  const shown = useRef<string | null>(key);
  // focus follows the panel (audit L7): the control that picked or cleared is gone once it changes, so a pick moves
  // focus to the note's heading, and clearing it back to the agent that picked it (or the panel's heading). Only when
  // focus was in the panel, or lost with the control: a click on the graph leaves it where it is.
  useEffect(() => {
    const was = shown.current;
    shown.current = key;
    const box = panel.current;
    if (was === key || box === null) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body && !box.contains(active)) return;
    if (key !== null) {
      box.querySelector<HTMLElement>(".graph-note-title")?.focus({ preventScroll: true }); // no jump on a phone
      return;
    }
    const picker = [...box.querySelectorAll<HTMLElement>("[data-note]")].find((el) => el.dataset.note === was);
    (picker ?? box.querySelector<HTMLElement>(".graph-panel-title"))?.focus({ preventScroll: true });
  }, [key]);
  return (
    <aside
      ref={panel}
      className="graph-panel"
      aria-label="Agents and the picked note"
      data-focus={note === null ? "agents" : "note"}
      onKeyDown={(event) => {
        if (event.key === "Escape" && note !== null) props.onClear();
      }}
    >
      {note === null ? <AgentsAtWork {...props} /> : <FocusedNote {...props} note={note} />}
    </aside>
  );
}

function AgentsAtWork({ agents, profileOf, titleOf, onPick }: GraphPanelProps) {
  return (
    <>
      <h2 className="graph-panel-title" tabIndex={-1}>
        Agents
      </h2>
      {agents.length === 0 ? (
        <p className="screen-note">No agent is at work right now.</p>
      ) : (
        <ul className="graph-agents" aria-label="Agents at work">
          {agents.map((agent) => {
            const match = profileOf(agent.agent, agent.role);
            const state = agent.state as ActiveState;
            const title = agent.note === null ? null : titleOf(agent.note);
            return (
              <li key={agent.agent} className="graph-agent" data-state={state}>
                <Avatar name={agent.agent} profile={match?.profile ?? null} by={match?.by} size="lg" decorative />
                <div className="graph-agent-text">
                  <span className="graph-agent-name">{agent.agent}</span>
                  <span className={`graph-agent-state graph-state-${state}`}>{STATE_TEXT[state]}</span>
                  {agent.note !== null &&
                    (title === null ? (
                      <span className="graph-agent-note">
                        <FileText aria-hidden size={16} />
                        {agent.note}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="graph-agent-note"
                        data-note={agent.note}
                        onClick={() => {
                          if (agent.note !== null) onPick(agent.note);
                        }}
                      >
                        <FileText aria-hidden size={16} />
                        {title}
                      </button>
                    ))}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <p className="screen-note">Pick a note in the graph to focus on it. Double-click opens it.</p>
    </>
  );
}

function FocusedNote({
  note,
  agents,
  profileOf,
  links,
  version,
  onPick,
  onOpen,
  onClear,
}: GraphPanelProps & { note: PanelNote }) {
  const path = note.attributes.unresolved ? null : note.key;
  const leases = useNoteAnswer(path, version, api.leases);
  const summary = useNoteAnswer<NoteSummary>(path, version, api.summary);
  const onIt = agents.filter((agent) => agent.note === note.key);
  return (
    <section className="graph-note" aria-labelledby="graph-note-title">
      <div className="graph-note-head">
        <button type="button" className="icon-button" aria-label="Back to the agents" onClick={onClear}>
          <ArrowLeft aria-hidden size={20} />
        </button>
        <h2 id="graph-note-title" className="graph-note-title" tabIndex={-1}>
          {note.attributes.label}
        </h2>
      </div>
      <p className="graph-note-meta">{noteMeta(note.attributes)}</p>
      {note.attributes.unresolved ? (
        <p className="screen-note">Not written yet: notes link to it, but it has no file.</p>
      ) : (
        <>
          <h3 className="graph-note-heading">On it now</h3>
          {onIt.length === 0 ? (
            <p className="screen-note">No agent is on it now.</p>
          ) : (
            <ul className="graph-agents" aria-label="Agents on it">
              {onIt.map((agent) => {
                const match = profileOf(agent.agent, agent.role);
                const state = agent.state as ActiveState;
                return (
                  <li key={agent.agent} className="graph-agent" data-state={state}>
                    <Avatar name={agent.agent} profile={match?.profile ?? null} by={match?.by} size="md" decorative />
                    <div className="graph-agent-text">
                      <span className="graph-agent-name">{agent.agent}</span>
                      <span className={`graph-agent-state graph-state-${state}`}>
                        {STATE_TEXT[state]}
                        {agent.section === null ? "" : ` § ${agent.section}`}
                        <span className="graph-agent-since"> · {clockOf(agent.ts)}</span>
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <ul className="graph-note-lease" aria-label="Lease and queue" aria-busy={leases === null}>
            {leases?.state === "failed" && <li className="graph-error">Couldn't check its lease.</li>}
            {leases?.state === "ready" && <LeaseLines leases={leases.value} />}
          </ul>
          <p className="graph-note-summary" aria-label="Summary" aria-busy={summary === null}>
            {summary?.state === "failed"
              ? "Couldn't load its summary."
              : summary?.state === "ready"
                ? (summary.value.summary ?? "No summary.")
                : ""}
          </p>
          <button
            type="button"
            className="button button-primary graph-open"
            onClick={() => {
              onOpen(note.key);
            }}
          >
            Open note
            <ExternalLink aria-hidden size={18} />
          </button>
        </>
      )}
      <LinkList name="Links out" links={links.out} onPick={onPick} />
      <LinkList name="Links in" links={links.in} onPick={onPick} />
    </section>
  );
}

function LinkList({ name, links, onPick }: { name: string; links: PanelLink[]; onPick: (path: string) => void }) {
  if (links.length === 0) return null;
  const more = links.length - LINKS_SHOWN;
  return (
    <>
      <h3 className="graph-note-heading">
        {name} <span className="graph-note-count">{links.length}</span>
      </h3>
      <ul className="graph-note-links" aria-label={name}>
        {links.slice(0, LINKS_SHOWN).map((link) => (
          <li key={link.key}>
            <button
              type="button"
              className="graph-agent-note"
              data-unresolved={link.unresolved || undefined}
              onClick={() => {
                onPick(link.key);
              }}
            >
              <FileText aria-hidden size={16} />
              {link.label}
            </button>
          </li>
        ))}
        {more > 0 && <li className="graph-note-more">and {more.toLocaleString()} more</li>}
      </ul>
    </>
  );
}

/** An event's time as the reader's clock shows it: hours, minutes and seconds. */
function clockOf(ts: string): string {
  const at = new Date(ts);
  return Number.isNaN(at.getTime()) ? ts : at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function LeaseLines({ leases }: { leases: NoteLeases }) {
  const waiting = waitingCount(leases);
  return (
    <>
      {leases.leases.length === 0 ? (
        <li className="graph-lease-free">
          <LockOpen aria-hidden size={20} />
          Free to edit
        </li>
      ) : (
        leases.leases.map((lease) => (
          <li key={lease.lease} className="graph-lease-held">
            <Lock aria-hidden size={20} />
            <span>{leaseText(lease)}</span>
            <span className="graph-lease-by">{lease.agent}</span>
          </li>
        ))
      )}
      {waiting > 0 && (
        <li className="graph-lease-waiting">
          <Hourglass aria-hidden size={20} />
          {waiting} waiting
        </li>
      )}
    </>
  );
}

function noteMeta(attributes: NodeAttributes): string {
  const parts = [
    attributes.type,
    attributes.status,
    `${String(attributes.degree)} ${attributes.degree === 1 ? "link" : "links"}`,
    attributes.updated === null ? null : `updated ${attributes.updated}`,
    ...attributes.tags.map((tag) => `#${tag}`),
  ];
  return parts.filter((part) => part !== null && part !== "").join(" · ");
}

// The live leases dialog (Task 3g, from the command palette): every edit lock held in the vault and every agent
// waiting for one, kept current as locks change hands (locks.ts), with how long each has left. A lock's scope opens
// its note; an agent's name opens its page.
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { openAgent } from "../agents/current.ts";
import { useNow, useProfiles } from "../live.ts";
import { timeLeft, useLocks } from "../locks.ts";
import { openNote } from "../notes/current.ts";
import { Avatar } from "./Avatar.tsx";

function seconds(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${String(s)} s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${String(m)} min` : `${String(Math.round(m / 60))} h`;
}

export function LeasesDialog({ onClose }: { onClose: () => void }) {
  const locks = useLocks();
  const now = useNow();
  const { profileOf } = useProfiles();
  const go = (move: () => void) => () => {
    onClose();
    move();
  };
  const key = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (event.key === "Tab") {
      // Tab goes round the dialog's own buttons: the page behind it is out of reach while it is open (3g audit L1)
      const buttons = [...event.currentTarget.querySelectorAll("button")];
      const first = buttons[0];
      const last = buttons.at(-1);
      const at = document.activeElement;
      if (event.shiftKey ? at === first : at === last) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }
  };
  const agentLink = (name: string, role: string | null) => {
    const match = profileOf(name, role);
    return (
      <button
        type="button"
        className="link-button leases-agent"
        onClick={go(() => {
          openAgent(name);
        })}
      >
        <Avatar
          name={name}
          profile={match?.profile ?? null}
          by={match?.by}
          size="sm"
          decorative
        />
        {name}
      </button>
    );
  };
  return (
    <div
      className="switcher-backdrop"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault(); // the click outside mustn't take the focus the box gives back
        onClose();
      }}
    >
      <div
        className="switcher leases-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="leases-title"
        onKeyDown={key}
      >
        <header className="leases-head">
          <h2 id="leases-title" className="panel-title">
            Edit locks
          </h2>
          <button type="button" className="button" onClick={onClose} autoFocus>
            Close
          </button>
        </header>
        <div className="leases-body">
          {locks === null ? (
            <p className="switcher-status" role="status">
              Asking the engine…
            </p>
          ) : (
            <>
              <section aria-labelledby="leases-held">
                <h3 id="leases-held" className="leases-subtitle">
                  Held ({locks.held.length})
                </h3>
                {locks.held.length === 0 ? (
                  <p className="panel-empty">No edit lock is held.</p>
                ) : (
                  <ul className="leases-list">
                    {locks.held.map((lease) => (
                      <li key={lease.lease}>
                        <button
                          type="button"
                          className="link-button leases-scope"
                          onClick={go(() => {
                            openNote(lease.note);
                          })}
                        >
                          {lease.scope}
                        </button>
                        {agentLink(lease.agent, lease.role)}
                        <span className="agent-muted">
                          {seconds(timeLeft(lease.expires, now))} left
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              <section aria-labelledby="leases-waiting">
                <h3 id="leases-waiting" className="leases-subtitle">
                  Waiting ({locks.waiting.length})
                </h3>
                {locks.waiting.length === 0 ? (
                  <p className="panel-empty">Nobody is waiting.</p>
                ) : (
                  <ul className="leases-list">
                    {locks.waiting.map((waiter) => (
                      <li key={waiter.ticket}>
                        <button
                          type="button"
                          className="link-button leases-scope"
                          onClick={go(() => {
                            openNote(waiter.note);
                          })}
                        >
                          {waiter.scope}
                        </button>
                        {agentLink(waiter.agent, null)}
                        <span className="agent-muted">
                          waiting {seconds(now - Date.parse(waiter.since))}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

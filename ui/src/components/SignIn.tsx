import { type SyntheticEvent, useState } from "react";
import { api, EngineError, SignedOut } from "../api.ts";
import { Mark } from "./Mark.tsx";

/** Give the engine's token once; the engine answers with a cookie good for reads (docs/http-api.md). */
export function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.signIn(token.trim());
      setToken("");
      onSignedIn();
    } catch (caught) {
      if (caught instanceof SignedOut) {
        setError("That token isn't valid.");
      } else if (caught instanceof EngineError) {
        setError(caught.message);
      } else {
        throw caught;
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="signin">
      <form className="signin-card" onSubmit={(event) => void submit(event)}>
        <Mark className="signin-logo" size={36} />
        <h1>Praetorium</h1>
        <p className="signin-lead">
          Sign in with the engine's token. This browser stays signed in for 30
          days.
        </p>
        <label className="signin-label" htmlFor="token">
          Token
        </label>
        <input
          id="token"
          className="signin-input mono"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={token}
          onChange={(event) => {
            setToken(event.target.value);
          }}
          aria-invalid={error !== null}
          aria-describedby={error === null ? "token-help" : "token-error"}
        />
        {error === null ? (
          <p id="token-help" className="signin-help">
            Make one on the hub:{" "}
            <code className="mono">praetoriumd token new --label browser</code>
          </p>
        ) : (
          <p id="token-error" className="signin-error" role="alert">
            {error}
          </p>
        )}
        <button
          className="button button-primary"
          type="submit"
          disabled={busy || token.trim() === ""}
        >
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </main>
  );
}

import { useCallback, useEffect, useState } from "react";
import { api, SignedOut } from "./api.ts";
import { Shell } from "./components/Shell.tsx";
import { SignIn } from "./components/SignIn.tsx";

type State = "checking" | "signed-out" | "signed-in" | "unreachable";

/** Signed in or not: the shell, or the sign-in screen. Any 401 later (signed out elsewhere, expired, the token
 * revoked) brings the sign-in screen back. */
export function App() {
  const [state, setState] = useState<State>("checking");

  const [attempt, setAttempt] = useState(0); // asking again after "can't reach the engine"
  const [signOutError, setSignOutError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.session().then(
      (session) => {
        if (live) setState(session.signed_in ? "signed-in" : "signed-out");
      },
      (error: unknown) => {
        // a 401 (a proxy in front, say) is a sign-in; any other failure offers "Try again", never "Connecting…" for
        // good (audit L6)
        if (live) setState(error instanceof SignedOut ? "signed-out" : "unreachable");
      },
    );
    return () => {
      live = false;
    };
  }, [attempt]);

  const signedOut = useCallback(() => {
    setState("signed-out");
  }, []);

  /** Only the engine saying so counts as signed out: the cookie is HttpOnly, so the page can't clear it itself, and
   * a sign-in screen over a live session would mislead (audit M3). */
  const signOut = useCallback(async () => {
    try {
      await api.signOut();
    } catch (error) {
      if (!(error instanceof SignedOut)) {
        const reason = error instanceof Error ? error.message : String(error);
        setSignOutError(`Couldn't sign out: ${reason.replace(/\.$/, "")}. Try again.`);
        return;
      }
    }
    setSignOutError(null);
    setState("signed-out");
  }, []);

  switch (state) {
    case "checking":
      return <p className="splash">Connecting to the engine…</p>;
    case "unreachable":
      return (
        <main className="splash">
          <p>Can't reach the engine.</p>
          <button
            type="button"
            className="button"
            onClick={() => {
              setState("checking");
              setAttempt((n) => n + 1);
            }}
          >
            Try again
          </button>
        </main>
      );
    case "signed-out":
      return (
        <SignIn
          onSignedIn={() => {
            setState("signed-in");
          }}
        />
      );
    case "signed-in":
      return <Shell onSignOut={() => void signOut()} onSignedOut={signedOut} signOutError={signOutError} />;
  }
}

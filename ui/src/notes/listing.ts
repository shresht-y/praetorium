// The vault's notes from `GET /graph`, kept current: what the Notes screen's tree (Task 3e) and the search screen's
// filter menus (Task 3f) list. Asked again a moment after anything changes the vault.
import { useEffect, useState } from "react";
import { api, SignedOut, type VaultGraph } from "../api.ts";
import { useSettledChange } from "./settled.ts";

export type Listing = { state: "loading" } | { state: "ready"; graph: VaultGraph } | { state: "failed"; message: string };

/** The vault's notes from `/graph`, asked again a moment after anything changes the vault. */
export function useVaultListing(): Listing {
  const asked = useSettledChange(); // a burst of writes is one fetch
  const [listing, setListing] = useState<Listing>({ state: "loading" });
  useEffect(() => {
    let live = true;
    api.graph().then(
      (graph) => {
        if (live) setListing({ state: "ready", graph });
      },
      (error: unknown) => {
        if (!live || error instanceof SignedOut) return;
        const message = error instanceof Error ? error.message : String(error);
        setListing((was) => (was.state === "ready" ? was : { state: "failed", message })); // keep what was shown
      },
    );
    return () => {
      live = false;
    };
  }, [asked]);
  return listing;
}

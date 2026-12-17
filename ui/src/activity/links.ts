// The engine's link-out templates (`serve --link`, in `GET /health`), for the log's detail panel and the agent pages.
import { useEffect, useState } from "react";
import { api } from "../api.ts";
import type { LinkTemplate } from "./details.ts";

/** The templates, or none until `/health` answers (or if it fails: the rest works without them). */
export function useLinkTemplates(): readonly LinkTemplate[] {
  const [links, setLinks] = useState<readonly LinkTemplate[]>([]);
  useEffect(() => {
    let live = true;
    api.health().then(
      (health) => {
        if (live) setLinks(health.links ?? []);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);
  return links;
}

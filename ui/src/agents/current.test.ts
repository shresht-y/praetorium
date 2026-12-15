// An agent page's address (Task 3g): `/app/agents/<name>`, the name URL-encoded as one segment.
import { describe, expect, test } from "vitest";
import { graphPathFor } from "../graph/address.ts";
import { agentFromPath, pathForAgent } from "./current.ts";

describe("an agent page's address", () => {
  test.each(["Finch", "Łukasz", "test runner", "a/b", "50%", "x?y#z"])(
    "%s goes there and back",
    (name) => {
      const path = pathForAgent(name);
      expect(path.slice("/app/agents/".length)).not.toMatch(/[/?#\s]/u); // one segment
      expect(agentFromPath(path)).toBe(name);
    },
  );

  test("the list, another screen, a deeper path or a malformed escape name no agent", () => {
    expect(pathForAgent(null)).toBe("/app/agents");
    expect(agentFromPath("/app/agents")).toBeNull();
    expect(agentFromPath("/app/agents/")).toBeNull();
    expect(agentFromPath("/app/notes/Finch.md")).toBeNull();
    expect(agentFromPath("/app/agents/Finch/more")).toBeNull();
    expect(agentFromPath("/app/agents/%E0%A4%A")).toBeNull();
    expect(agentFromPath("/app/agents/Finch/")).toBe("Finch");
  });

  test.each([".", ".."])(
    "L4: an agent named %s keeps its page's address, as the browser resolves it",
    (name) => {
      history.pushState(null, "", pathForAgent(name)); // the browser resolves dot segments here
      expect(agentFromPath(location.pathname, location.search)).toBe(name);
      expect(agentFromPath("/app/agents", "?name=other")).toBeNull(); // the query is only for names of dots
      history.replaceState(null, "", "/");
    },
  );

  test("the graph's address names the note to pick, encoded", () => {
    expect(graphPathFor("Agents/Finch & co.md")).toBe(
      "/app/graph?note=Agents%2FFinch+%26+co.md",
    );
  });
});

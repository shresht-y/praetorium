import { describe, expect, test } from "vitest";
import { api } from "./api.ts";
import { fakeEngine } from "./test/fakeEngine.ts";

describe("GET /graph", () => {
  test("an answer the same as the last comes back as the same object, so the live graph rebuilds nothing", async () => {
    const engine = fakeEngine(true);
    engine.graph = { nodes: [{ path: null, target: "Someday" }], edges: [] };
    const first = await api.graph();
    expect(first).toEqual(engine.graph);
    expect(await api.graph()).toBe(first); // same text: same object, not parsed again
    engine.graph = { nodes: [{ path: null, target: "Later" }], edges: [] };
    const changed = await api.graph();
    expect(changed).not.toBe(first);
    expect(changed).toEqual(engine.graph);
  });

  test("audit M3: it revalidates with the last answer's tag; a 304 hands back the kept graph", async () => {
    const engine = fakeEngine(true);
    engine.graph = { nodes: [{ path: null, target: "Tagged" }], edges: [] };
    await api.signOut(); // start with nothing kept
    engine.signedIn = true;
    const first = await api.graph();
    expect(await api.graph()).toBe(first);
    expect(engine.graphAsked[0]).toBeNull();
    expect(engine.graphAsked[1]).toMatch(/^".+"$/); // the second asked with the first answer's tag, and got a 304
    expect(engine.graphAsked[1]).not.toBeNull();
  });

  test("audit L8: nothing of the graph is kept past sign-out or a 401", async () => {
    const engine = fakeEngine(true);
    engine.graph = { nodes: [{ path: null, target: "Kept" }], edges: [] };
    await api.graph();
    await api.signOut();
    engine.signedIn = true;
    await api.graph();
    expect(engine.graphAsked.at(-1)).toBeNull(); // asked afresh: the old tag was dropped
    engine.signedIn = false;
    await expect(api.graph()).rejects.toThrow();
    engine.signedIn = true;
    await api.graph();
    expect(engine.graphAsked.at(-1)).toBeNull();
  });
});

import { describe, expect, test } from "vitest";
import shared from "../../tests/fixtures/presence/cases.json";
import { EDITING, PRESENCE_S, presence, presenceOf, type Sighting, sight, sightingOf } from "./presence.ts";
import { vaultEvent } from "./test/fakeEventSource.ts";

interface Case {
  kind: string;
  detail: Record<string, unknown>;
  age: number;
  state: string;
}

const cases = shared.cases as Case[];

describe("the presence rule, as the engine has it", () => {
  test.each(cases)("$kind, $age s old: $state", ({ kind, detail, age, state }) => {
    expect(presence(kind, detail, age)).toBe(state);
  });

  test("the cases cover the rule", () => {
    expect(shared.window_s).toBe(PRESENCE_S);
    const kinds = new Set(cases.map((c) => c.kind));
    for (const kind of EDITING) expect(kinds.has(kind)).toBe(true);
    expect(new Set(cases.map((c) => c.state))).toEqual(new Set(["reading", "editing", "waiting", "idle"]));
  });
});

describe("presence of each agent", () => {
  const at = (sightings: Sighting[], skewMs = 0) =>
    presenceOf(sightings, Date.now(), skewMs).map((p) => `${p.agent}:${p.state}`);

  test("from each agent's newest event, newest agent first", () => {
    const sightings = new Map<string, Sighting>();
    sight(sightings, sightingOf(vaultEvent(1, "ada", "append", { ageS: 30 })));
    sight(sightings, sightingOf(vaultEvent(2, "bo", "lease", { ageS: 10 })));
    sight(sightings, sightingOf(vaultEvent(3, "ada", "search", { ageS: 2 })));
    sight(sightings, sightingOf(vaultEvent(4, "cy", "wait", { ageS: 5, detail: { scope: "x" } })));
    expect(at([...sightings.values()])).toEqual(["ada:reading", "cy:waiting", "bo:editing"]);
  });

  test("an older event doesn't replace a newer one", () => {
    const sightings = new Map<string, Sighting>();
    expect(sight(sightings, sightingOf(vaultEvent(5, "ada", "append", { ageS: 1 })))).toBe(true);
    expect(sight(sightings, sightingOf(vaultEvent(4, "ada", "search", { ageS: 9 })))).toBe(false);
    expect(sightings.get("ada")?.kind).toBe("append");
  });

  test("idle after 20 seconds, gone after an hour", () => {
    const sightings = [
      sightingOf(vaultEvent(1, "ada", "append", { ageS: PRESENCE_S + 1 })),
      sightingOf(vaultEvent(2, "bo", "append", { ageS: 3601 })),
    ];
    expect(at(sightings)).toEqual(["ada:idle"]);
  });

  test("a browser clock that runs ahead of the engine's is allowed for", () => {
    const sightings = [sightingOf(vaultEvent(1, "ada", "append", { ageS: 30 }))]; // 30 s old by the browser's clock
    expect(at(sightings)).toEqual(["ada:idle"]);
    expect(at(sightings, 28_000)).toEqual(["ada:editing"]); // but the browser's clock is 28 s fast: 2 s old
  });
});

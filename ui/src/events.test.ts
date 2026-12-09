import { afterEach, beforeEach, describe, expect, type Mock, test, vi } from "vitest";
import { api, engineSkewMs } from "./api.ts";
import { BACKLOG, EventClient, FEED_SIZE, PROFILES_AFTER_MS, PROFILES_EVERY_MS, RETRY_MS } from "./events.ts";
import { presenceOf } from "./presence.ts";

const [FIRST_WAIT, SECOND_WAIT] = RETRY_MS as [number, number];
import { agentProfile, type FakeEngine, fakeEngine } from "./test/fakeEngine.ts";
import { FakeEventSource, vaultEvent } from "./test/fakeEventSource.ts";

let engine: FakeEngine;
let signedOut: Mock<() => void>;
let client: EventClient;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  engine = fakeEngine(true);
  signedOut = vi.fn<() => void>();
  client = new EventClient();
});

afterEach(() => {
  client.stop();
  vi.useRealTimers();
});

const settle = () => vi.advanceTimersByTimeAsync(0);
const seqs = () => client.getSnapshot().events.map((e) => e.seq);

describe("starting", () => {
  test("the latest events, then the stream from the newest of them", async () => {
    engine.events = [vaultEvent(3, "ada", "append"), vaultEvent(2, "bo", "read"), vaultEvent(1, "ada", "search")];
    client.start(signedOut);
    expect(client.getSnapshot().connection).toBe("connecting");
    await settle();
    expect(engine.calls).toContain(`GET /events?limit=${String(BACKLOG)}`);
    expect(seqs()).toEqual([3, 2, 1]);
    const source = FakeEventSource.latest();
    expect(source.url).toBe("/events?last_id=3");
    source.open();
    expect(client.getSnapshot().connection).toBe("live");
    source.send(vaultEvent(4, "cy", "lease"));
    expect(seqs()).toEqual([4, 3, 2, 1]);
  });

  test("an empty vault streams from the start", async () => {
    client.start(signedOut);
    await settle();
    expect(FakeEventSource.latest().url).toBe("/events?last_id=0");
  });

  test("agents seen earlier in the hour come from GET /agents", async () => {
    const ts = new Date(Date.now() - 600_000).toISOString();
    engine.agents = [{ agent: "dee", role: "dev", session: "s", state: "idle", kind: "read", note: null, section: null, ts, profile: null, profile_by: null }];
    client.start(signedOut);
    await settle();
    expect([...client.getSnapshot().sightings.keys()]).toEqual(["dee"]);
  });

  test("a 401 at the start signs out", async () => {
    engine.signedIn = false;
    client.start(signedOut);
    await settle();
    expect(signedOut).toHaveBeenCalledOnce();
    expect(client.getSnapshot().connection).toBe("signed-out");
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  test("an engine that can't be reached is asked again", async () => {
    engine.events = "network-error";
    client.start(signedOut);
    await settle();
    expect(client.getSnapshot().connection).toBe("reconnecting");
    engine.events = [vaultEvent(7, "ada", "append")];
    await vi.advanceTimersByTimeAsync(FIRST_WAIT);
    expect(seqs()).toEqual([7]);
    expect(FakeEventSource.latest().url).toBe("/events?last_id=7");
  });
});

describe("the stream", () => {
  test("shows each event once", async () => {
    engine.events = [vaultEvent(2, "ada", "append")];
    client.start(signedOut);
    await settle();
    const source = FakeEventSource.latest();
    source.send(vaultEvent(2, "ada", "append"));
    source.send(vaultEvent(1, "ada", "search"));
    source.send(vaultEvent(3, "ada", "read"));
    source.send(vaultEvent(3, "ada", "read"));
    source.send("not json");
    expect(seqs()).toEqual([3, 2]);
  });

  test(`keeps the newest ${String(FEED_SIZE)} events`, async () => {
    client.start(signedOut);
    await settle();
    const source = FakeEventSource.latest();
    for (let seq = 1; seq <= FEED_SIZE + 5; seq += 1) source.send(vaultEvent(seq, "ada", "read"));
    expect(seqs()).toHaveLength(FEED_SIZE);
    expect(seqs()[0]).toBe(FEED_SIZE + 5);
  });

  test("each agent's newest event is kept for presence", async () => {
    client.start(signedOut);
    await settle();
    const source = FakeEventSource.latest();
    source.send(vaultEvent(1, "ada", "lease"));
    source.send(vaultEvent(2, "bo", "wait", { detail: { scope: "x" } }));
    source.send(vaultEvent(3, "ada", "release"));
    const { sightings } = client.getSnapshot();
    expect(sightings.get("ada")?.active).toBe("reading");
    expect(sightings.get("bo")?.active).toBe("waiting");
  });

  test("M2: a replayed event doesn't make an idle agent look active", async () => {
    client.start(signedOut);
    await settle();
    const source = FakeEventSource.latest();
    source.send(vaultEvent(1, "scribe", "lease", { ageS: 180 })); // replayed after the page slept, 3 min late
    const states = presenceOf(client.getSnapshot().sightings.values(), Date.now(), engineSkewMs());
    expect(states.map((p) => `${p.agent}:${p.state}`)).toEqual(["scribe:idle"]);
  });

  test("M2: the engine's clock comes from its Date header, and follows a correction", async () => {
    engine.behindMs = 40_000; // the browser's clock runs 40 s fast
    await api.health();
    expect(Math.abs(engineSkewMs() - 40_000)).toBeLessThanOrEqual(500);
    engine.behindMs = 10_000; // one of the clocks was corrected
    await api.health();
    expect(Math.abs(engineSkewMs() - 10_000)).toBeLessThanOrEqual(500);
  });
});

describe("losing the stream", () => {
  test("the browser reconnecting by itself shows as reconnecting", async () => {
    client.start(signedOut);
    await settle();
    const source = FakeEventSource.latest();
    source.open();
    source.drop();
    expect(client.getSnapshot().connection).toBe("reconnecting");
    source.open();
    expect(client.getSnapshot().connection).toBe("live");
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  test("L3: a stream the engine ends because the session ended signs out at once, not after the retry", async () => {
    client.start(signedOut);
    await settle();
    const source = FakeEventSource.latest();
    source.open();
    engine.signedIn = false; // revoked on the hub
    source.drop(); // the engine closed the stream; the browser would retry in 2 s
    await settle(); // no time passes
    expect(signedOut).toHaveBeenCalledOnce();
    expect(client.getSnapshot().connection).toBe("signed-out");
    expect(source.closed).toBe(true);
  });

  test("L3: a drop while still signed in asks once, then leaves the browser to reconnect", async () => {
    client.start(signedOut);
    await settle();
    const source = FakeEventSource.latest();
    source.open();
    const asked = () => engine.calls.filter((c) => c === "GET /session").length;
    source.drop();
    source.drop(); // the engine is down: the browser's retries fail too
    await settle();
    expect(asked()).toBe(1);
    expect(client.getSnapshot().connection).toBe("reconnecting");
    source.open();
    source.drop(); // a new drop after the stream came back asks again
    await settle();
    expect(asked()).toBe(2);
    expect(signedOut).not.toHaveBeenCalled();
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  test("a stream refused because the session ended signs out", async () => {
    client.start(signedOut);
    await settle();
    const source = FakeEventSource.latest();
    source.open();
    engine.signedIn = false;
    source.fail();
    await settle();
    expect(signedOut).toHaveBeenCalledOnce();
    expect(client.getSnapshot().connection).toBe("signed-out");
    expect(source.closed).toBe(true);
  });

  test("a stream refused while still signed in (busy) is opened again from the last event", async () => {
    client.start(signedOut);
    await settle();
    const source = FakeEventSource.latest();
    source.open();
    source.send(vaultEvent(9, "ada", "read"));
    source.fail();
    await settle();
    expect(client.getSnapshot().connection).toBe("reconnecting");
    expect(FakeEventSource.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(FIRST_WAIT);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.latest().url).toBe("/events?last_id=9");
    expect(signedOut).not.toHaveBeenCalled();
  });

  test("waits longer after each failure", async () => {
    client.start(signedOut);
    await settle();
    FakeEventSource.latest().fail();
    await settle();
    await vi.advanceTimersByTimeAsync(FIRST_WAIT);
    FakeEventSource.latest().fail();
    await settle();
    await vi.advanceTimersByTimeAsync(FIRST_WAIT);
    expect(FakeEventSource.instances).toHaveLength(2); // not yet: the second wait is longer
    await vi.advanceTimersByTimeAsync(SECOND_WAIT - FIRST_WAIT);
    expect(FakeEventSource.instances).toHaveLength(3);
  });

  test("stop() closes the stream and drops answers that come later", async () => {
    engine.events = [vaultEvent(1, "ada", "read")];
    client.start(signedOut);
    client.stop();
    await settle();
    expect(FakeEventSource.instances).toHaveLength(0);
    expect(seqs()).toEqual([]);
    client.start(signedOut);
    await settle();
    const source = FakeEventSource.latest();
    client.stop();
    expect(source.closed).toBe(true);
  });
});

describe("profiles (Task 3b)", () => {
  const profileCalls = () => engine.calls.filter((call) => call === "GET /agents").length;

  test("come with the agents at the start", async () => {
    engine.profiles = [agentProfile("Finch", { role: "vault" })];
    client.start(signedOut);
    await settle();
    expect(client.getSnapshot().profiles.map((p) => p.name)).toEqual(["Finch"]);
  });

  test("are asked for again once after a burst of writes to them, and not after reads", async () => {
    client.start(signedOut);
    await settle();
    const source = FakeEventSource.latest();
    source.open();
    expect(profileCalls()).toBe(1);
    source.send(vaultEvent(1, "ada", "read", { note: "Agents/Finch.md" }));
    await vi.advanceTimersByTimeAsync(PROFILES_AFTER_MS * 2);
    expect(profileCalls()).toBe(1);

    engine.profiles = [agentProfile("Finch", { color: "#f5a623" })];
    source.send(vaultEvent(2, "ada", "create", { note: "Agents/Finch.md", detail: { type: "agent" } }));
    await vi.advanceTimersByTimeAsync(PROFILES_AFTER_MS / 2);
    source.send(vaultEvent(3, "ada", "set-props", { note: "Agents/Finch.md" }));
    await vi.advanceTimersByTimeAsync(PROFILES_AFTER_MS);
    expect(profileCalls()).toBe(2);
    expect(client.getSnapshot().profiles[0]?.color).toBe("#f5a623");
  });

  test("a refresh answered 401 signs out; one that fails keeps the profiles shown", async () => {
    engine.profiles = [agentProfile("Finch")];
    client.start(signedOut);
    await settle();
    const source = FakeEventSource.latest();
    source.open();
    const working = globalThis.fetch;
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    source.send(vaultEvent(1, "ada", "append", { note: "Agents/Finch.md" }));
    await vi.advanceTimersByTimeAsync(PROFILES_AFTER_MS);
    expect(client.getSnapshot().profiles.map((p) => p.name)).toEqual(["Finch"]);
    expect(signedOut).not.toHaveBeenCalled();

    vi.stubGlobal("fetch", working);
    engine.signedIn = false;
    source.send(vaultEvent(2, "ada", "append", { note: "Agents/Finch.md" }));
    await vi.advanceTimersByTimeAsync(PROFILES_AFTER_MS);
    expect(signedOut).toHaveBeenCalledOnce();
  });

  test("stopping drops a refresh that hasn't run", async () => {
    client.start(signedOut);
    await settle();
    const source = FakeEventSource.latest();
    source.open();
    source.send(vaultEvent(1, "ada", "set-props", { note: "Agents/Finch.md" }));
    client.stop();
    await vi.advanceTimersByTimeAsync(PROFILES_AFTER_MS * 2);
    expect(profileCalls()).toBe(1);
  });

  test("L2: a note outside Agents/ made a profile by set-props is picked up", async () => {
    client.start(signedOut);
    await settle();
    const source = FakeEventSource.latest();
    source.open();
    engine.profiles = [agentProfile("Moss", { path: "Team/Moss.md", role: "research" })];
    source.send(vaultEvent(1, "ada", "set-props", { note: "Team/Moss.md", detail: { props: { type: "agent" } } }));
    await vi.advanceTimersByTimeAsync(PROFILES_AFTER_MS);
    expect(client.getSnapshot().profiles.map((p) => p.path)).toEqual(["Team/Moss.md"]);
  });

  test("L2: a refresh that fails is tried once more, and the stream reopening asks again", async () => {
    client.start(signedOut);
    await settle();
    const source = FakeEventSource.latest();
    source.open();
    const working = globalThis.fetch;
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    engine.profiles = [agentProfile("Finch")];
    source.send(vaultEvent(1, "ada", "create", { note: "Agents/Finch.md", detail: { type: "agent" } }));
    await vi.advanceTimersByTimeAsync(PROFILES_AFTER_MS);
    expect(client.getSnapshot().profiles).toEqual([]); // failed: the engine away for a moment
    vi.stubGlobal("fetch", working);
    await vi.advanceTimersByTimeAsync(RETRY_MS[0] ?? 1_000);
    expect(client.getSnapshot().profiles.map((p) => p.name)).toEqual(["Finch"]);

    engine.profiles = [agentProfile("Finch", { color: "#f5a623" })];
    source.drop();
    await settle();
    const before = profileCalls();
    source.open();
    await vi.advanceTimersByTimeAsync(PROFILES_AFTER_MS);
    expect(profileCalls()).toBe(before + 1);
    expect(client.getSnapshot().profiles[0]?.color).toBe("#f5a623");
  });

  test("L3: an open page asks for the profiles every minute, since no event reports an image", async () => {
    client.start(signedOut);
    await settle();
    FakeEventSource.latest().open();
    engine.profiles = [agentProfile("Finch", { avatar: "Agents/avatars/finch.png", avatar_version: "2-9" })];
    await vi.advanceTimersByTimeAsync(PROFILES_EVERY_MS + PROFILES_AFTER_MS);
    expect(profileCalls()).toBe(2);
    expect(client.getSnapshot().profiles[0]?.avatar_version).toBe("2-9");
    client.stop();
    await vi.advanceTimersByTimeAsync(PROFILES_EVERY_MS * 2);
    expect(profileCalls()).toBe(2);
  });
});

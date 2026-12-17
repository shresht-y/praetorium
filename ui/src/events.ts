// The one event stream the UI keeps open (docs/events.md, "Streaming"). It starts from the latest events
// (`GET /events`) and the agents seen in the last hour (`GET /agents`), then follows `GET /events` as a stream from
// the newest of them, so nothing is missed or shown twice. Screens read it through `subscribe`/`getSnapshot`.
// The agents' profiles come with `GET /agents` too, and are asked for again when an event may have changed one.
import { type AgentProfile, api, SignedOut } from "./api.ts";
import type { VaultEvent } from "./event.ts";
import { type Sighting, sight, sightingOf } from "./presence.ts";
import { touchesProfiles } from "./profiles.ts";


/** `connecting` until the first stream opens; `reconnecting` while it is down; `signed-out` once the session ended. */
export type Connection = "connecting" | "live" | "reconnecting" | "signed-out";

export interface EventsSnapshot {
  connection: Connection;
  events: readonly VaultEvent[]; // newest first, at most FEED_SIZE
  sightings: ReadonlyMap<string, Sighting>; // each agent's newest event
  profiles: readonly AgentProfile[]; // every agent profile in the vault, by name
  backlog: number; // the newest event the page started from (0 before): it and older ones happened before it opened
}

export const BACKLOG = 100; // events asked for at the start
export const FEED_SIZE = 500; // events kept in memory
export const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000]; // waits between attempts once the browser gives up
export const PROFILES_AFTER_MS = 500; // a burst of writes to profiles asks for them once, this long after the last
// No event reports an image added or replaced on disk, so an open page asks for the profiles this often too (audit
// 3b L3); a profile's `avatar_version` then gives a replaced image a new URL.
export const PROFILES_EVERY_MS = 60_000;

type Source = Pick<EventSource, "onopen" | "onmessage" | "onerror" | "readyState" | "close">;

export class EventClient {
  private snapshot: EventsSnapshot = { connection: "connecting", events: [], sightings: new Map(), profiles: [], backlog: 0 };
  private readonly listeners = new Set<() => void>();
  private source: Source | null = null;
  private timer: number | null = null;
  private profilesTimer: number | null = null;
  private profilesPoll: number | null = null;
  private dropped = false; // the stream dropped since it last opened: ask for the profiles when it reopens
  private lastSeq = 0;
  private failures = 0;
  private running = false;
  private generation = 0; // a stop() makes answers to earlier requests stale
  private asked = false; // whether the session was asked about since the stream last opened
  private onSignedOut: () => void = () => undefined;

  constructor(private readonly open: (url: string) => Source = (url) => new EventSource(url)) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): EventsSnapshot => this.snapshot;

  /** Open the stream; `onSignedOut` is called if the session ends (signed out elsewhere, expired, revoked). */
  start(onSignedOut: () => void): void {
    if (this.running) return;
    this.onSignedOut = onSignedOut;
    this.running = true;
    this.failures = 0;
    this.dropped = false;
    void this.begin(this.generation);
    this.profilesPoll = window.setInterval(() => {
      this.askForProfiles();
    }, PROFILES_EVERY_MS);
  }

  stop(): void {
    this.running = false;
    this.generation += 1;
    this.source?.close();
    this.source = null;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    if (this.profilesTimer !== null) window.clearTimeout(this.profilesTimer);
    this.profilesTimer = null;
    if (this.profilesPoll !== null) window.clearInterval(this.profilesPoll);
    this.profilesPoll = null;
  }

  /** The backlog and the agents, then the stream from the newest event. */
  private async begin(generation: number): Promise<void> {
    try {
      const [{ events }, { agents, profiles }] = await Promise.all([api.events(BACKLOG), api.agents()]);
      if (generation !== this.generation) return;
      const sightings = new Map<string, Sighting>();
      for (const agent of agents) sight(sightings, { ...agent, active: agent.state === "idle" ? "reading" : agent.state });
      for (const event of [...events].reverse()) sight(sightings, sightingOf(event));
      this.lastSeq = events.reduce((most, event) => Math.max(most, event.seq), 0);
      this.update({ events: events.slice(0, FEED_SIZE), sightings, profiles, backlog: this.lastSeq });
      this.connect();
    } catch (error) {
      if (generation !== this.generation) return;
      if (error instanceof SignedOut) {
        this.signedOut();
      } else {
        this.update({ connection: "reconnecting" });
        this.later(() => void this.begin(generation));
      }
    }
  }

  private connect(): void {
    const source = this.open(`/events?last_id=${String(this.lastSeq)}`);
    this.source = source;
    source.onopen = () => {
      this.failures = 0;
      this.asked = false;
      this.update({ connection: "live" });
      if (this.dropped) {
        // what changed while the stream was down is replayed, but an outside change may not be (audit 3b L2)
        this.dropped = false;
        this.askForProfiles();
      }
    };
    source.onmessage = (message: MessageEvent<string>) => {
      this.receive(message.data);
    };
    source.onerror = () => {
      this.dropped = true;
      if (source.readyState !== EventSource.CLOSED) {
        this.update({ connection: "reconnecting" }); // the browser tries again by itself, from Last-Event-ID
        // The engine also ends a stream when its sign-in ends (a revoke, a sign-out elsewhere). Ask now rather than
        // wait for the browser's retry to be refused, about 2 s later (audit L3); once per drop.
        if (!this.asked) {
          this.asked = true;
          void this.ask(this.generation);
        }
        return;
      }
      // the browser gave up (a 401 when the session ended, or a 503 when the engine is busy): find out which
      source.close();
      this.source = null;
      this.update({ connection: "reconnecting" });
      void this.recover(this.generation);
    };
  }

  private async recover(generation: number): Promise<void> {
    try {
      const session = await api.session();
      if (generation !== this.generation) return;
      if (!session.signed_in) {
        this.signedOut();
        return;
      }
    } catch (error) {
      if (generation !== this.generation) return;
      if (error instanceof SignedOut) {
        this.signedOut();
        return;
      }
    }
    this.later(() => {
      this.connect();
    });
  }

  /** Sign out if the session has ended; anything else (signed in, or the engine down) leaves the browser retrying. */
  private async ask(generation: number): Promise<void> {
    let signedIn: boolean;
    try {
      signedIn = (await api.session()).signed_in;
    } catch (error) {
      signedIn = !(error instanceof SignedOut);
    }
    if (generation === this.generation && !signedIn) this.signedOut();
  }

  private receive(data: string): void {
    let event: VaultEvent;
    try {
      event = JSON.parse(data) as VaultEvent;
    } catch {
      return;
    }
    if (typeof event.seq !== "number" || event.seq <= this.lastSeq) return; // already shown
    this.lastSeq = event.seq;
    const sightings = new Map(this.snapshot.sightings);
    sight(sightings, sightingOf(event));
    this.update({
      events: [event, ...this.snapshot.events].slice(0, FEED_SIZE),
      sightings,
    });
    if (touchesProfiles(event, this.snapshot.profiles)) this.askForProfiles();
  }

  /** Ask for the profiles again, `PROFILES_AFTER_MS` after the latest event that may have changed one. A 401 signs
   * out; any other failure (the engine away for a moment) is tried once more after `RETRY_MS[0]`, and after that the
   * profiles shown stay until the next change or the minute's refresh (audit 3b L2). */
  private askForProfiles(): void {
    if (this.profilesTimer !== null) window.clearTimeout(this.profilesTimer);
    const generation = this.generation;
    this.profilesTimer = window.setTimeout(() => {
      this.profilesTimer = null;
      this.fetchProfiles(generation, 1);
    }, PROFILES_AFTER_MS);
  }

  private fetchProfiles(generation: number, retries: number): void {
    api.agents().then(
      ({ profiles }) => {
        if (generation === this.generation) this.update({ profiles });
      },
      (error: unknown) => {
        if (generation !== this.generation) return;
        if (error instanceof SignedOut) {
          this.signedOut();
        } else if (retries > 0 && this.profilesTimer === null) {
          this.profilesTimer = window.setTimeout(() => {
            this.profilesTimer = null;
            this.fetchProfiles(generation, retries - 1);
          }, RETRY_MS[0] ?? 1_000);
        }
      },
    );
  }

  private signedOut(): void {
    this.stop();
    this.update({ connection: "signed-out" });
    this.onSignedOut();
  }

  private later(attempt: () => void): void {
    if (!this.running) return;
    const wait = RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)] ?? 30_000;
    this.failures += 1;
    this.timer = window.setTimeout(() => {
      this.timer = null;
      if (this.running) attempt();
    }, wait);
  }

  private update(change: Partial<EventsSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }
}

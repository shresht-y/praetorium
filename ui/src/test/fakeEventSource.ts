// A stand-in for the browser's EventSource (jsdom has none): tests open it, send events and drop it by hand.
import type { VaultEvent } from "../event.ts";

export class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readyState = FakeEventSource.CONNECTING;
  closed = false;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  static latest(): FakeEventSource {
    const source = FakeEventSource.instances.at(-1);
    if (source === undefined) throw new Error("No EventSource was opened");
    return source;
  }

  open(): void {
    this.readyState = FakeEventSource.OPEN;
    this.onopen?.(new Event("open"));
  }

  send(event: VaultEvent | string): void {
    const data = typeof event === "string" ? event : JSON.stringify(event);
    this.onmessage?.(new MessageEvent("message", { data }));
  }

  /** The connection dropped and the browser is trying again by itself. */
  drop(): void {
    this.readyState = FakeEventSource.CONNECTING;
    this.onerror?.(new Event("error"));
  }

  /** The browser gave up: the engine answered 401 or 503. */
  fail(): void {
    this.readyState = FakeEventSource.CLOSED;
    this.onerror?.(new Event("error"));
  }

  close(): void {
    this.readyState = FakeEventSource.CLOSED;
    this.closed = true;
  }
}

/** An event `ageS` seconds old by the browser's clock. */
export function vaultEvent(
  seq: number,
  agent: string,
  kind: string,
  { ageS = 0, note = "Knowledge/SQLite.md", section = null, detail = {} }: Partial<{
    ageS: number;
    note: string | null;
    section: string | null;
    detail: Record<string, unknown>;
  }> = {},
): VaultEvent {
  const ts = new Date(Date.now() - ageS * 1000).toISOString();
  return { v: 1, seq, ts, agent, role: "dev", session: "s1", kind, note, section, detail };
}

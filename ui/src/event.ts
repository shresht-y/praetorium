// One event as the engine records and streams it (docs/events.md). On its own, without the browser's types, so the
// browser tests' fake engine (e2e/fake-engine.ts, plain Node) can share it and the presence rule.
export interface VaultEvent {
  v: number;
  seq: number;
  ts: string;
  agent: string;
  role: string;
  session: string;
  kind: string;
  note: string | null;
  section: string | null;
  detail: Record<string, unknown>;
}

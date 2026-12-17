// The event kinds that change the vault (plain TypeScript, so the browser tests' fake engine, run by Node alone,
// shares it: its /versions are the notes these events wrote).
/** The kinds that can change the graph: every write, a rename, and a change made outside Praetorium. */
export const GRAPH_KINDS: ReadonlySet<string> = new Set([
  "append",
  "supersede",
  "set-props",
  "create",
  "draft",
  "write",
  "rename",
  "migration",
  "external_change",
]);

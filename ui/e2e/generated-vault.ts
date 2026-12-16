// A generated vault for the live graph's performance test (Task 3c, increment 7): the size set at planning, 5,000
// notes and 20,000 links, shaped like a real vault (folders, types, tags, a few hubs, some old notes, links to notes
// not written yet), and a stream of agents at work on it. Seeded, so every run measures the same thing.
import type { VaultGraph } from "../src/api.ts";
import type { VaultEvent } from "../src/event.ts";

/** A small seeded random generator (mulberry32): the same seed, the same vault. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FOLDERS = ["Knowledge", "Knowledge/Tools", "Knowledge/Languages", "Projects", "Decisions", "Daily", "Sources"];
const TYPES = ["knowledge", "project", "decision", "daily", "source"];
const STATUSES = ["active", "active", "active", "draft", "archived"];
const TAGS = ["git", "python", "ci", "database", "windows", "linux", "docker", "testing", "release", "security"];

export function generatedVault(notes: number, links: number, seed = 7): VaultGraph {
  const rnd = random(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)] as T;
  const nodes: VaultGraph["nodes"] = [];
  const paths: string[] = [];
  for (let i = 0; i < notes; i++) {
    const folder = pick(FOLDERS);
    const path = `${folder}/Note ${String(i)}.md`;
    paths.push(path);
    const age = rnd() < 0.15 ? 200 + Math.floor(rnd() * 600) : Math.floor(rnd() * 170); // days; ~15% old
    const type = pick(TYPES);
    const status = pick(STATUSES);
    nodes.push({
      path,
      id: `n-${String(i)}`,
      title: `Note ${String(i)}`,
      type,
      status,
      active: status === "active", // the default schema's active statuses
      tokens: 50 + Math.floor(rnd() * 2000),
      updated: new Date(Date.UTC(2026, 11, 1) - age * 86_400_000).toISOString().slice(0, 10),
      tags: rnd() < 0.7 ? [pick(TAGS)] : [],
      aliases: [],
    });
  }
  const unresolved = Math.round(notes * 0.02);
  for (let i = 0; i < unresolved; i++) nodes.push({ path: null, target: `Someday ${String(i)}` });

  // links: most notes link to a few others, with a pull toward a few hubs (the first notes), as real vaults do
  const edges: VaultGraph["edges"] = [];
  const seen = new Set<string>();
  while (edges.length < links) {
    const from = Math.floor(rnd() * notes);
    if (rnd() < 0.03) {
      const target = `Someday ${String(Math.floor(rnd() * unresolved))}`;
      const key = `${String(from)}>?${target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ src: paths[from] ?? "", dest: null, target, links: 1 });
      continue;
    }
    const to = rnd() < 0.2 ? Math.floor(rnd() * 40) : Math.floor(rnd() * notes);
    const key = `${String(from)}>${String(to)}`;
    if (from === to || seen.has(key)) continue;
    seen.add(key);
    const dest = paths[to] ?? "";
    edges.push({ src: paths[from] ?? "", dest, target: dest.replace(/^.*\//u, "").replace(/\.md$/u, ""), links: 1 });
  }
  return { nodes, edges };
}

/** Agents at work on the vault: reads mostly, then leases and releases, waits, and a few writes (each write makes
 * the graph ask for `/graph` again). Without seq and ts: the fake engine numbers and stamps them as they happen. */
export function generatedEvents(vault: VaultGraph, count: number, seed = 11): Partial<VaultEvent>[] {
  const rnd = random(seed);
  const notes = vault.nodes.flatMap((node) => (node.path === null ? [] : [node.path]));
  const agents = Array.from({ length: 12 }, (_, i) => `agent-${String(i)}`);
  const out: Partial<VaultEvent>[] = [];
  for (let i = 0; i < count; i++) {
    const agent = agents[i % agents.length] ?? "agent-0";
    const note = notes[Math.floor(rnd() * notes.length)] ?? null;
    const roll = rnd();
    const kind = roll < 0.6 ? "read" : roll < 0.72 ? "lease" : roll < 0.84 ? "release" : roll < 0.92 ? "wait" : "append";
    const detail = kind === "lease" || kind === "release" || kind === "wait" ? { scope: note } : {};
    out.push({ agent, role: "dev", session: `${agent}-1`, kind, note, detail });
  }
  return out;
}

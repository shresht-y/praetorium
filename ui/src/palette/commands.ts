// The command palette's registry (Task 3g): every command the hub offers, each with whether it applies now (on this
// screen, with this note or agent open, with the log filtered), and what it does. The palette lists only the commands
// that apply, the ones used lately first (the last 100, remembered by this browser), and finds them fuzzily by name.
// Commands come in families: going to a screen, things to do with what is open now, the live leases dialog, and one
// command per note in the vault and per agent known (opening it).
import {
  DEFAULT_FILTERS,
  type LogFilters,
  logUrl,
} from "../activity/filters.ts";
import { fuzzyMatch } from "../notes/fuzzy.ts";
import { SCREENS, type ScreenId } from "../screens.ts";

export const USED_KEY = "praetorium.commands.v1";
export const USED_MAX = 100;
export const SHOWN_MAX = 50; // options listed at once: typing narrows the rest down

/** What is open now, which decides the commands that apply. */
export interface PaletteContext {
  screen: ScreenId;
  note: string | null; // the note open in the Notes screen
  agent: string | null; // the agent whose page the Agents screen shows; null for the list
  log: LogFilters; // the log's filters as the address last had them
  notes: readonly { path: string; title: string; aliases: readonly string[] }[]; // the vault's (empty while loading)
  agents: readonly string[]; // every agent known: profiles, and agents seen lately
}

/** What commands do: the shell's own moves, given to the palette. */
export interface Actions {
  select: (screen: ScreenId) => void; // as the rail does: back to the screen as it was left
  openNote: (path: string) => void;
  openAgent: (name: string | null) => void;
  showInGraph: (path: string) => void;
  go: (url: string) => void;
  showLeases: () => void;
}

export type Group = "Here" | "Screens" | "Leases" | "Agents" | "Notes";

export interface Command {
  id: string; // stable: what the palette remembers as used
  title: string;
  group: Group;
  hint: string; // beside the title: a folder, a role, the screen
  keywords: string; // also matched, more weakly: aliases, a path
  run: (actions: Actions) => void;
}

interface Definition {
  id: string;
  group: Group;
  title: (ctx: PaletteContext) => string;
  applies: (ctx: PaletteContext) => boolean;
  run: (ctx: PaletteContext, actions: Actions) => void;
}

const noteTitle = (ctx: PaletteContext, path: string) =>
  ctx.notes.find((note) => note.path === path)?.title ??
  (path.split("/").at(-1) ?? path).replace(/\.md$/u, "");
const filtered = (log: LogFilters) =>
  log.agent !== null || log.note !== null || log.kinds.length > 0;

/** The fixed commands: each says whether it applies now. */
export const DEFINITIONS: readonly Definition[] = [
  {
    id: "here:note-in-graph",
    group: "Here",
    title: (ctx) => `Show ${noteTitle(ctx, ctx.note ?? "")} in the graph`,
    applies: (ctx) => ctx.screen === "notes" && ctx.note !== null,
    run: (ctx, act) => {
      if (ctx.note !== null) act.showInGraph(ctx.note);
    },
  },
  {
    id: "here:note-activity",
    group: "Here",
    title: (ctx) => `Activity on ${noteTitle(ctx, ctx.note ?? "")}`,
    applies: (ctx) => ctx.screen === "notes" && ctx.note !== null,
    run: (ctx, act) => {
      act.go(logUrl({ ...DEFAULT_FILTERS, note: ctx.note, range: "7d" }));
    },
  },
  {
    id: "here:agent-activity",
    group: "Here",
    title: (ctx) => `Activity of ${ctx.agent ?? ""}`,
    applies: (ctx) => ctx.screen === "agents" && ctx.agent !== null,
    run: (ctx, act) => {
      act.go(logUrl({ ...DEFAULT_FILTERS, agent: ctx.agent, range: "30d" }));
    },
  },
  {
    id: "here:all-agents",
    group: "Here",
    title: () => "All agents",
    applies: (ctx) => ctx.screen === "agents" && ctx.agent !== null,
    run: (_ctx, act) => {
      act.openAgent(null);
    },
  },
  {
    id: "here:clear-log",
    group: "Here",
    title: () => "Clear the log's filters",
    applies: (ctx) => ctx.screen === "activity" && filtered(ctx.log),
    run: (ctx, act) => {
      act.go(logUrl({ ...DEFAULT_FILTERS, range: ctx.log.range }));
    },
  },
  ...SCREENS.map((screen): Definition => ({
    id: `screen:${screen.id}`,
    group: "Screens",
    title: () => `Go to ${screen.title}`,
    applies: (ctx) => screen.available && ctx.screen !== screen.id,
    run: (_ctx, act) => {
      act.select(screen.id);
    },
  })),
  {
    id: "leases",
    group: "Leases",
    title: () => "Show edit locks",
    applies: () => true,
    run: (_ctx, act) => {
      act.showLeases();
    },
  },
];

const folderOf = (path: string) => path.split("/").slice(0, -1).join("/");

/** The commands that apply now, in the palette's order with nothing typed (before the used ones are lifted). */
export function commandsFor(ctx: PaletteContext): Command[] {
  const fixed = DEFINITIONS.filter((d) => d.applies(ctx)).map((d): Command => ({
    id: d.id,
    title: d.title(ctx),
    group: d.group,
    hint: d.group === "Here" ? "here" : "",
    keywords: "",
    run: (act) => {
      d.run(ctx, act);
    },
  }));
  const here = (name: string) =>
    ctx.screen === "agents" &&
    ctx.agent !== null &&
    ctx.agent.toLowerCase() === name.toLowerCase();
  const agents = ctx.agents
    .filter((name) => !here(name))
    .map((name): Command => ({
      id: `agent:${name.toLowerCase()}`,
      title: name,
      group: "Agents",
      hint: "agent",
      keywords: "",
      run: (act) => {
        act.openAgent(name);
      },
    }));
  const notes = ctx.notes
    .filter((note) => !(ctx.screen === "notes" && ctx.note === note.path))
    .map((note): Command => ({
      id: `note:${note.path}`,
      title: note.title,
      group: "Notes",
      hint: folderOf(note.path),
      keywords: [...note.aliases, note.path].join(" "),
      run: (act) => {
        act.openNote(note.path);
      },
    }));
  return [...fixed, ...agents, ...notes];
}

export interface Found {
  command: Command;
  marks: number[]; // in the title
  score: number;
}

const KEYWORD_WEIGHT = 0.6; // an alias or a path matching counts less than the title
const USED_BONUS = 4; // a command used lately wins a close race
const KEEP_ABOVE = 0.4; // far weaker matches than the best are noise beside it

/** The commands to list for `query`: with nothing typed, the used ones (newest first) and then the rest in order;
 * otherwise the ones whose title (or keywords) match, best first. At most `SHOWN_MAX`. */
export function find(
  commands: readonly Command[],
  query: string,
  used: readonly string[],
): Found[] {
  const rank = new Map(used.map((id, i) => [id, i]));
  if (query.trim() === "") {
    const lifted = commands
      .filter((c) => rank.has(c.id))
      .sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
    const rest = commands.filter((c) => !rank.has(c.id));
    return [...lifted, ...rest]
      .slice(0, SHOWN_MAX)
      .map((command) => ({ command, marks: [], score: 0 }));
  }
  const found: Found[] = [];
  for (const command of commands) {
    const title = fuzzyMatch(query, command.title);
    const keyword =
      command.keywords === "" ? null : fuzzyMatch(query, command.keywords);
    const best = Math.max(
      title?.score ?? -Infinity,
      (keyword?.score ?? -Infinity) * KEYWORD_WEIGHT,
    );
    if (best === -Infinity) continue;
    const bonus = rank.has(command.id)
      ? USED_BONUS * (1 - (rank.get(command.id) ?? 0) / USED_MAX)
      : 0;
    found.push({
      command,
      marks: title !== null && title.score >= best ? title.marks : [],
      score: best + bonus,
    });
  }
  found.sort(
    (a, b) =>
      b.score - a.score || a.command.title.localeCompare(b.command.title),
  );
  const top = found[0]?.score ?? 0;
  return found
    .filter((f) => top <= 0 || f.score >= top * KEEP_ABOVE)
    .slice(0, SHOWN_MAX);
}

/** The commands used lately, newest first. */
export function usedCommands(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(USED_KEY) ?? "[]");
    return Array.isArray(stored)
      ? stored.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return []; // storage refused, or not ours
  }
}

/** Put a command first among the used ones, keeping the last `USED_MAX`. */
export function rememberUsed(id: string): void {
  const list = [id, ...usedCommands().filter((item) => item !== id)].slice(
    0,
    USED_MAX,
  );
  try {
    localStorage.setItem(USED_KEY, JSON.stringify(list));
  } catch {
    // not remembered
  }
}

/** Whether a key press is the palette's shortcut: Ctrl or ⌘ with P (the browser's "print", taken over), with the key in
 * P's place on a layout whose keys aren't Latin letters, as the quick switcher does for O. */
export function isPaletteKey(
  event: Pick<
    KeyboardEvent,
    "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "key" | "code"
  >,
): boolean {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey)
    return false;
  const key = event.key.toLowerCase();
  return key === "p" || (!/^[a-z]$/u.test(key) && event.code === "KeyP");
}

/** The shortcut, as this platform writes it. */
export function paletteShortcut(platform: string = navigator.platform): string {
  return /mac|iphone|ipad/iu.test(platform) ? "⌘P" : "Ctrl+P";
}

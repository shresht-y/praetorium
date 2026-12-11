// The hub's looks as data (Task 3d; owner decision 2026-12-09, issue #42): each preset is a few seed colors and a
// heading font, and every other token is derived from them (derive.ts). Synapse is the default; tokens.css holds its
// derived values, so the page looks right before any script runs.

/** The heading fonts the hub bundles (tokens.css has an @font-face for each; a browser fetches only the one in use),
 * each with the generic family to fall back on while it loads. */
export const DISPLAY_FONTS = {
  "Space Grotesk Variable": "sans-serif",
  "Fraunces Variable": "serif",
  "IBM Plex Sans Variable": "sans-serif",
} as const;

export type DisplayFont = keyof typeof DISPLAY_FONTS;

/** What a theme is made from: the ground, the text on it, the accent, the three presence colors and a heading font. */
export interface Seeds {
  ground: string; // the page's background; surfaces, lines and greys are derived between it and the text
  text: string;
  accent: string; // the active rail item, primary buttons, links, the picked note
  reading: string; // presence (docs/events.md, "Presence"): the graph's rings and the agents' states
  editing: string;
  waiting: string;
  display: DisplayFont; // the heading font, one of those bundled
}

export interface Preset {
  id: string; // as `?theme=` names it
  name: string;
  seeds: Seeds;
}

export const SYNAPSE: Preset = {
  id: "synapse",
  name: "Synapse",
  seeds: {
    ground: "#080c13",
    text: "#e6f1f5",
    accent: "#3ee0c3",
    reading: "#5fb8ff",
    editing: "#ff6b8b",
    waiting: "#f2b84b",
    display: "Space Grotesk Variable",
  },
};

export const GREY_MATTER: Preset = {
  id: "grey-matter",
  name: "Grey Matter",
  seeds: {
    ground: "#151010",
    text: "#f4ece7",
    accent: "#ff8a6e",
    reading: "#8fd3c2",
    editing: "#f5c451",
    waiting: "#a9b8ff",
    display: "Fraunces Variable",
  },
};

export const BRAINBOW: Preset = {
  id: "brainbow",
  name: "Brainbow",
  seeds: {
    ground: "#040405",
    text: "#f3f3f0",
    accent: "#b8f34a",
    reading: "#4fc3ff",
    editing: "#ff4fa0",
    waiting: "#ffd23f",
    display: "IBM Plex Sans Variable",
  },
};

/** Every preset, the default first. */
export const PRESETS: readonly Preset[] = [SYNAPSE, GREY_MATTER, BRAINBOW];

export const DEFAULT_PRESET = SYNAPSE;

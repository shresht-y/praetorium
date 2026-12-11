// Which preset the page shows, and putting it on the page (Task 3d). Until Settings › Appearance (Task 3l) saves a
// choice, a preset is picked for one visit with `?theme=<id>` (`/app/?theme=grey-matter`), for screenshots and
// trying one out; anything else is the default. It is applied before the first render, since the graph's renderer
// reads the tokens once, at start (graph/renderer.ts).
import { deriveTokens, displayFont } from "./derive.ts";
import { DEFAULT_PRESET, type Preset, PRESETS } from "./presets.ts";

/** The preset a page address asks for (`?theme=<id>`, any letter case), else the default. */
export function presetFor(search: string): Preset {
  const wanted = new URLSearchParams(search).get("theme")?.trim().toLowerCase();
  return PRESETS.find((preset) => preset.id === wanted) ?? DEFAULT_PRESET;
}

/** Put `preset`'s colors and heading font on `root`. The default's are tokens.css's own, so it only marks which
 * preset is shown (`data-theme`, which the browser tests read). Another preset's tokens are set inline on `root`, over
 * the stylesheet's, through the CSSOM, which no Content-Security-Policy governs: so it keeps working if the engine's
 * policy ever stops allowing inline styles (today it allows them). */
export function applyTheme(preset: Preset, root: HTMLElement = document.documentElement): void {
  if (preset !== DEFAULT_PRESET) {
    for (const [name, value] of Object.entries(deriveTokens(preset.seeds))) root.style.setProperty(name, value);
    root.style.setProperty("--font-display", displayFont(preset.seeds));
  }
  root.dataset.theme = preset.id;
}

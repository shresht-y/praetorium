// Writes the default preset's derived colors into src/styles/tokens.css (Task 3d), between its markers. Run it after
// changing a preset or the derivation (`npm run tokens`); a unit test fails until the stylesheet matches.
import { readFileSync, writeFileSync } from "node:fs";
import { replaceColorBlock } from "../src/theme/css.ts";
import { deriveTokens } from "../src/theme/derive.ts";
import { DEFAULT_PRESET } from "../src/theme/presets.ts";

const path = new URL("../src/styles/tokens.css", import.meta.url);
const before = readFileSync(path, "utf8");
const after = replaceColorBlock(before, deriveTokens(DEFAULT_PRESET.seeds));
if (after === before) {
  console.log(`tokens: tokens.css already holds ${DEFAULT_PRESET.name}'s colors`);
} else {
  writeFileSync(path, after);
  console.log(`tokens: wrote ${DEFAULT_PRESET.name}'s colors into tokens.css`);
}

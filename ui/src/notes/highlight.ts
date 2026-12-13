// Code blocks in colour (Task 3e): Shiki, loaded on demand (a chunk of its own, and one per language), with its
// JavaScript regex engine (no WebAssembly, so the hub's Content-Security-Policy stays as it is). The colours are the
// theme's: Shiki's css-variables theme names each token's role, and markdown.css gives each role a token colour that
// the readability checks cover (theme/readability.ts). A language not listed here stays plain text, as does math until
// it gets a renderer of its own; Mermaid is drawn instead (diagram.ts).
import type { HighlighterCore, LanguageRegistration } from "shiki/core";

type Grammar = () => Promise<{ default: LanguageRegistration[] }>;

// about 25 languages, by how often they turn up in notes about software; each is loaded the first time it is shown.
// All are kept: they cost nothing until a note shows one (owner decision 2026-12-13, with the build at 3065 KB of
// the 4 MB cap of the time; the cap is now two budgets, scripts/check-size.ts)
const GRAMMARS: Record<string, Grammar> = {
  shellscript: () => import("@shikijs/langs/shellscript"),
  powershell: () => import("@shikijs/langs/powershell"),
  python: () => import("@shikijs/langs/python"),
  javascript: () => import("@shikijs/langs/javascript"),
  typescript: () => import("@shikijs/langs/typescript"),
  tsx: () => import("@shikijs/langs/tsx"),
  json: () => import("@shikijs/langs/json"),
  jsonc: () => import("@shikijs/langs/jsonc"),
  yaml: () => import("@shikijs/langs/yaml"),
  toml: () => import("@shikijs/langs/toml"),
  html: () => import("@shikijs/langs/html"),
  css: () => import("@shikijs/langs/css"),
  markdown: () => import("@shikijs/langs/markdown"),
  sql: () => import("@shikijs/langs/sql"),
  rust: () => import("@shikijs/langs/rust"),
  go: () => import("@shikijs/langs/go"),
  java: () => import("@shikijs/langs/java"),
  c: () => import("@shikijs/langs/c"),
  csharp: () => import("@shikijs/langs/csharp"),
  kotlin: () => import("@shikijs/langs/kotlin"),
  lua: () => import("@shikijs/langs/lua"),
  diff: () => import("@shikijs/langs/diff"),
  docker: () => import("@shikijs/langs/docker"),
  ini: () => import("@shikijs/langs/ini"),
  xml: () => import("@shikijs/langs/xml"),
};

// what people write after the fence, as Obsidian takes it
const ALIASES: Record<string, string> = {
  bash: "shellscript",
  sh: "shellscript",
  shell: "shellscript",
  zsh: "shellscript",
  console: "shellscript",
  ps1: "powershell",
  pwsh: "powershell",
  ps: "powershell",
  py: "python",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "tsx",
  ts: "typescript",
  mts: "typescript",
  yml: "yaml",
  htm: "html",
  md: "markdown",
  rs: "rust",
  golang: "go",
  h: "c",
  cs: "csharp",
  "c#": "csharp",
  kt: "kotlin",
  patch: "diff",
  dockerfile: "docker",
  conf: "ini",
  cfg: "ini",
  svg: "xml",
};

/** The grammar a fence's language names, or null for one shown as plain text. */
export function grammarOf(lang: string): string | null {
  const name = ALIASES[lang] ?? lang;
  return Object.hasOwn(GRAMMARS, name) ? name : null;
}

const THEME = "praetorium";
// Shiki's css-variables theme gives each token `var(--shiki-token-<role>)`; we keep the role as a class instead
const ROLE = /^var\(--shiki-token-([a-z-]+)\)$/;

let highlighter: Promise<HighlighterCore> | null = null;
const loading = new Map<string, Promise<void>>();

function core(): Promise<HighlighterCore> {
  highlighter ??= (async () => {
    const [{ createHighlighterCore, createCssVariablesTheme }, { createJavaScriptRegexEngine }] = await Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
    ]);
    return createHighlighterCore({
      themes: [createCssVariablesTheme({ name: THEME, variablePrefix: "--shiki-" })],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    });
  })().catch((error: unknown) => {
    highlighter = null; // a load that failed (the network, chunks renamed by an upgrade) is tried again next time (audit L12)
    throw error;
  });
  return highlighter;
}

async function ready(name: string): Promise<HighlighterCore> {
  const shiki = await core();
  let load = loading.get(name);
  if (load === undefined) {
    const grammar = GRAMMARS[name];
    if (grammar === undefined) throw new Error(`No grammar ${name}`);
    load = grammar().then((module) => shiki.loadLanguage(...module.default));
    loading.set(name, load);
    load.catch(() => loading.delete(name)); // as above: a grammar that failed to load is asked for again
  }
  await load;
  return shiki;
}

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** `code` in colour, as lines of spans: `<span class="line"><span class="tok-keyword">def</span> …</span>`. */
export async function highlight(code: string, lang: string): Promise<string | null> {
  const name = grammarOf(lang);
  if (name === null) return null;
  const shiki = await ready(name);
  const lines = shiki.codeToTokensBase(code.replace(/\n$/, ""), { lang: name, theme: THEME });
  return lines
    .map((line) => {
      const spans = line.map((token) => {
        const role = ROLE.exec(token.color ?? "")?.[1];
        const text = escapeHtml(token.content);
        return role === undefined ? text : `<span class="tok-${role}">${text}</span>`;
      });
      return `<span class="line">${spans.join("")}</span>`;
    })
    .join("\n");
}

/** Colour every code block under `root` whose language has a grammar; quietly leave the rest (and any that fail). */
export function highlightAll(root: ParentNode, isLive: () => boolean = () => true): void {
  for (const block of root.querySelectorAll<HTMLElement>(".code-block[data-lang]:not([data-highlighted])")) {
    const lang = block.dataset.lang ?? "";
    const code = block.querySelector("code");
    if (code === null || grammarOf(lang) === null) continue;
    block.dataset.highlighted = "pending";
    const text = code.textContent;
    highlight(text, lang).then(
      (html) => {
        if (html === null || !isLive() || !code.isConnected) return;
        code.innerHTML = html;
        block.dataset.highlighted = "yes";
      },
      () => {
        block.dataset.highlighted = "failed"; // a grammar that didn't load: the code stays plain, and readable
      },
    );
  }
}

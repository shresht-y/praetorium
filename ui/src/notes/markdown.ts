// The reading view's markdown (Task 3e): a note's body rendered as Obsidian renders it, with markdown-it and rules of
// our own for what Obsidian adds. Links are resolved by the engine (`resolved`, from `GET /notes?…&render=1`), so a
// link here goes where the engine, and Obsidian, say it goes.
// - Wikilinks `[[target#heading|alias]]` and `[[target#^block]]`, and markdown links to vault files; a target no note
//   has is shown as not written yet. Links to the web open in a new tab.
// - `![[Note]]`, `![[Note#Heading]]` and `![[Note#^block]]` become placeholders the reader fills in (NoteBody.tsx);
//   `![[image.png|200]]` and `![alt|200x100](image.png)` are images through the engine's `/files`. Other files (a PDF)
//   are named, not shown: `/files` serves images only. An image on the web becomes a link to it (`Image: alt ↗`): the
//   engine's CSP lets the page load images only from itself, so a note's author can't learn who reads it and when.
// - A reference-style link the engine didn't index (`[text][ref]`) is shown as its text, not as a link to nowhere.
// - Code blocks carry their language, a line per line (numbered by CSS), and Copy and Wrap buttons; the reader
//   colours them with Shiki once it has loaded (notes/highlight.ts).
// - Callouts `> [!type] Title`, folding with `+` (open) or `-` (closed); tags `#tag`; block IDs `^id`, hidden and
//   kept as the block's `data-block`; headings keep their text and line for links and the outline.
// - `==highlight==`, `%%comments%%` and `<!-- HTML comments -->` (hidden), task lists `- [ ]` and `- [x]`, footnotes, tables, strikethrough,
//   bare URLs, and single line breaks kept (Obsidian's default).
// - Raw HTML is shown as text (owner decision 2026-12-10), and markdown-it refuses `javascript:` and similar links.
import MarkdownIt from "markdown-it";
import type { StateBlock, StateCore, StateInline, Token } from "markdown-it";
import footnote from "markdown-it-footnote";
import mark from "markdown-it-mark";
import { pathForNote } from "./current.ts";

// markdown-it's env: it carries these through every rule, and plugins (footnotes) add their own state to it
export type RenderEnv = {
  path: string; // the note rendered: its links are written there
  resolved: Readonly<Record<string, string | null>>; // each target written in it -> the vault path, or null
  lineOffset: number; // lines above the body (the frontmatter), so a heading's line is the file's
  docId: string; // footnotes' ids start with it, so two notes on one page (an embed) don't share them
};

/** A short id for a note's footnotes: the same note always gets the same one. */
function docIdOf(path: string): string {
  let hash = 2166136261;
  for (let i = 0; i < path.length; i += 1) hash = Math.imul(hash ^ path.charCodeAt(i), 16777619);
  return `n${(hash >>> 0).toString(36)}`;
}

function envOf(env: unknown): RenderEnv {
  return env as RenderEnv;
}

const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
md.use(footnote).use(mark);

/** The body of a note: its text after the frontmatter, and how many lines that skips. As the engine reads it: an
 * opening `---` on the first line and a closing `---` or `...`; without the closing line there is no frontmatter. */
export function splitFrontmatter(text: string): { body: string; offset: number } {
  const lines = text.split("\n");
  if ((lines[0] ?? "").replace(/\r$/, "").replace(/^\uFEFF/, "") !== "---") return { body: text, offset: 0 };
  const close = lines.findIndex((line, i) => i > 0 && ["---", "..."].includes(line.replace(/\r$/, "")));
  if (close === -1) return { body: text, offset: 0 };
  return { body: lines.slice(close + 1).join("\n"), offset: close + 1 };
}

/** A note's body as HTML. `place` tells apart renderings of the same note on one page (the reader, an embed, a
 * preview): its footnotes' ids are made from it, so a footnote link finds its own note's footnote (audit L3). */
export function renderNote(
  text: string,
  path: string,
  resolved: Readonly<Record<string, string | null>>,
  place = "",
): string {
  const { body, offset } = splitFrontmatter(text);
  const env: RenderEnv = { path, resolved, lineOffset: offset, docId: docIdOf(place === "" ? path : `${path}\n${place}`) };
  return md.render(body, env);
}

/** A property's value as Obsidian's properties show it (audit L4): the text as written, with only its links made
 * live: wikilinks, markdown links and bare URLs, resolved as the note's. No emphasis, code, tags or footnotes. */
export function renderProperty(text: string, path: string, resolved: Readonly<Record<string, string | null>>): string {
  const env: RenderEnv = { path, resolved, lineOffset: 0, docId: docIdOf(path) };
  return links.renderInline(text, env);
}

// --- links -----------------------------------------------------------------------------------------------------
export interface LinkTarget {
  target: string; // the path part as written
  heading: string | null;
  block: string | null;
}

/** `Note#Heading` -> the note and the heading; `Note#^id` -> the note and the block (the engine's split_subpath). */
export function splitTarget(target: string): LinkTarget {
  const cut = target.indexOf("#");
  if (cut === -1) return { target: target.trim(), heading: null, block: null };
  const sub = target.slice(cut + 1).trim();
  const path = target.slice(0, cut).trim();
  if (sub.startsWith("^")) return { target: path, heading: null, block: sub.slice(1) || null };
  return { target: path, heading: sub || null, block: null };
}

/** Where a target leads: the vault path, or null when no note has it (yet). An empty target is the note itself. */
function destination(target: string, env: RenderEnv): string | null {
  const dest = env.resolved[target];
  if (dest !== undefined) return dest;
  return target === "" ? env.path : null;
}

/** The anchor a link names inside its note: a heading's text, or `^id` for a block. */
export function anchorOf(link: LinkTarget): string | null {
  if (link.block !== null) return `^${link.block}`;
  return link.heading;
}

function hrefFor(dest: string, anchor: string | null): string {
  return pathForNote(dest) + (anchor === null ? "" : `#${encodeURIComponent(anchor)}`);
}

// what the engine's /files serves (files.py): images by extension
const IMAGE = /\.(?:png|jpe?g|gif|webp|avif|svg)$/i;
const NOTE = /\.md$/i;

/** The engine's URL for a vault file: each segment encoded. */
export function filesUrl(dest: string): string {
  return `/files/${dest.split("/").map(encodeURIComponent).join("/")}`;
}

const fileName = (dest: string): string => dest.slice(dest.lastIndexOf("/") + 1);

/** `alt|200`, `200` or `200x100` after an image: the text and the size Obsidian takes from it. */
export function imageSize(written: string | null): { alt: string | null; width: number | null; height: number | null } {
  if (written === null) return { alt: null, width: null, height: null };
  const found = /^(?:(.*)\|)?\s*(\d+)(?:\s*x\s*(\d+))?\s*$/.exec(written);
  if (found === null) return { alt: written, width: null, height: null };
  return {
    alt: found[1]?.trim() || null,
    width: Number(found[2]),
    height: found[3] === undefined ? null : Number(found[3]),
  };
}

function imageTag(dest: string, written: string | null): string {
  const { alt, width, height } = imageSize(written);
  return (
    `<img class="embed-image" src="${esc(filesUrl(dest))}" alt="${esc(alt ?? fileName(dest))}" loading="lazy"` +
    (width === null ? "" : ` width="${String(width)}"`) +
    (height === null ? "" : ` height="${String(height)}"`) +
    ">"
  );
}

const NOT_SHOWN = "Praetorium shows notes and images; open this file in Obsidian";

const esc = md.utils.escapeHtml;

/** A token's `meta`, as the rule that made it set it. */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller names the shape it set
function metaOf<T>(token: Token | undefined): T {
  return (token?.meta ?? null) as unknown as T;
}
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

type WikiMeta = {
  embed: boolean;
  link: LinkTarget;
  alias: string | null;
  raw: string; // the target as written, for a link no note has
};

/** `[[target#heading|alias]]` and `![[embed]]`, as the engine finds them: no brackets or line break inside. */
function wikilink(state: StateInline, silent: boolean): boolean {
  const { src, pos } = state;
  const embed = src.charCodeAt(pos) === 0x21; /* ! */
  const open = embed ? pos + 1 : pos;
  if (src.charCodeAt(open) !== 0x5b || src.charCodeAt(open + 1) !== 0x5b) return false;
  const close = src.indexOf("]]", open + 2);
  if (close === -1 || close + 2 > state.posMax) return false;
  const inner = src.slice(open + 2, close);
  if (/[[\]\n]/.test(inner)) return false;
  if (!silent) {
    const written = inner.replace(/\\\|/g, "|"); // an escaped pipe, as written inside tables
    const bar = written.indexOf("|");
    const target = bar === -1 ? written : written.slice(0, bar);
    const alias = bar === -1 ? null : written.slice(bar + 1).trim() || null;
    const token = state.push(embed ? "wiki_embed" : "wikilink", "", 0);
    token.meta = { embed, link: splitTarget(target), alias, raw: target.trim() } satisfies WikiMeta;
  }
  state.pos = close + 2;
  return true;
}

/** What a wikilink shows without an alias: `Note > Heading`, or just the heading for one in the same note. */
function linkText(link: LinkTarget): string {
  const sub = link.block === null ? link.heading : `^${link.block}`;
  if (sub === null) return link.target;
  const parts = sub.split("#").filter(Boolean);
  return [link.target, ...parts].filter(Boolean).join(" > ");
}

function renderWikilink(tokens: Token[], idx: number, _options: unknown, rawEnv: unknown): string {
  const env = envOf(rawEnv);
  const { link, alias } = metaOf<WikiMeta>(tokens[idx]);
  const text = esc(alias ?? linkText(link));
  const dest = destination(link.target, env);
  if (dest === null) {
    return `<span class="internal-link is-unresolved" data-target="${esc(link.target)}" title="Not written yet">${text}</span>`;
  }
  if (IMAGE.test(dest)) {
    return `<a class="internal-link is-file" href="${esc(filesUrl(dest))}" target="_blank" rel="noopener noreferrer">${text}</a>`;
  }
  if (!NOTE.test(dest)) return `<span class="internal-link is-file" title="${NOT_SHOWN}">${text}</span>`;
  const anchor = anchorOf(link);
  return (
    `<a class="internal-link" href="${esc(hrefFor(dest, anchor))}" data-note="${esc(dest)}"` +
    `${anchor === null ? "" : ` data-anchor="${esc(anchor)}"`}>${text}</a>`
  );
}

/** An embed: an image, or a placeholder the reader fills in with the note, section or block it names. The link inside
 * stays when it can't be filled (too deep, or the note embeds itself). */
function renderEmbed(tokens: Token[], idx: number, _options: unknown, rawEnv: unknown): string {
  const env = envOf(rawEnv);
  const { link, alias, raw } = metaOf<WikiMeta>(tokens[idx]);
  const dest = destination(link.target, env);
  const text = esc(alias ?? linkText(link));
  if (dest === null) {
    return `<span class="embed is-unresolved" data-target="${esc(raw)}" title="Not written yet">${text}</span>`;
  }
  if (IMAGE.test(dest)) return imageTag(dest, alias);
  if (!NOTE.test(dest)) {
    return `<span class="embed embed-file" data-target="${esc(raw)}" title="${NOT_SHOWN}">${esc(alias ?? fileName(dest))}</span>`;
  }
  const anchor = anchorOf(link);
  const anchorAttr = anchor === null ? "" : ` data-anchor="${esc(anchor)}"`;
  return (
    `<span class="embed embed-note" data-target="${esc(raw)}" data-note="${esc(dest)}"${anchorAttr}>` +
    `<a class="internal-link embed-fallback" href="${esc(hrefFor(dest, anchor))}" data-note="${esc(dest)}"${anchorAttr}>${text}</a></span>`
  );
}

function externalLink(token: Token): void {
  token.attrSet("class", "external-link");
  token.attrSet("target", "_blank");
  token.attrSet("rel", "noopener noreferrer");
}

/** An image on the web, as a link to it: `Image: alt ↗` (the file's name when there's no alt text). */
function webImage(state: StateCore, image: Token, href: string): Token[] {
  const open = new state.Token("link_open", "a", 1);
  open.attrSet("href", href);
  externalLink(open);
  open.attrSet("class", "external-link is-web-image");
  open.attrSet("title", "An image on the web: Praetorium doesn't load those");
  const { alt } = imageSize(image.content);
  let name = alt ?? "";
  if (name === "") {
    try {
      name = decodeURIComponent(new URL(href).pathname.replace(/^.*\//, "")) || href;
    } catch {
      name = href;
    }
  }
  const text = new state.Token("text", "", 0);
  text.content = `Image: ${name}`; // the stylesheet adds ↗ after every link to the web
  return [open, text, new state.Token("link_close", "a", -1)];
}

/** The link opening at `children[at]` drawn as its text alone: a span, no address. */
function unlink(children: Token[], at: number): void {
  const open = children[at];
  if (open === undefined) return;
  let depth = 0;
  for (let i = at + 1; i < children.length; i += 1) {
    const token = children[i];
    if (token?.type === "link_open") depth += 1;
    if (token?.type !== "link_close") continue;
    if (depth > 0) {
      depth -= 1;
      continue;
    }
    token.tag = "span";
    break;
  }
  open.tag = "span";
  open.attrs = [["class", "link-unindexed"]];
}

/** Markdown links and images: to the web, a new tab; to a vault file, resolved as the engine resolved it. */
function markdownLinks(state: StateCore): void {
  const env = envOf(state.env);
  for (const block of state.tokens) {
    const children = block.children ?? [];
    for (let i = 0; i < children.length; i += 1) {
      const token = children[i];
      if (token === undefined || (token.type !== "link_open" && token.type !== "image")) continue;
      const name = token.type === "image" ? "src" : "href";
      const attr = token.attrGet(name);
      if (attr === null) continue;
      const href = String(attr);
      if (URL_SCHEME.test(href)) {
        if (token.type === "image" && !/^data:/i.test(href)) {
          // the CSP refuses images from elsewhere: a link to it instead of a broken image (audit L1)
          children.splice(i, 1, ...webImage(state, token, href));
          i += 2;
          continue;
        }
        if (token.type === "link_open") externalLink(token);
        continue;
      }
      let written = href;
      try {
        written = decodeURIComponent(href); // markdown-it encoded it; the engine keys the target as written, decoded
      } catch {
        // a lone % stays as it is
      }
      const link = splitTarget(written);
      const dest = destination(link.target, env);
      if (token.type === "image") {
        // a vault image comes through the engine's file route; one that isn't in the vault isn't fetched at all
        if (dest === null || !IMAGE.test(dest)) token.attrs = (token.attrs ?? []).filter(([key]) => key !== "src");
        else token.attrSet("src", filesUrl(dest));
        token.attrSet("loading", "lazy");
        const { alt, width, height } = imageSize(token.content);
        if (width !== null) {
          // `![alt|200](image.png)`: the size isn't part of the text
          const text = new state.Token("text", "", 0);
          text.content = alt ?? "";
          token.children = [text];
          token.content = text.content;
          token.attrSet("width", String(width));
          if (height !== null) token.attrSet("height", String(height));
        }
        continue;
      }
      if (dest === null && env.resolved[link.target] === undefined && link.target !== "") {
        // a link the engine didn't index (a reference-style link: the engine reads inline links only), so it can't say
        // where it leads: its text, not a link to nowhere (audit L7)
        unlink(children, i);
        continue;
      }
      if (dest === null) {
        token.attrs = (token.attrs ?? []).filter(([key]) => key !== "href");
        token.attrSet("class", "internal-link is-unresolved");
        token.attrSet("title", "Not written yet");
        continue;
      }
      if (!NOTE.test(dest)) {
        if (IMAGE.test(dest)) {
          token.attrSet("href", filesUrl(dest));
          token.attrSet("target", "_blank");
          token.attrSet("rel", "noopener noreferrer");
        } else {
          token.attrs = (token.attrs ?? []).filter(([key]) => key !== "href");
          token.attrSet("title", NOT_SHOWN);
        }
        token.attrSet("class", "internal-link is-file");
        continue;
      }
      const anchor = anchorOf(link);
      token.attrSet("href", hrefFor(dest, anchor));
      token.attrSet("class", "internal-link");
      token.attrSet("data-note", dest);
      if (anchor !== null) token.attrSet("data-anchor", anchor);
    }
  }
}

// --- tags ------------------------------------------------------------------------------------------------------
const TAG = /^#([\p{L}\p{N}\p{M}_/-]+)/u;
const TAG_NEEDS = /[\p{L}\p{M}_]/u; // a tag isn't all digits (`#123` isn't one), as the engine's [^\W\d]
const BEFORE_TAG = /[\p{L}\p{N}\p{M}_/#&]/u;

function tag(state: StateInline, silent: boolean): boolean {
  const { src, pos } = state;
  if (src.charCodeAt(pos) !== 0x23 /* # */) return false;
  const prev = /.$/u.exec(src.slice(Math.max(0, pos - 2), pos))?.[0] ?? ""; // the character before, surrogates too
  if (BEFORE_TAG.test(prev)) return false;
  const match = TAG.exec(src.slice(pos, state.posMax));
  const name = match?.[1];
  if (name === undefined || !TAG_NEEDS.test(name)) return false;
  if (!silent) state.push("tag", "", 0).meta = { name };
  state.pos += name.length + 1;
  return true;
}

function renderTag(tokens: Token[], idx: number): string {
  const { name } = metaOf<{ name: string }>(tokens[idx]);
  return `<span class="tag" data-tag="${esc(name)}">#${esc(name)}</span>`;
}

// --- comments --------------------------------------------------------------------------------------------------
// Obsidian hides two kinds: its own `%%…%%`, and HTML comments `<!--…-->` (raw HTML is otherwise shown as text, but
// a comment is hidden there as Obsidian hides it: live check, a vault's generated-section markers).
const COMMENTS = [
  ["%%", "%%"],
  ["<!--", "-->"],
] as const;

/** A comment inside a paragraph. */
function inlineComment(state: StateInline, silent: boolean): boolean {
  const { src, pos } = state;
  for (const [open, close] of COMMENTS) {
    if (!src.startsWith(open, pos)) continue;
    const at = src.indexOf(close, pos + open.length);
    if (at === -1 || at + close.length > state.posMax) return false;
    if (!silent) state.push("comment", "", 0);
    state.pos = at + close.length;
    return true;
  }
  return false;
}

/** A comment that starts a line: hidden through the line that closes it, blank lines included. One with text after
 * its close is a paragraph's (the inline rule hides it); one never closed is shown as written. */
function blockComment(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const start = (state.bMarks[startLine] ?? 0) + (state.tShift[startLine] ?? 0);
  if ((state.sCount[startLine] ?? 0) - state.blkIndent >= 4) return false; // indented code
  const kind = COMMENTS.find(([open]) => state.src.startsWith(open, start));
  if (kind === undefined) return false;
  const [open, close] = kind;
  // asked whether it ends the paragraph above (silent): an HTML comment does, as an HTML block does in CommonMark;
  // `%%` doesn't
  if (silent && open === "%%") return false;
  const closeAt = state.src.indexOf(close, start + open.length);
  if (closeAt === -1) return false;
  let line = startLine;
  while (line < endLine && closeAt >= (state.eMarks[line] ?? 0)) line += 1;
  if (line >= endLine) return false;
  if (state.src.slice(closeAt + close.length, state.eMarks[line]).trim() !== "") return false;
  if (silent) return true;
  state.line = line + 1;
  state.push("comment", "", 0).map = [startLine, state.line];
  return true;
}

// --- block IDs, callouts and headings (before inline parsing, on each block's raw text) ------------------------
const BLOCK_ID = /\s\^([A-Za-z0-9-]+)\s*$/;
const OWN_LINE_ID = /^\^([A-Za-z0-9-]+)\s*$/;
const CALLOUT = /^\[!([^\]]+)\]([+-]?)[ \t]*(.*)$/;

/** The opening token of the block `tokens[close]` closes. */
function openerOf(tokens: Token[], close: number): number {
  const closing = tokens[close];
  if (closing === undefined) return -1;
  for (let i = close - 1; i >= 0; i -= 1) {
    const token = tokens[i];
    if (token?.nesting === 1 && token.level === closing.level) return i;
  }
  return -1;
}

/** The block a paragraph's block ID names: its list item when it is the item's own text, else itself. */
function blockOf(tokens: Token[], paragraph: number): Token | undefined {
  const open = tokens[paragraph];
  const parent = tokens[paragraph - 1];
  if (open !== undefined && parent?.type === "list_item_open" && parent.level === open.level - 1) return parent;
  return open;
}

function blocksBeforeInline(state: StateCore): void {
  const env = envOf(state.env);
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) continue;
    if (token.type === "heading_open") {
      const inline = tokens[i + 1];
      if (inline?.type === "inline") {
        // the engine names the heading with its block ID (`Foo ^bar`: parse.py's HEADING), so its outline entry and a
        // `[[Note#Foo ^bar]]` link find it by that name; the ID is hidden, and kept as the heading's block (audit L6)
        const named = inline.content.replace(/\s+#+\s*$/, "").trim();
        const own = BLOCK_ID.exec(inline.content);
        if (own?.[1] !== undefined) {
          inline.content = inline.content.replace(BLOCK_ID, "");
          token.attrSet("data-block", own[1]);
        }
        token.attrSet("data-heading", named);
      }
      if (token.map) token.attrSet("data-line", String(token.map[0] + 1 + env.lineOffset));
      continue;
    }
    if (token.type === "blockquote_open") {
      callout(tokens, i);
      continue;
    }
    if (token.type !== "paragraph_open") continue;
    const inline = tokens[i + 1];
    if (inline?.type !== "inline") continue;
    const own = OWN_LINE_ID.exec(inline.content.trim());
    if (own?.[1] !== undefined && tokens[i - 1]?.nesting === -1) {
      // `^id` on a line of its own names the block before it (a list, a table, a quote): the paragraph goes
      const opener = tokens[openerOf(tokens, i - 1)];
      if (opener !== undefined) {
        opener.attrSet("data-block", own[1]);
        tokens.splice(i, 3);
        i -= 1;
        continue;
      }
    }
    const id = BLOCK_ID.exec(inline.content);
    if (id?.[1] !== undefined) {
      inline.content = inline.content.replace(BLOCK_ID, "");
      blockOf(tokens, i)?.attrSet("data-block", id[1]);
    }
  }
}

/** Obsidian's callout types and their aliases: each type's look (data-callout-kind) is its family's. */
const CALLOUT_KINDS: Record<string, string> = {
  note: "note",
  abstract: "abstract",
  summary: "abstract",
  tldr: "abstract",
  info: "info",
  todo: "todo",
  tip: "tip",
  hint: "tip",
  important: "tip",
  success: "success",
  check: "success",
  done: "success",
  question: "question",
  help: "question",
  faq: "question",
  warning: "warning",
  caution: "warning",
  attention: "warning",
  failure: "failure",
  fail: "failure",
  missing: "failure",
  danger: "danger",
  error: "danger",
  bug: "bug",
  example: "example",
  quote: "quote",
  cite: "quote",
};

type CalloutMeta = {
  type: string;
  kind: string;
  fold: "" | "+" | "-";
  title: string;
};

/** A blockquote whose first line is `[!type]` becomes a callout: the line is its title, and the rest its body. */
function callout(tokens: Token[], open: number): void {
  const opener = tokens[open];
  const paragraph = tokens[open + 1];
  const inline = tokens[open + 2];
  if (opener === undefined || paragraph?.type !== "paragraph_open" || inline?.type !== "inline") return;
  const [first = "", ...rest] = inline.content.split("\n");
  const found = CALLOUT.exec(first);
  if (found === null) return;
  const type = (found[1] ?? "").trim().toLowerCase();
  const meta: CalloutMeta = {
    type,
    kind: Object.hasOwn(CALLOUT_KINDS, type) ? (CALLOUT_KINDS[type] ?? "note") : "note", // not `constructor` (audit L5)
    fold: (found[2] ?? "") as CalloutMeta["fold"],
    title: (found[3] ?? "").trim(),
  };
  opener.meta = meta;
  let close = -1;
  for (let i = open + 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token?.type === "blockquote_close" && token.level === opener.level) {
      close = i;
      break;
    }
  }
  const closer = tokens[close];
  if (closer !== undefined) closer.meta = meta;
  inline.content = rest.join("\n");
  if (inline.content.trim() === "") tokens.splice(open + 1, 3); // the title was all of the first paragraph
}

function titleCase(type: string): string {
  return type.charAt(0).toUpperCase() + type.slice(1);
}

const defaultQuoteOpen = md.renderer.rules.blockquote_open;
const defaultQuoteClose = md.renderer.rules.blockquote_close;

md.renderer.rules.blockquote_open = (tokens, idx, options, env, self) => {
  const meta = metaOf<CalloutMeta | null>(tokens[idx]);
  if (!meta) return defaultQuoteOpen ? defaultQuoteOpen(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options);
  const title = meta.title === "" ? esc(titleCase(meta.type)) : md.renderInline(meta.title, env);
  const block = tokens[idx]?.attrGet("data-block");
  const blockAttr = block === null || block === undefined ? "" : ` data-block="${esc(String(block))}"`;
  const attrs =
    `class="callout" data-callout="${esc(meta.type)}" data-callout-kind="${esc(meta.kind)}"` +
    (meta.fold === "" ? "" : ` data-fold="${meta.fold}"`) +
    blockAttr;
  const heading = `<span class="callout-icon" aria-hidden="true"></span><span class="callout-title-inner">${title}</span>`;
  if (meta.fold === "") return `<div ${attrs}><div class="callout-title">${heading}</div><div class="callout-content">\n`;
  return `<details ${attrs}${meta.fold === "+" ? " open" : ""}><summary class="callout-title">${heading}</summary><div class="callout-content">\n`;
};

md.renderer.rules.blockquote_close = (tokens, idx, options, env, self) => {
  const meta = metaOf<CalloutMeta | null>(tokens[idx]);
  if (!meta) return defaultQuoteClose ? defaultQuoteClose(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options);
  return meta.fold === "" ? "</div></div>\n" : "</div></details>\n";
};

// --- task lists (after inline parsing) -------------------------------------------------------------------------
const TASK = /^\[(.)\][ \t]/u;

function taskLists(state: StateCore): void {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i += 1) {
    const item = tokens[i];
    if (item?.type !== "list_item_open") continue;
    const inline = tokens[i + 2];
    const first = inline?.type === "inline" ? inline.children?.[0] : undefined;
    if (first?.type !== "text") continue;
    const found = TASK.exec(first.content);
    const mark = found?.[1];
    if (mark === undefined) continue;
    first.content = first.content.slice(found?.[0].length ?? 0);
    const done = mark !== " ";
    const box = new state.Token("html_inline", "", 0);
    box.content = `<input type="checkbox" class="task-checkbox" disabled${done ? " checked" : ""} data-task="${esc(mark)}" aria-label="${done ? "Done" : "To do"}"> `;
    inline?.children?.unshift(box);
    item.attrJoin("class", "task-list-item");
    item.attrSet("data-task", mark);
  }
}

md.block.ruler.before("paragraph", "comment", blockComment, { alt: ["paragraph", "reference", "blockquote"] });
md.inline.ruler.before("link", "wikilink", wikilink);
md.inline.ruler.before("link", "tag", tag);
md.inline.ruler.before("link", "comment", inlineComment);
md.core.ruler.after("block", "obsidian_blocks", blocksBeforeInline);
md.core.ruler.push("markdown_links", markdownLinks);
md.core.ruler.push("task_lists", taskLists);
md.renderer.rules.wikilink = renderWikilink;
md.renderer.rules.wiki_embed = renderEmbed;
md.renderer.rules.tag = renderTag;
md.renderer.rules.comment = () => "";

// --- code blocks -----------------------------------------------------------------------------------------------
/** The language a fence names: its first word (`python {title="x"}` is python), lowercased. */
export function fenceLanguage(info: string): string {
  return info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
}

/** Each line in a span of its own (CSS numbers them; Shiki keeps the shape). */
export function codeLines(html: string): string {
  const lines = html.replace(/\n$/, "").split("\n");
  return lines.map((line) => `<span class="line">${line}</span>`).join("\n");
}

md.renderer.rules.fence = (tokens, idx) => {
  const token = tokens[idx];
  const code = token?.content ?? "";
  const lang = fenceLanguage(token?.info ?? "");
  const langAttr = lang === "" ? "" : ` class="language-${esc(lang)}"`;
  return (
    `<div class="code-block" data-lang="${esc(lang)}">` +
    `<div class="code-toolbar"><span class="code-lang">${esc(lang || "text")}</span>` +
    `<button type="button" class="code-action" data-action="wrap" aria-pressed="false">Wrap</button>` +
    `<button type="button" class="code-action" data-action="copy">Copy</button></div>` +
    `<pre><code${langAttr}>${codeLines(esc(code))}</code></pre></div>\n`
  );
};
md.renderer.rules.code_block = (tokens, idx) =>
  `<div class="code-block" data-lang=""><pre><code>${codeLines(esc(tokens[idx]?.content ?? ""))}</code></pre></div>\n`;

// --- properties --------------------------------------------------------------------------------------------------
// A property's value (renderProperty): links only. markdown-it's "zero" preset is plain text; this turns on inline
// links and bare URLs, and adds our wikilinks and our resolution of markdown links. Nothing else is read, so `2*3*4`
// stays as typed (audit L4) and a value has no footnotes to clash with the body's (audit L3).
const links = new MarkdownIt("zero", { linkify: true });
links.enable(["link", "linkify"]);
links.inline.ruler.before("link", "wikilink", wikilink);
links.core.ruler.push("markdown_links", markdownLinks);
links.renderer.rules.wikilink = renderWikilink;
links.renderer.rules.wiki_embed = renderEmbed;

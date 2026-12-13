// Mermaid diagrams (Task 3e; owner decision 2026-12-13): a ```mermaid block is drawn as an SVG above its code, which
// is hidden and kept for Copy; when a diagram can't be drawn, the code shows with a line saying why.
// - Mermaid is large, so it is loaded the first time a note on screen has a diagram, never with the page
//   (scripts/check-size.ts fails if it reaches the chunks every page loads), and each kind of diagram is a chunk of
//   its own.
// - It runs in its strict mode: what it draws is sanitized, and a diagram can't run scripts or bind clicks. Agents
//   write these notes, so more is shut than strict mode shuts (live check and audit, 2026-12-13):
//   - labels are SVG text, not HTML, so a note can't draw a form, a button or the hub's own controls (raw HTML is
//     shown as text in the reading view, owner decision 2026-12-10), and may hold no image;
//   - a diagram's own settings (front matter, `%%{init}%%`) can't change these, or the theme, its CSS or fonts: so it
//     draws in the hub's colours, and can't name a file elsewhere to load;
//   - what Mermaid drew is tidied (tidyDiagram): no image, form control or reference to anything outside the diagram,
//     no attribute the hub's own clicks read, no id that isn't the diagram's, and links made like the reading view's.
//   So nothing in a diagram makes a request, whether or not the engine's CSP is there to refuse it.
// - Its colours are the theme's tokens, in pairs the readability checks cover (theme/readability.ts): text on a raised
//   surface for the boxes, secondary text on the ground for lines and labels, and DIAGRAM_COLOURS for what needs
//   colours apart (a pie's slices, a mind map's branches), lettered in the ground or the text colour, whichever reads
//   better on all of them (diagramInk). The theme is set before the first render (theme/apply.ts), so a diagram takes
//   it when drawn.
import type { Mermaid, MermaidConfig } from "mermaid";
import { contrast } from "../theme/color.ts";

// Mermaid's own list of settings a diagram can't change (its defaults, 12.4), and ours (audit 2026-12-13 M1, M2):
// Mermaid drops these from a diagram's own settings at any depth
const SECURE = ["securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges"];
const OURS = [
  "dompurifyConfig",
  "htmlLabels",
  "theme",
  "themeVariables",
  "themeCSS",
  "darkMode",
  "fontFamily",
  "altFontFamily",
  "forceMenus",
];

let loading: Promise<Mermaid> | null = null;
let queue: Promise<unknown> = Promise.resolve(); // Mermaid draws one diagram at a time
let drawn = 0; // each drawing's own element id

function loadMermaid(): Promise<Mermaid> {
  loading ??= import("mermaid").then(
    ({ default: mermaid }) => mermaid,
    (error: unknown) => {
      loading = null; // a failed load is tried again by the next diagram, not kept for the session
      throw error;
    },
  );
  return loading;
}

/** The tokens a diagram draws in where it needs colours apart from each other, in order. */
export const DIAGRAM_COLOURS = [
  "--color-accent",
  "--color-reading",
  "--color-waiting",
  "--color-editing",
  "--color-ok",
  "--color-link",
  "--color-warn",
  "--color-error",
] as const;

/** Which of the ground and the text colour letters the palette best: the one whose worst contrast over it is higher. */
export function diagramInk(token: (name: string) => string): "--color-bg" | "--color-text" {
  const hex = (name: string) => /^#[0-9a-f]{6}$/iu.test(token(name));
  if (![...DIAGRAM_COLOURS, "--color-bg", "--color-text"].every(hex)) return "--color-bg"; // not our tokens' form
  const worst = (ink: string) => Math.min(...DIAGRAM_COLOURS.map((name) => contrast(token(ink), token(name))));
  return worst("--color-bg") >= worst("--color-text") ? "--color-bg" : "--color-text";
}

/** Mermaid's settings: strict, no error drawing of its own, and the theme's colours. */
export function diagramConfig(root: Element = document.documentElement): MermaidConfig {
  const style = getComputedStyle(root);
  const token = (name: string): string => style.getPropertyValue(name).trim();
  const ground = token("--color-bg");
  const raised = token("--color-bg-raised");
  const text = token("--color-text");
  const muted = token("--color-text-muted");
  const border = token("--color-border-strong");
  const ink = token(diagramInk(token));
  const apart = DIAGRAM_COLOURS.map(token);
  const palette: Record<string, string> = {};
  apart.forEach((colour, i) => {
    for (const at of [i, i + apart.length]) {
      palette[`pie${String(at + 1)}`] = colour;
      palette[`cScale${String(at)}`] = colour;
      palette[`cScaleLabel${String(at)}`] = ink;
      palette[`git${String(at)}`] = colour;
      palette[`gitBranchLabel${String(at)}`] = ink;
    }
  });
  return {
    startOnLoad: false,
    securityLevel: "strict",
    dompurifyConfig: { FORBID_TAGS: ["style", "img", "image"] }, // Mermaid's own list is only style
    secure: [...SECURE, ...OURS], // what a diagram's own settings can't change
    htmlLabels: false, // labels as SVG text: no HTML from a note (audit M1)
    suppressErrorRendering: true, // a broken diagram is our notice under its code, not Mermaid's picture of a bomb
    // Mermaid 12 lays diagrams out with ELK by default, which the build leaves out (no-elk.ts): dagre, which ships
    // with Mermaid, draws them instead; a diagram that names ELK itself gets the notice
    layout: "dagre",
    state: { layout: "dagre" },
    // a sequence diagram's actor links in a menu that is always open: otherwise Mermaid toggles it with an inline
    // onclick of its own, which the CSP refuses and the tidying removes, leaving the links out of reach
    sequence: { forceMenus: true },
    theme: "base",
    fontFamily: token("--font-sans"),
    themeVariables: {
      // what Mermaid derives from the colours given (the base theme puts given ones back after deriving the rest)
      darkMode: contrast(ground || "#000000", "#000000") < contrast(ground || "#000000", "#ffffff"),
      background: ground,
      fontFamily: token("--font-sans"),
      fontSize: "14px",
      primaryColor: raised,
      primaryTextColor: text,
      primaryBorderColor: border,
      secondaryColor: raised,
      tertiaryColor: raised,
      mainBkg: raised,
      nodeBorder: border,
      textColor: muted,
      titleColor: text,
      lineColor: muted,
      clusterBkg: ground,
      clusterBorder: border,
      edgeLabelBackground: ground,
      noteBkgColor: raised,
      noteTextColor: text,
      noteBorderColor: border,
      actorBkg: raised,
      actorBorder: border,
      actorTextColor: text,
      actorLineColor: muted,
      signalColor: muted,
      signalTextColor: muted,
      labelTextColor: text,
      labelBoxBkgColor: raised,
      labelBoxBorderColor: border,
      pieSectionTextColor: ink,
      pieLegendTextColor: text,
      pieTitleTextColor: text,
      pieStrokeColor: ground,
      pieOuterStrokeColor: border,
      pieOpacity: "1", // Mermaid's 0.7 would show each slice paler than its swatch in the legend
      // a gantt: bars in the palette, lettered like the rest of it, on sections in the surfaces
      sectionBkgColor: raised,
      sectionBkgColor2: ground,
      altSectionBkgColor: ground,
      excludeBkgColor: raised,
      gridColor: border,
      taskBkgColor: apart[1],
      activeTaskBkgColor: apart[0],
      doneTaskBkgColor: apart[4],
      critBkgColor: apart[7],
      todayLineColor: apart[6],
      taskBorderColor: border,
      activeTaskBorderColor: border,
      doneTaskBorderColor: border,
      critBorderColor: border,
      taskTextColor: ink,
      taskTextLightColor: ink,
      taskTextDarkColor: ink,
      taskTextOutsideColor: text,
      taskTextClickableColor: token("--color-link"),
      ...palette,
    },
  };
}

// elements that load something, take input or run something: none belongs in a diagram (a <use> stays when it
// names one of the diagram's own parts: an href elsewhere is removed below)
const REMOVED = "img, image, feImage, iframe, object, embed, script, form, input, button, textarea, select, label";
const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK = "http://www.w3.org/1999/xlink";
const OUTSIDE_URL = /url\(\s*(?!['"]?#)[^)]*\)/giu; // url(…) naming anything but one of the diagram's own parts

/** What Mermaid drew (as diagram `id`), made safe to show: parsed where nothing loads (a template), then nothing that
 * loads or takes input, no `url()` or `href` outside the diagram, no `data-*` attribute on what a note can write (an
 * HTML element, a link) since the hub's clicks read those, no id that isn't the diagram's own, and links as the
 * reading view makes them. */
export function tidyDiagram(svg: string, id: string): DocumentFragment {
  const template = document.createElement("template");
  template.innerHTML = svg;
  const drawn = template.content;
  // the diagram's own ids: its id, ids made from it (`diagram-7-flowchart-A-0`, `diagram-7_flowchart-v2-pointEnd`),
  // and the title and description Mermaid writes for `accTitle:` and `accDescr:`
  const own = (value: string) =>
    value === id ||
    (value.startsWith(id) && /^\D/u.test(value.slice(id.length))) ||
    value === `chart-title-${id}` ||
    value === `chart-desc-${id}`;
  for (const element of drawn.querySelectorAll(REMOVED)) element.remove();
  for (const style of drawn.querySelectorAll("style")) {
    style.textContent = style.textContent.replace(OUTSIDE_URL, "none");
  }
  for (const element of drawn.querySelectorAll("*")) {
    for (const attr of [...element.attributes]) {
      const local = attr.localName;
      if (/url\(/iu.test(attr.value)) element.setAttribute(attr.name, attr.value.replace(OUTSIDE_URL, "none"));
      if (local === "href" && element.localName !== "a" && !attr.value.startsWith("#"))
        element.removeAttributeNode(attr);
      else if (local === "id" && !own(attr.value)) element.removeAttributeNode(attr);
      else if (local.startsWith("data-") && (element.namespaceURI !== SVG_NS || element.closest("a") !== null)) {
        element.removeAttributeNode(attr);
      } else if (/^on/iu.test(local)) element.removeAttributeNode(attr);
    }
  }
  for (const link of drawn.querySelectorAll("a")) {
    const href = link.getAttribute("href") ?? link.getAttributeNS(XLINK, "href") ?? "";
    if (/^https?:\/\//iu.test(href)) {
      link.setAttribute("href", href);
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener noreferrer");
      link.classList.add("external-link");
    } else {
      link.replaceWith(...link.childNodes); // its text, not a link
    }
  }
  return drawn;
}

async function draw(text: string, width: number): Promise<{ svg: string; id: string }> {
  const mermaid = await loadMermaid();
  const config = diagramConfig();
  // a gantt is as wide as the page it is drawn on (off screen, so the window's) unless told: then scaled down to the
  // block, its letters too small to read
  if (width > 0)
    config.gantt = { useWidth: width, fontSize: 14, sectionFontSize: 14, barHeight: 24, axisFormat: "%d %b" };
  mermaid.initialize(config);
  drawn += 1;
  const id = `diagram-${String(drawn)}`;
  const { svg } = await mermaid.render(id, text);
  return { svg, id };
}

/** A one-line reason from Mermaid's error: its first line, and when that only leads in to more ("Parse error on line
 * 3:"), its last line too ("Expecting 'SEMI', 'NEWLINE', got 'PS'"), cut short when long (audit L5). */
export function whyNotDrawn(message: string): string {
  const lines = message
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const first = lines[0] ?? "";
  const last = lines.at(-1) ?? "";
  const why = first.endsWith(":") && lines.length > 1 ? `${first} ${last}` : first;
  return why.length > 200 ? `${why.slice(0, 199)}…` : why;
}

/** Draw each Mermaid block under `root` not drawn yet. `isLive` says whether its rendering is still on screen. */
export function drawDiagrams(root: ParentNode, isLive: () => boolean = () => true): void {
  for (const block of root.querySelectorAll<HTMLElement>('.code-block[data-lang="mermaid"]:not([data-diagram])')) {
    const code = block.querySelector("code");
    const pre = block.querySelector("pre");
    if (code === null || pre === null) continue;
    block.dataset.diagram = "pending";
    const text = code.textContent;
    const width = Math.max(0, block.clientWidth - 32); // the figure's padding, var(--space-4) a side
    const next = queue.then(() => draw(text, width));
    queue = next.catch(() => undefined);
    next.then(
      ({ svg, id }) => {
        if (!isLive() || !block.isConnected) return;
        const figure = document.createElement("figure");
        figure.className = "diagram";
        figure.append(tidyDiagram(svg, id)); // sanitized by Mermaid in strict mode, then tidied
        // a figure, not an image, so a screen reader reaches its links; named by the title the note gave it
        // (`accTitle:`), which Mermaid writes as the svg's <title>, else "Diagram" (audit L3)
        const title = figure.querySelector(":scope > svg > title");
        if (title?.id) figure.setAttribute("aria-labelledby", title.id);
        else figure.setAttribute("aria-label", "Diagram");
        pre.before(figure);
        block.dataset.diagram = "yes";
      },
      (error: unknown) => {
        if (!isLive() || !block.isConnected) return;
        const notice = document.createElement("p");
        notice.className = "diagram-error";
        const why = error instanceof Error ? whyNotDrawn(error.message) : "";
        notice.textContent = `This diagram couldn't be drawn${why ? `: ${why}` : "."}`;
        pre.before(notice);
        block.dataset.diagram = "failed";
      },
    );
  }
}

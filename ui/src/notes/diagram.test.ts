// Mermaid diagrams (Task 3e, owner decision 2026-12-13). Mermaid itself needs a real browser to lay a diagram out, so
// here it is a stand-in that records what it was asked; e2e/smoke.spec.ts draws a real one under the engine's CSP.
import { afterEach, describe, expect, test, vi } from "vitest";
import { deriveTokens } from "../theme/derive.ts";
import { PRESETS } from "../theme/presets.ts";
import { carryOver } from "../components/NoteBody.tsx";
import { codeLines } from "./markdown.ts";

const mermaid = vi.hoisted(() => ({
  loaded: 0, // how many times the module was loaded
  settings: [] as unknown[],
  drawing: [] as string[],
}));

vi.mock("mermaid", () => {
  mermaid.loaded += 1;
  return {
    default: {
      initialize: (settings: unknown) => mermaid.settings.push(settings),
      render: (id: string, text: string) => {
        mermaid.drawing.push(text);
        if (text.startsWith("broken"))
          return Promise.reject(new Error(`Parse error on line 1:\n${text}\n^\nExpecting 'NEWLINE', got 'EOF'`));
        const title = text.includes("accTitle") ? `<title id="chart-title-${id}">Release flow</title>` : "";
        return Promise.resolve({ svg: `<svg id="${id}">${title}<text>${text}</text></svg>` });
      },
    },
  };
});

const { diagramConfig, drawDiagrams, tidyDiagram, whyNotDrawn } = await import("./diagram.ts");
const { default: Elk, NO_ELK } = await import("./no-elk.ts");

function block(lang: string, code: string): string {
  return (
    `<div class="code-block" data-lang="${lang}"><div class="code-toolbar"></div>` +
    `<pre><code>${codeLines(code)}</code></pre></div>`
  );
}

function rendering(html: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  return root;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("Mermaid diagrams", () => {
  // first in the file: the module is loaded once for all of it
  test("a note without a diagram doesn't load Mermaid", async () => {
    const root = rendering(block("python", "x = 1") + block("", "graph LR; A --> B"));
    drawDiagrams(root);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mermaid.loaded).toBe(0);
    expect(root.querySelector(".diagram, .diagram-error")).toBeNull();
  });

  test("a mermaid block is drawn above its code, which is kept for Copy; Mermaid runs strict", async () => {
    const root = rendering(block("mermaid", "graph LR; A --> B"));
    drawDiagrams(root);
    const code = root.querySelector<HTMLElement>(".code-block");
    await expect.poll(() => code?.dataset.diagram).toBe("yes");
    expect(mermaid.loaded).toBe(1);
    expect(mermaid.drawing.at(-1)).toBe("graph LR; A --> B"); // its text, not the line spans' markup
    const figure = code?.querySelector(":scope > .diagram");
    expect(figure?.tagName).toBe("FIGURE"); // not role="img": a screen reader reaches its links (audit L3)
    expect(figure?.getAttribute("aria-label")).toBe("Diagram");
    expect(figure?.querySelector("svg text")?.textContent).toBe("graph LR; A --> B");
    expect(figure?.nextElementSibling?.tagName).toBe("PRE"); // the code is still there, under it
    expect(mermaid.settings.at(-1)).toMatchObject({
      securityLevel: "strict",
      startOnLoad: false,
      suppressErrorRendering: true,
    });

    drawDiagrams(root); // a second pass over the same rendering draws nothing again
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(code?.querySelectorAll(".diagram")).toHaveLength(1);
  });

  test("a diagram that can't be drawn keeps its code and says why, in one line", async () => {
    const root = rendering(block("mermaid", "broken diagram") + block("mermaid", "graph TD; C --> D"));
    drawDiagrams(root);
    const [broken, good] = [...root.querySelectorAll<HTMLElement>(".code-block")];
    await expect.poll(() => broken?.dataset.diagram).toBe("failed");
    expect(broken?.querySelector(".diagram")).toBeNull();
    expect(broken?.querySelector(".diagram-error")?.textContent).toBe(
      "This diagram couldn't be drawn: Parse error on line 1: Expecting 'NEWLINE', got 'EOF'", // what was wrong (L5)
    );
    expect(broken?.querySelector("pre")).not.toBeNull();
    await expect.poll(() => good?.dataset.diagram).toBe("yes"); // one broken diagram doesn't stop the next
  });

  test("live check: a gantt is drawn as wide as its block, not the window, so its letters stay readable", async () => {
    const root = rendering(block("mermaid", "gantt\n  Hub UI :a1, 2026-12-01, 14d"));
    const code = root.querySelector<HTMLElement>(".code-block");
    Object.defineProperty(code, "clientWidth", { value: 720 });
    drawDiagrams(root);
    await expect.poll(() => code?.dataset.diagram).toBe("yes");
    expect(mermaid.settings.at(-1)).toMatchObject({ gantt: { useWidth: 688, fontSize: 14 } }); // less the padding
    const vars = (mermaid.settings.at(-1) as { themeVariables: Record<string, unknown> }).themeVariables;
    expect(vars.taskTextColor).toBe(vars.cScaleLabel0); // the bars are lettered like the rest of the palette
  });

  test("a rendering no longer on screen gets nothing", async () => {
    const root = rendering(block("mermaid", "graph LR; E --> F"));
    let live = true;
    drawDiagrams(root, () => live);
    live = false;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(root.querySelector(".diagram")).toBeNull();
  });

  test("the same diagram in the next rendering of a note is carried over, not drawn again", async () => {
    const before = rendering(block("mermaid", "graph LR; G --> H"));
    drawDiagrams(before);
    await expect.poll(() => before.querySelector<HTMLElement>(".code-block")?.dataset.diagram).toBe("yes");
    const drawn = mermaid.drawing.length;
    const after = rendering(block("mermaid", "graph LR; G --> H") + block("mermaid", "graph LR; changed"));
    carryOver(before, after);
    const [same, changed] = [...after.querySelectorAll<HTMLElement>(".code-block")];
    expect(same?.dataset.diagram).toBe("yes");
    expect(same?.querySelector(".diagram svg")).not.toBeNull();
    expect(changed?.dataset.diagram).toBeUndefined();
    drawDiagrams(after);
    await expect.poll(() => changed?.dataset.diagram).toBe("yes");
    expect(mermaid.drawing.slice(drawn)).toEqual(["graph LR; changed"]);
  });

  test("live check: no image in a label, and a diagram's own settings can't allow one", () => {
    const config = diagramConfig();
    expect(config.dompurifyConfig?.FORBID_TAGS).toEqual(expect.arrayContaining(["img", "image", "style"]));
    expect(config.secure).toEqual(expect.arrayContaining(["dompurifyConfig", "securityLevel", "maxTextSize"]));
  });

  test("audit M1, M2, L1, L2: labels are SVG text, and a diagram can't change that, the theme, its CSS or fonts", () => {
    const config = diagramConfig();
    expect(config.htmlLabels).toBe(false);
    expect(config.secure).toEqual(
      expect.arrayContaining([
        "htmlLabels",
        "theme",
        "themeVariables",
        "themeCSS",
        "darkMode",
        "fontFamily",
        "altFontFamily",
        "forceMenus",
      ]),
    );
    expect(config.sequence?.forceMenus).toBe(true); // no inline onclick of Mermaid's own on an actor with links
  });

  test("audit M1: no form control, no data-* the hub's clicks read, no id but the diagram's own", () => {
    const holder = document.createElement("div");
    holder.append(
      tidyDiagram(
        '<svg xmlns="http://www.w3.org/2000/svg" id="diagram-7"><g id="diagram-7-flowchart-A-0">' +
          '<foreignObject><div data-note="Private/Plans.md" id="note-title"><form action="/app/notes/x">' +
          '<input placeholder="Paste your token"><button>Sign in</button><textarea></textarea><select></select>' +
          "<label>Token</label></form>Label</div></foreignObject>" +
          '<a href="https://example.org/docs" data-note="Private/Plans.md" data-anchor="Budget"><text data-x="1">Docs</text></a>' +
          '<rect data-look="classic" onclick="alert(1)"/></g><g id="diagram-70"/><title id="chart-title-diagram-7">T</title></svg>',
        "diagram-7",
      ),
    );
    expect(holder.querySelectorAll("form, input, button, textarea, select, label")).toHaveLength(0);
    expect(holder.textContent).toContain("Label");
    expect(holder.querySelector("[data-note], [data-anchor], [data-x]")).toBeNull();
    expect(holder.querySelector("rect")?.getAttribute("data-look")).toBe("classic"); // Mermaid's own, on its shapes
    expect(holder.querySelector("rect")?.hasAttribute("onclick")).toBe(false);
    expect([...holder.querySelectorAll("[id]")].map((el) => el.id)).toEqual([
      "diagram-7",
      "diagram-7-flowchart-A-0",
      "chart-title-diagram-7",
    ]); // not note-title, nor diagram-70, another diagram's
  });

  test("audit M2: nothing in what Mermaid drew can name a file outside the diagram", () => {
    const holder = document.createElement("div");
    holder.append(
      tidyDiagram(
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" id="diagram-8">' +
          "<style>#diagram-8 .node rect{fill:url(https://example.org/fill.svg#p)} #diagram-8 .edge{marker-end:url(#diagram-8_end)}</style>" +
          '<defs><marker id="diagram-8_end"/><filter id="diagram-8-f"><feImage href="https://example.org/i.png"/></filter></defs>' +
          '<rect style="background-image:url( \'https://example.org/bg.png\' )" fill="url(https://example.org/f.svg#a)"/>' +
          '<path marker-end="url(#diagram-8_end)"/>' +
          '<use href="https://example.org/sprite.svg#icon"/><use xlink:href="https://example.org/old.svg#icon"/>' +
          '<use href="#diagram-8_end"/></svg>',
        "diagram-8",
      ),
    );
    const html = holder.innerHTML;
    expect(html).not.toContain("example.org");
    expect(html).toContain("url(#diagram-8_end)"); // its own parts, as Mermaid's arrows name them
    expect(holder.querySelectorAll("feImage")).toHaveLength(0);
    expect([...holder.querySelectorAll("use")].map((u) => u.getAttribute("href"))).toEqual([
      null,
      null,
      "#diagram-8_end",
    ]);
  });

  test("audit L3: a diagram the note gave a title is named by it", async () => {
    const root = rendering(block("mermaid", "flowchart LR\n  accTitle: Release flow\n  A --> B"));
    drawDiagrams(root);
    const figure = await vi.waitFor(() => {
      const found = root.querySelector("figure.diagram");
      if (found === null) throw new Error("not drawn yet");
      return found;
    });
    const by = figure.getAttribute("aria-labelledby") ?? "";
    expect(by).toMatch(/^chart-title-diagram-\d+$/u);
    expect(figure.querySelector(`[id="${by}"]`)?.textContent).toBe("Release flow");
    expect(figure.hasAttribute("aria-label")).toBe(false);
  });

  test("audit L5: the reason is one line, with what was expected when Mermaid's first line only leads in", () => {
    expect(whyNotDrawn("No diagram type detected matching given configuration for text: x")).toBe(
      "No diagram type detected matching given configuration for text: x",
    );
    expect(whyNotDrawn("Parse error on line 3:\n...A --> \n-----^\nExpecting 'AMP', 'COLON', got 'NEWLINE'")).toBe(
      "Parse error on line 3: Expecting 'AMP', 'COLON', got 'NEWLINE'",
    );
    const long = whyNotDrawn(`Parse error on line 1:\nx\nExpecting ${"'TOKEN', ".repeat(40)}got 'EOF'`);
    expect(long).toHaveLength(200);
    expect(long.endsWith("…")).toBe(true);
  });

  test("live check: what Mermaid drew keeps no image, and its links are made as the reading view's", () => {
    const drawn = tidyDiagram(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">' +
        '<foreignObject><div><img src="https://example.org/x.png">Label</div></foreignObject>' +
        '<image href="https://example.org/y.png"/>' +
        '<foreignObject><div><a href="https://example.org/page">out</a><a href="/app/settings">in</a></div></foreignObject>' +
        '<a xlink:href="https://example.org/svg"><text>svg link</text></a>' +
        '<a href="data:text/html,hi"><text>data</text></a></svg>',
      "diagram-1",
    );
    const holder = document.createElement("div");
    holder.append(drawn);
    expect(holder.querySelectorAll("img, image")).toHaveLength(0);
    expect(holder.textContent).toContain("Label");
    const links = [...holder.querySelectorAll("a")];
    expect(links.map((a) => [a.getAttribute("href"), a.getAttribute("target"), a.getAttribute("rel")])).toEqual([
      ["https://example.org/page", "_blank", "noopener noreferrer"],
      ["https://example.org/svg", "_blank", "noopener noreferrer"],
    ]);
    expect(holder.textContent).toContain("in"); // a link elsewhere is its text
    expect(holder.textContent).toContain("data");
  });

  test("its colours are the theme's tokens", () => {
    const root = document.createElement("div");
    root.style.setProperty("--color-bg", "#080c13");
    root.style.setProperty("--color-bg-raised", "#0f131a");
    root.style.setProperty("--color-text", "#e6f1f5");
    root.style.setProperty("--color-text-muted", "#9ba4a9");
    document.body.append(root);
    const config = diagramConfig(root);
    expect(config.theme).toBe("base");
    expect([config.layout, config.state?.layout]).toEqual(["dagre", "dagre"]); // not Mermaid 12's ELK (no-elk.ts)
    expect(config.themeVariables).toMatchObject({ darkMode: true });
    root.style.setProperty("--color-bg", "#f8f8f8");
    expect(diagramConfig(root).themeVariables).toMatchObject({ darkMode: false }); // a light ground (issue #32's theme)
    expect(config.themeVariables).toMatchObject({
      background: "#080c13",
      primaryColor: "#0f131a",
      primaryTextColor: "#e6f1f5",
      lineColor: "#9ba4a9",
    });
  });

  test("a pie's slices and a mind map's branches take the palette, lettered in the ground or the text colour", () => {
    const root = document.createElement("div");
    const synapse = deriveTokens(PRESETS[0]?.seeds ?? ({} as never));
    for (const [name, value] of Object.entries(synapse)) root.style.setProperty(name, value);
    root.style.setProperty("--color-accent", "#3ee0c3");
    root.style.setProperty("--color-reading", "#5fb8ff");
    root.style.setProperty("--color-bg", "#0d1219");
    document.body.append(root);
    const vars = diagramConfig(root).themeVariables as Record<string, unknown>;
    expect([vars.pie1, vars.pie2, vars.pie9]).toEqual(["#3ee0c3", "#5fb8ff", "#3ee0c3"]);
    expect([vars.cScale0, vars.cScale1, vars.git0]).toEqual(["#3ee0c3", "#5fb8ff", "#3ee0c3"]); // as they are
    expect(vars.pieOpacity).toBe("1");
    expect([vars.cScaleLabel0, vars.pieSectionTextColor]).toEqual(["#0d1219", "#0d1219"]); // the ground reads better
    expect(vars.darkMode).toBe(true);
  });

  test("the ELK layout, left out for its licence, refuses with a reason rather than drawing nothing", async () => {
    await expect(new Elk().layout()).rejects.toThrow(NO_ELK);
  });
});

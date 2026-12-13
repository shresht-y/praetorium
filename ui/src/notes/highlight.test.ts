// Code in colour (Task 3e): Shiki with its JavaScript engine, roles kept as classes that markdown.css colours.
import { describe, expect, test } from "vitest";
import { grammarOf, highlight, highlightAll } from "./highlight.ts";

describe("highlighting", () => {
  test("languages by name and by the short names people write", () => {
    expect(grammarOf("python")).toBe("python");
    expect(grammarOf("py")).toBe("python");
    expect(grammarOf("sh")).toBe("shellscript");
    expect(grammarOf("jsx")).toBe("tsx");
    expect(grammarOf("mermaid")).toBeNull();
    expect(grammarOf("")).toBeNull();
    expect(grammarOf("constructor")).toBeNull(); // not a key every object has
  });

  test("tokens become spans named by their role, a line per line, the text unchanged", async () => {
    const code = 'def hello():\n    return "<b>"  # a comment\n';
    const html = await highlight(code, "py");
    expect(html).toContain('<span class="tok-keyword">def</span>');
    expect(html).toContain('<span class="tok-comment"># a comment</span>');
    expect(html).not.toContain("<b>");
    const box = document.createElement("code");
    box.innerHTML = html ?? "";
    expect(box.querySelectorAll(".line")).toHaveLength(2);
    expect(box.textContent).toBe(code.replace(/\n$/, ""));
    expect(await highlight("graph LR", "mermaid")).toBeNull();
  });

  test("every code block under a root with a grammar is coloured; the rest stay as they are", async () => {
    const root = document.createElement("div");
    root.innerHTML =
      '<div class="code-block" data-lang="ts"><pre><code><span class="line">const a = 1;</span></code></pre></div>' +
      '<div class="code-block" data-lang="mermaid"><pre><code><span class="line">graph</span></code></pre></div>';
    document.body.append(root);
    highlightAll(root);
    const [ts, mermaid] = [...root.querySelectorAll<HTMLElement>(".code-block")];
    await expect.poll(() => ts?.dataset.highlighted).toBe("yes");
    expect(ts?.querySelector(".tok-keyword")?.textContent).toBe("const");
    expect(mermaid?.dataset.highlighted).toBeUndefined();
    root.remove();
  });
});

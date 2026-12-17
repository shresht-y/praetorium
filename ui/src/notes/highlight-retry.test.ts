// A failed Shiki load isn't kept for the session (audit 3e L12): the next code block tries again. Its own file, since
// it replaces Shiki's regex engine for the whole module.
import { expect, test, vi } from "vitest";

const failures = vi.hoisted(() => ({ left: 1 }));

vi.mock("shiki/engine/javascript", async (load) => {
  const real = await load<typeof import("shiki/engine/javascript")>();
  return {
    ...real,
    createJavaScriptRegexEngine: (...args: Parameters<typeof real.createJavaScriptRegexEngine>) => {
      if (failures.left > 0) {
        failures.left -= 1;
        throw new Error("chunk failed to load");
      }
      return real.createJavaScriptRegexEngine(...args);
    },
  };
});

test("audit 3e L12: a failed load of Shiki is tried again, not kept for the session", async () => {
  const { highlight } = await import("./highlight.ts");
  await expect(highlight("x = 1", "python")).rejects.toThrow("chunk failed to load");
  expect(await highlight("x = 1", "python")).toContain('<span class="line">');
});

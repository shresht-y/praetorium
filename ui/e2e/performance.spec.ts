// The live graph at the size set at planning (Task 3c, acceptance 2): 5,000 notes and 20,000 links, generated
// (generated-vault.ts). The first draw must come under 3 s from the page starting to load, and while agents' events
// arrive at 50 a second the page must keep drawing: frames under 50 ms.
// Then the writes change the graph (audit M3): each changed answer's work on the main thread (building the new model,
// merging it in, copying the graph for the top-up) must stay under the same 50 ms. Frames aren't held to it there:
// headless Chromium draws WebGL in software, where one redraw of 20,000 links takes about 200 ms (ui/README.md).
import { expect, test } from "@playwright/test";
import { FAKE_TOKEN } from "./constants.ts";
import { generatedEvents, generatedVault } from "./generated-vault.ts";

export const NOTES = 5_000;
export const LINKS = 20_000;
export const FIRST_DRAW_MS = 3_000;
export const FRAME_MS = 50;
// per step of a changed answer: build, merge, the top-up's copy. 50 ms on a desktop; CI's shared runners do the same
// work 2-3 times slower (64-96 ms to build the model, 2026-12-10), so there it is 150 ms. That only catches a step
// gone badly wrong: src/graph/cost.test.ts holds each step to the same standard on any machine
export const MAIN_THREAD_MS = process.env.CI ? 150 : 50;
const RATE = 50; // events a second
const SECONDS = 6;

test("the live graph at 5,000 notes and 20,000 links: first draw under 3 s, frames under 50 ms at 50 events a second", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  const vault = generatedVault(NOTES, LINKS);
  expect(vault.edges).toHaveLength(LINKS);
  expect((await request.post("/__fake/graph", { data: vault })).ok()).toBe(true);
  await page.goto("/app/");
  await page.getByLabel("Token").fill(FAKE_TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  const graph = page.locator("section.graph");
  await expect(graph.locator(".graph-summary")).toContainText("5,000 notes", { timeout: 15_000 });

  // a fresh load, signed in and with nothing saved: the worst first draw (the layout starts from first guesses)
  await page.evaluate(() => {
    localStorage.clear();
  });
  await page.goto("/app/");
  const canvas = graph.locator(".graph-canvas");
  await expect(canvas).toHaveAttribute("data-first-draw", /^\d+$/u, { timeout: 15_000 });
  const firstDraw = Number(await canvas.getAttribute("data-first-draw"));
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 30_000 });
  await expect(page.getByText("Live", { exact: true })).toBeVisible();

  // agents at work: every frame's time while their events arrive
  await page.evaluate(() => {
    const w = window as unknown as { frames_: number[]; stopFrames: boolean };
    w.frames_ = [];
    w.stopFrames = false;
    const tick = (t: number) => {
      w.frames_.push(t);
      if (!w.stopFrames) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const events = generatedEvents(vault, RATE * SECONDS);
  expect((await request.post("/__fake/burst", { data: { rate: RATE, events } })).ok()).toBe(true);
  await page.waitForTimeout(SECONDS * 1_000 + 2_000); // and the last write's refetch
  const frames = await page.evaluate(() => {
    const w = window as unknown as { frames_: number[]; stopFrames: boolean };
    w.stopFrames = true;
    return w.frames_.slice(1).map((t, i) => t - (w.frames_[i] ?? t));
  });
  const sorted = [...frames].sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
  const worst = sorted.at(-1) ?? 0;
  await expect(graph.locator("canvas.graph-presence")).toHaveAttribute("data-rings", /:/u); // the events arrived
  const measured = `first draw ${String(firstDraw)} ms; ${String(frames.length)} frames, 95th percentile ${p95.toFixed(1)} ms, worst ${worst.toFixed(1)} ms`;
  test.info().annotations.push({ type: "performance", description: measured });
  console.log(measured);

  expect(firstDraw, measured).toBeLessThan(FIRST_DRAW_MS);
  expect(worst, measured).toBeLessThan(FRAME_MS);

  // the writes change the graph: a new note a second, each linked to a hub, while the agents keep at it
  await page.evaluate(() => {
    performance.clearMeasures();
  });
  let current = vault;
  const burst = generatedEvents(vault, RATE * SECONDS, 23);
  expect((await request.post("/__fake/burst", { data: { rate: RATE, events: burst } })).ok()).toBe(true);
  for (let i = 0; i < SECONDS; i += 1) {
    const path = `Inbox/New ${String(i)}.md`;
    const hub = vault.nodes[i]?.path ?? "";
    current = {
      nodes: [...current.nodes, { path, id: null, title: `New ${String(i)}`, type: null, status: null, tokens: 20, updated: null, tags: [], aliases: [] }],
      edges: [...current.edges, { src: path, dest: hub, target: hub, links: 1 }],
    };
    expect((await request.post("/__fake/graph", { data: current })).ok()).toBe(true);
    const created = { agent: "scribe", role: "vault", session: "scribe-1", kind: "create", note: path, detail: {} };
    expect((await request.post("/__fake/event", { data: created })).ok()).toBe(true);
    await page.waitForTimeout(1_000);
  }
  await expect(graph.locator(".graph-summary")).toContainText(`${(NOTES + SECONDS).toLocaleString("en-US")} notes`, {
    timeout: 15_000,
  });
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 15_000 });
  const steps = await page.evaluate(() =>
    ["praetorium:graph-build", "praetorium:graph-merge", "praetorium:layout-copy"].map((name) => ({
      name: name.slice("praetorium:".length),
      ms: performance.getEntriesByName(name, "measure").map((entry) => entry.duration),
    })),
  );
  const steady = `changed answers: ${steps.map(({ name, ms }) => `${name} ${ms.map((m) => m.toFixed(1)).join("/")} ms`).join("; ")}`;
  test.info().annotations.push({ type: "performance", description: steady });
  console.log(steady);
  for (const { name, ms } of steps) {
    expect(ms.length, `${name} ran: ${steady}`).toBeGreaterThan(0);
    expect(Math.max(...ms), `${name}: ${steady}`).toBeLessThan(MAIN_THREAD_MS);
  }
});

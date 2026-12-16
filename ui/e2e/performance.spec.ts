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
const ZOOM_STEPS_IN = 3; // wheel steps in, then out again: more would reach the camera's limit and not come back
const FLOAT_SAMPLE = 40; // the steps of a drag's float after its release that are timed (of SETTLE_TICKS)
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
      nodes: [...current.nodes, { path, id: null, title: `New ${String(i)}`, type: null, status: null, active: true, tokens: 20, updated: null, tags: [], aliases: [] }],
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

test("the living graph at 5,000 notes: hover focus, zoom, a drag's physics and the regions, each step's main-thread work within budget", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  const vault = generatedVault(NOTES, LINKS);
  expect((await request.post("/__fake/graph", { data: vault })).ok()).toBe(true);
  await page.goto("/app/");
  await page.getByLabel("Token").fill(FAKE_TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 30_000 });
  const canvas = graph.locator(".graph-canvas");

  // the first note is a hub (generated-vault.ts): the drag that moves most. An agent on it puts it on screen.
  const hub = vault.nodes[0]?.path ?? "";
  const read = { agent: "scout", role: "research", kind: "read", note: hub };
  expect((await request.post("/__fake/event", { data: read })).ok()).toBe(true);
  const overlay = graph.locator("canvas.graph-presence");
  await expect.poll(() => overlay.getAttribute("data-points"), { timeout: 5_000 }).toContain(`${hub}@`);
  const entry = ((await overlay.getAttribute("data-points")) ?? "").split("|").find((e) => e.startsWith(`${hub}@`));
  const [x = 0, y = 0] = (entry?.split("@")[1] ?? "").split(",").map(Number);
  const box = await canvas.boundingBox();
  if (box === null) throw new Error("no canvas");

  // hover focus first (Task 3h, focus.ts): each step of the fade restyles every note and link
  const restyles = () =>
    page.evaluate(() => performance.getEntriesByName("praetorium:restyle", "measure").map((entry) => entry.duration));
  await page.evaluate(() => {
    performance.clearMeasures("praetorium:restyle");
  });
  await page.mouse.move(box.x + x, box.y + y);
  await expect(canvas).toHaveAttribute("data-focus-level", "1");
  const hover = await restyles();
  await page.mouse.move(box.x + 5, box.y + 5); // off the notes: the focus fades back
  // then a zoom, which restyles the graph as labels fade in or out (focus.ts zoomStep) and places the regions' names
  // again (audit M1); before the drag, so nothing else is moving
  await expect(canvas).toHaveAttribute("data-focus-level", "0");
  await page.evaluate(() => {
    performance.clearMeasures("praetorium:restyle");
  });
  const zoomFrom = await canvas.getAttribute("data-zoom");
  for (let i = 0; i < ZOOM_STEPS_IN; i++) {
    await page.mouse.wheel(0, -150);
    await page.waitForTimeout(120);
  }
  await expect.poll(() => canvas.getAttribute("data-zoom")).not.toBe(zoomFrom);
  await page.waitForTimeout(500);
  const zoom = await restyles();
  const names = await page.evaluate(() => performance.getEntriesByName("praetorium:region-labels", "measure").map((entry) => entry.duration));
  for (let i = 0; i < ZOOM_STEPS_IN; i++) {
    await page.mouse.wheel(0, 150); // and back to where it was, so the hub is where it was
    await page.waitForTimeout(120);
  }
  await expect.poll(() => canvas.getAttribute("data-zoom")).toBe(zoomFrom);
  await page.waitForTimeout(500);
  const restyled = `restyles at ${String(NOTES)} notes and ${String(LINKS)} links: hover ${hover.map((m) => m.toFixed(1)).join("/")} ms; zoom ${zoom.map((m) => m.toFixed(1)).join("/")} ms`;
  test.info().annotations.push({ type: "performance", description: restyled });
  console.log(restyled);
  expect(hover.length, restyled).toBeGreaterThan(1); // a fade, over several frames
  expect(zoom.length, restyled).toBeGreaterThan(0);
  expect(Math.max(...hover, ...zoom), restyled).toBeLessThan(MAIN_THREAD_MS);

  // last, a drag of the hub, found again after the zoom
  await page.mouse.move(box.x + 5, box.y + 5);
  const back = ((await overlay.getAttribute("data-points")) ?? "").split("|").find((e) => e.startsWith(`${hub}@`));
  const [hx = 0, hy = 0] = (back?.split("@")[1] ?? "").split(",").map(Number);
  await page.mouse.move(box.x + hx, box.y + hy);
  await expect(canvas).toHaveAttribute("data-focus-level", "1");
  await page.mouse.down();
  await page.mouse.move(box.x + hx + 150, box.y + hy + 80, { steps: 30 });
  await expect(canvas).toHaveAttribute("data-drag", "held");
  const ticks = () => page.evaluate(() => performance.getEntriesByName("praetorium:drag-tick", "measure").length);
  const held = await ticks();
  await page.mouse.up();
  // the float after the release runs SETTLE_TICKS frames. Each one redraws sigma, which headless Chromium draws in
  // software: on CI's runners 150 of them take longer than a test should wait. What is measured is each step's main-
  // thread work, so the float's first FLOAT_SAMPLE steps are enough; it comes to rest here when the frames are quick
  await expect
    .poll(async () => (await canvas.getAttribute("data-drag")) === "idle" || (await ticks()) >= held + FLOAT_SAMPLE, {
      timeout: 60_000,
    })
    .toBe(true);
  const steps = await page.evaluate(() =>
    ["praetorium:drag-start", "praetorium:drag-tick"].map((name) => ({
      name: name.slice("praetorium:".length),
      ms: performance.getEntriesByName(name, "measure").map((entry) => entry.duration),
    })),
  );
  const [start, tick] = steps;
  const sorted = [...(tick?.ms ?? [])].sort((a, b) => a - b);
  const measured = `drag at ${String(NOTES)} notes: start ${(start?.ms ?? []).map((m) => m.toFixed(1)).join("/")} ms; ${String(sorted.length)} frames, 95th percentile ${(sorted[Math.floor(sorted.length * 0.95)] ?? 0).toFixed(1)} ms, worst ${(sorted.at(-1) ?? 0).toFixed(1)} ms`;
  test.info().annotations.push({ type: "performance", description: measured });
  console.log(measured);
  expect(start?.ms.length, measured).toBe(1);
  expect(sorted.length, measured).toBeGreaterThan(10);
  expect(Math.max(...(start?.ms ?? [])), measured).toBeLessThan(MAIN_THREAD_MS);
  // on CI, the median step: Windows' runner does the same work about 5 times slower than Linux's and stalls at random
  // (a step whose physics takes under 1 ms took 130 ms; 2026-12-16), so its worst step measures the runner. Here, the worst
  const dragStep = process.env.CI ? (sorted[Math.floor(sorted.length / 2)] ?? 0) : (sorted.at(-1) ?? 0);
  expect(dragStep, measured).toBeLessThan(MAIN_THREAD_MS);

  // regions (regions.ts): made when the graph loads and again as the drag moved notes, never long on the main thread
  const regions = await page.evaluate(() => performance.getEntriesByName("praetorium:regions", "measure").map((entry) => entry.duration));
  const regioned = `regions at ${String(NOTES)} notes: ${String(regions.length)} builds, worst ${Math.max(...regions).toFixed(1)} ms`;
  test.info().annotations.push({ type: "performance", description: regioned });
  console.log(regioned);
  await expect(canvas).not.toHaveAttribute("data-regions", "");
  expect(regions.length, regioned).toBeGreaterThan(1);
  expect(Math.max(...regions), regioned).toBeLessThan(MAIN_THREAD_MS);
  // their names, placed again as the zoom above changed steps (audit M1)
  const named = `region names at ${String(NOTES)} notes: placed again ${String(names.length)} times, worst ${Math.max(...names).toFixed(1)} ms`;
  test.info().annotations.push({ type: "performance", description: named });
  console.log(named);
  expect(names.length, named).toBeGreaterThan(0);
  expect(Math.max(...names), named).toBeLessThan(MAIN_THREAD_MS);
});

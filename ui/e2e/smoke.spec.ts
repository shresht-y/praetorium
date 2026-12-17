// Smoke tests: the built UI in a real browser, against the fake engine replaying a recorded event stream.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import { FAKE_PORT, FAKE_TOKEN, FAKE_VAULT } from "./constants.ts";

// Anything the engine's Content-Security-Policy blocks fails the test: the browser reports it on the console (L4).
const blocked: string[] = [];

test.beforeEach(async ({ request, page }) => {
  const reset = await request.post("/__fake/reset");
  expect(reset.ok()).toBe(true);
  blocked.length = 0;
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      /Content Security Policy/i.test(message.text())
    )
      blocked.push(message.text());
  });
});

test.afterEach(() => {
  expect(blocked).toEqual([]);
});

async function signIn(page: Page, path = "/app/"): Promise<void> {
  await page.goto(path);
  await page.getByLabel("Token").fill(FAKE_TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(
    page.getByRole("navigation", { name: "Breadcrumb" }),
  ).toContainText(FAKE_VAULT);
}

test("sign in: a wrong token is refused, the right one opens the shell", async ({
  page,
}) => {
  const served = await page.goto("/app/");
  expect(served?.headers()["content-security-policy"]).toContain(
    "script-src 'self'",
  ); // the engine's policy applies
  await page.goto("/");
  await expect(page).toHaveURL(/\/app\/$/);
  await page.getByLabel("Token").fill("prae_wrong");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toHaveText("That token isn't valid.");

  await page.getByLabel("Token").fill(FAKE_TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(
    page.getByRole("navigation", { name: "Breadcrumb" }),
  ).toContainText(FAKE_VAULT);
  await expect(page.getByText("Engine 0.0.0-fake")).toBeVisible();
  const cookies = await page.context().cookies();
  expect(
    cookies.find((c) => c.name === `praetorium_session_${String(FAKE_PORT)}`),
  ).toMatchObject({ httpOnly: true, sameSite: "Strict" });
  expect(await page.evaluate(() => document.cookie)).toBe(""); // page scripts can't read it
});

test("events appear in the log as the agents work, in words, and who is doing what on the agents screen", async ({
  page,
}) => {
  await signIn(page, "/app/activity");
  await expect(page.getByTitle("The live event stream")).toHaveText("Live");
  const log = page.getByRole("table", { name: "Events, newest first" });
  const rows = log.locator("tbody tr");
  await expect(rows.last()).toContainText("scout"); // the first event: the log is newest first
  // the recording: scribe leases Git's Gotchas, keeper's append waits behind it, then goes in on the release
  await expect(rows.filter({ hasText: "Edit queued" })).toContainText(
    "keeper",
    { timeout: 10_000 },
  );
  await expect(rows.filter({ hasText: "Edit granted" })).toContainText(
    "keeper",
    { timeout: 10_000 },
  );
  await expect(rows.filter({ hasText: "Bullet added" })).toHaveCount(2, {
    timeout: 10_000,
  });
  await expect(rows).toHaveCount(14, { timeout: 10_000 }); // each event once: the listing and the stream don't overlap

  await page
    .getByRole("navigation", { name: "Screens" })
    .getByRole("button", { name: "Agents" })
    .click();
  const agents = page.getByRole("region", { name: "Agents now" });
  await expect(
    agents.getByRole("listitem").filter({ hasText: "keeper" }),
  ).toContainText(/reading|idle/u); // its last event: a search
  await expect(agents.getByRole("listitem")).toHaveCount(3);
});

test("the log's filters ask the engine, stay in the address, and the detail panel links out (Task 3g)", async ({
  page,
}) => {
  await signIn(page, "/app/activity");
  const log = page.getByRole("table", { name: "Events, newest first" });
  const rows = log.locator("tbody tr");
  await expect(rows).toHaveCount(14, { timeout: 15_000 }); // the whole recording
  await page.getByRole("combobox", { name: "Agent" }).selectOption("keeper");
  await expect(page).toHaveURL(/\/app\/activity\?agent=keeper$/u);
  await expect(rows).toHaveCount(4); // keeper's two waits, its bullet and its search
  for (const row of await rows.all()) await expect(row).toContainText("keeper");
  await page.getByRole("combobox", { name: "Kind" }).selectOption("Writes");
  await expect(rows).toHaveCount(1);
  await page.reload(); // the filters come back from the address
  await expect(page.getByRole("combobox", { name: "Agent" })).toHaveValue(
    "keeper",
  );
  await expect(rows).toHaveCount(1);

  await rows.first().getByRole("button", { name: "Bullet added" }).click();
  const detail = page.getByRole("region", { name: "Event detail" });
  await expect(detail.getByRole("heading")).toHaveText("Bullet added");
  await expect(detail).toContainText(/keeper added .+ to Git/u);
  await expect(detail).toContainText(/Revision \d+/u);
  const session = await detail
    .getByRole("link", { name: "Run record ↗" })
    .getAttribute("href");
  expect(session).toMatch(
    /^http:\/\/127\.0\.0\.1:\d+\/runs\/[^?]+\?agent=keeper$/u,
  );
  await expect(detail.getByRole("link", { name: "Grafana ↗" })).toHaveAttribute(
    "href",
    /\/grafana\?from=\d+&to=\d+$/u,
  );
  await detail.getByRole("button", { name: "Open note" }).click();
  await expect(page).toHaveURL(/\/app\/notes\/Knowledge\/Git\.md$/u);
  // the rail goes back to the log as it was left
  await page
    .getByRole("navigation", { name: "Screens" })
    .getByRole("button", { name: "Activity" })
    .click();
  await expect(page).toHaveURL(/\/app\/activity\?agent=keeper&kind=/u);
});

test("a reload keeps the session, the screen and the panes", async ({
  page,
}) => {
  await signIn(page);
  const rail = page.getByRole("navigation", { name: "Screens" });
  await rail.getByRole("button", { name: "Activity" }).click();
  await expect(page).toHaveURL(/\/app\/activity$/);
  await page.reload();
  await expect(
    page.getByRole("navigation", { name: "Breadcrumb" }),
  ).toContainText("Activity log");
  await expect(page.getByLabel("Token")).toHaveCount(0);
  await expect(
    page.locator(".dv-tab", { hasText: "Live graph" }),
  ).toBeVisible(); // the first pane is still open
  await expect(
    page.locator(".dv-tab", { hasText: "Activity log" }),
  ).toBeVisible();
  await expect(page.getByTitle("The live event stream")).toHaveText("Live");
});

test("sign out ends the session", async ({ page }) => {
  await signIn(page);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByLabel("Token")).toBeVisible();
  expect((await page.request.get("/health")).status()).toBe(401);
  await page.reload();
  await expect(page.getByLabel("Token")).toBeVisible();
});

test("a session ended elsewhere brings the sign-in screen back through the stream", async ({
  page,
  context,
}) => {
  await signIn(page, "/app/activity");
  await expect(page.getByTitle("The live event stream")).toHaveText("Live");
  const other = await context.newPage(); // same cookie: signing out there ends this page's session too
  await other.goto("/app/favicon.svg");
  await other.evaluate(() => fetch("/session", { method: "DELETE" }));
  // at once (audit L3): the page asks for its session when the stream drops, not after the browser's 2 s retry
  await expect(page.getByLabel("Token")).toBeVisible({ timeout: 1_500 });
});

test("L1: closing the last pane, then picking its screen in the rail, opens it again", async ({
  page,
}) => {
  await signIn(page, "/app/");
  const tab = page.locator(".dv-tab", { hasText: "Live graph" });
  await expect(tab).toBeVisible();
  await tab.hover();
  await tab.locator(".dv-default-tab-action").click();
  await expect(page.getByText("Pick a screen in the rail.")).toBeVisible();
  await page
    .getByRole("navigation", { name: "Screens" })
    .getByRole("button", { name: "Live graph" })
    .click();
  await expect(tab).toBeVisible();
});

test("M3: a screen whose code can't be fetched says so in its place, and the hub stays (3g audit)", async ({
  page,
}) => {
  await signIn(page, "/app/");
  // as after the engine was updated under an open tab: the old build's chunk is gone
  await page.route(/\/ActivityScreen-[^/]*\.js$/u, (route) => route.fulfill({ status: 404, body: "" }));
  await page
    .getByRole("navigation", { name: "Screens" })
    .getByRole("button", { name: "Activity log" })
    .click();
  await expect(
    page.getByRole("alert").filter({ hasText: "This screen couldn't be loaded." }),
  ).toBeVisible(); // (the dock has an alert region of its own)
  await expect(page.getByRole("button", { name: "Reload" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText(FAKE_VAULT); // the top bar
  await page.getByRole("navigation", { name: "Screens" }).getByRole("button", { name: "Live graph" }).click();
  await expect(page.locator(".dv-tab", { hasText: "Live graph" })).toBeVisible(); // the rest still works
});

test("profiles: an avatar from the vault, a badge without one, and agents matched by name or role", async ({
  page,
}) => {
  await signIn(page, "/app/agents");
  const profiles = page.getByRole("region", { name: "Profiles" });
  // the avatars sit beside the written names, so they are hidden from screen readers and found by tooltip (3b L6)
  const scribe = profiles.getByTitle("Scribe, Note taker");
  const image = scribe.locator("img");
  await expect(image).toHaveAttribute(
    "src",
    "/files/Agents/avatars/scribe.png?v=1-2ae",
  ); // versioned (3b L3)
  await expect
    .poll(() =>
      image.evaluate(
        (img: HTMLImageElement) => img.complete && img.naturalWidth,
      ),
    )
    .toBe(48); // loaded, under the CSP
  await expect(profiles.getByTitle("Warden, Fleet manager")).toHaveText("W"); // no image: the badge
  // scout has no profile: once the recording reaches it, it shows as a badge
  const unprofiled = page.getByRole("region", {
    name: "Seen without a profile",
  });
  await expect(unprofiled.getByTitle("scout")).toHaveText("S", {
    timeout: 10_000,
  });

  const agents = page.getByRole("region", { name: "Agents now" });
  await expect(
    agents.getByTitle("scribe, Note taker").locator("img"),
  ).toBeVisible({ timeout: 10_000 });
  // keeper has Warden's role: Warden's color, keeper's own letter, marked (3b L5)
  await expect(agents.getByTitle("keeper, matched by role: Warden")).toHaveText(
    "K",
    { timeout: 10_000 },
  );
  // the log's rows show the same avatars
  await page
    .getByRole("navigation", { name: "Screens" })
    .getByRole("button", { name: "Activity" })
    .click();
  const log = page.getByRole("table", { name: "Events, newest first" });
  await expect(
    log.getByTitle("scribe, Note taker").first().locator("img"),
  ).toBeVisible();
  await expect(
    log.getByTitle("keeper, matched by role: Warden").first(),
  ).toHaveText("K");
});

test("agent pages: a profile's page from the list, an unprofiled agent's sessions and edits, View in graph (Task 3g)", async ({
  page,
}) => {
  await signIn(page, "/app/agents");
  await page
    .getByRole("region", { name: "Profiles" })
    .getByRole("button", { name: "Scribe" })
    .click();
  await expect(page).toHaveURL(/\/app\/agents\/Scribe$/u);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Scribe");
  await expect(page.getByText("Note taker")).toBeVisible();
  const sessions = page.getByRole("table", {
    name: "Recent sessions, latest first",
  });
  await expect(sessions.locator("tbody tr").first()).toContainText("scribe-1", {
    timeout: 15_000,
  });

  // scout has no profile: its page comes from what it did; it appended to SQLite
  await page.getByRole("button", { name: "← All agents" }).click();
  await page
    .getByRole("region", { name: "Seen without a profile" })
    .getByRole("button", { name: "scout" })
    .click();
  await expect(page).toHaveURL(/\/app\/agents\/scout$/u);
  await expect(page.getByText(/No profile yet/u)).toBeVisible();
  const edits = page.getByRole("region", { name: "Recent edits" });
  await expect(edits.getByRole("listitem")).toHaveCount(1, { timeout: 15_000 });
  await expect(edits.getByRole("listitem")).toContainText("Bullet added");
  await page.getByRole("button", { name: "View in graph" }).click();
  // the note scout is on, picked in the graph's side panel, and gone from the address
  const panel = page.getByRole("complementary", {
    name: "Agents and the picked note",
  });
  await expect(panel.getByRole("heading", { name: "SQLite" })).toBeVisible();
  await expect(page).toHaveURL(/\/app\/graph$/u);
  // the rail goes back to the agent page as it was left
  await page
    .getByRole("navigation", { name: "Screens" })
    .getByRole("button", { name: "Agents" })
    .click();
  await expect(page).toHaveURL(/\/app\/agents\/scout$/u);
  await page.getByRole("button", { name: "All activity in the log" }).click();
  await expect(page).toHaveURL(/\/app\/activity\?agent=scout&range=30d$/u);
  const rows = page
    .getByRole("table", { name: "Events, newest first" })
    .locator("tbody tr");
  await expect(rows).toHaveCount(5); // scout's: a search, two reads, its neighbors, a bullet
  for (const row of await rows.all()) await expect(row).toContainText("scout");
});

test("the command palette: Ctrl+P (not the browser's print), a screen, a note, and the live leases dialog (Task 3g)", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/");
  await page.keyboard.press("Control+P");
  const box = page.getByRole("dialog", { name: "Command palette" });
  await expect(
    box.getByRole("combobox", { name: "Find a command" }),
  ).toBeFocused();
  await expect(box.getByRole("option").first()).toHaveText(/^Go to Search/u); // the graph is here: not offered
  await page.keyboard.type("activ");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/app\/activity$/u);
  await expect(box).toHaveCount(0);

  // a note, by its title, from the vault's graph
  await page.keyboard.press("Control+P");
  await page.keyboard.type("windows");
  await expect(box.getByRole("option").first()).toHaveText(/^Windows/u);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/app\/notes\/Knowledge\/Windows\.md$/u);

  // the leases dialog, kept current as a lock is taken and given back
  await page.keyboard.press("Control+P");
  await page.keyboard.type("edit locks");
  await page.keyboard.press("Enter");
  const locks = page.getByRole("dialog", { name: "Edit locks" });
  await expect(locks.getByRole("region", { name: "Held (0)" })).toBeVisible();
  const event = (kind: string) =>
    request.post("/__fake/event", {
      data: {
        agent: "scribe",
        role: "dev",
        session: "scribe-1",
        kind,
        note: "Knowledge/Git.md",
        section: "Gotchas",
        detail: { scope: "Knowledge/Git.md#Gotchas" },
      },
    });
  expect((await event("lease")).ok()).toBe(true);
  const held = locks.getByRole("region", { name: "Held (1)" });
  await expect(held).toContainText("Knowledge/Git.md#Gotchas");
  await expect(held).toContainText("scribe");
  expect((await event("release")).ok()).toBe(true);
  await expect(locks.getByRole("region", { name: "Held (0)" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(locks).toHaveCount(0);
});

test("the live graph draws the vault, lays it out once, and opens as it was left (Task 3c)", async ({
  page,
}) => {
  await signIn(page, "/app/");
  const graph = page.locator("section.graph"); // (dockview names its pane "Live graph" too)
  await expect(graph.getByText(/^10 notes · 8 links/)).toBeVisible();
  const canvas = graph.getByRole("img", {
    name: "The vault's notes and the links between them",
  });
  await expect(canvas.locator("canvas").first()).toBeVisible(); // sigma's WebGL layers
  const box = await canvas.boundingBox();
  expect(box && box.width > 300 && box.height > 200).toBe(true); // fills the pane
  await expect(graph).toHaveAttribute("data-layout", "settled", {
    timeout: 10_000,
  });
  const saved = () =>
    page.evaluate(() => localStorage.getItem("praetorium.graph.positions.v1"));
  const first = JSON.parse((await saved()) ?? "{}") as Record<
    string,
    [number, number]
  >;
  expect(Object.keys(first)).toHaveLength(10);
  expect(
    Object.values(first).every(
      ([x, y]) => Number.isFinite(x) && Number.isFinite(y),
    ),
  ).toBe(true);

  await page.reload();
  await expect(graph.getByText(/^10 notes · 8 links$/)).toBeVisible(); // no "laying out": every note had its place
  await expect(graph).toHaveAttribute("data-layout", "settled");
  expect(JSON.parse((await saved()) ?? "{}")).toEqual(first);

  await graph.getByRole("button", { name: "Fullscreen" }).click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        document.fullscreenElement?.getAttribute("aria-labelledby"),
      ),
    )
    .toBe("screen-graph");
  await graph.getByRole("button", { name: "Leave fullscreen" }).click();
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement))
    .toBeNull();
});

test("the live graph shows presence: rings in each state, the legend's counts, and a badge riding a link", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true); // quiet until the graph is up
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", {
    timeout: 10_000,
  });
  const overlay = graph.locator("canvas.graph-presence");
  const rings = () => overlay.getAttribute("data-rings");
  const legend = (state: string) =>
    graph
      .getByRole("list", { name: "Presence" })
      .locator(`li[data-state=${state}]`);
  expect((await request.post("/__fake/replay")).ok()).toBe(true);

  // scout reads Home, then SQLite, which Home links to: its badge rides the link and rests on SQLite, leaving a
  // trail, both notes glow, and SQLite is rung as being read
  await expect
    .poll(() => overlay.getAttribute("data-badges"), {
      intervals: [20],
      timeout: 5_000,
    })
    .toContain("scout@Home.md>Knowledge/SQLite.md");
  await expect
    .poll(() => overlay.getAttribute("data-badges"), { intervals: [50] })
    .toContain("scout@Knowledge/SQLite.md");
  expect(await overlay.getAttribute("data-trails")).toContain(
    "scout:Home.md>Knowledge/SQLite.md",
  );
  expect(await overlay.getAttribute("data-glows")).toContain("Home.md:r");
  await expect
    .poll(rings, { intervals: [50] })
    .toContain("Knowledge/SQLite.md:reading:1");
  await expect(legend("reading")).toHaveAttribute("data-count", "1"); // Home's ring went with scout
  // scribe leases Git and keeper waits behind it: one ring, editing, two agents
  await expect
    .poll(rings, { intervals: [50], timeout: 5_000 })
    .toContain("Knowledge/Git.md:editing:2");
  await expect(legend("editing")).toHaveAttribute("data-count", "1");
  // scribe reads Windows while holding the lease: Git is left to keeper, waiting (dashed, with the hourglass)
  await expect
    .poll(rings, { intervals: [50], timeout: 5_000 })
    .toContain("Knowledge/Git.md:waiting:1");
  await expect(legend("waiting")).toHaveAttribute("data-count", "1");
  await expect(legend("waiting").getByLabel("1 note")).toHaveText("1");
  // the release lets keeper's append in: editing again
  await expect
    .poll(rings, { intervals: [50], timeout: 6_000 })
    .toContain("Knowledge/Git.md:editing:2");
  await expect // keeper's append glows as a write
    .poll(() => overlay.getAttribute("data-glows"), { intervals: [50] })
    .toContain("Knowledge/Git.md:w");
});

/** Keep every value the overlay's data attributes take, so a test can read a sequence it would miss by polling. */
async function recordOverlay(page: Page): Promise<() => Promise<Record<string, string[]>>> {
  await page.locator("canvas.graph-presence").evaluate((canvas) => {
    const seen: Record<string, string[]> = {};
    (window as unknown as { overlaySeen: typeof seen }).overlaySeen = seen;
    new MutationObserver((records) => {
      for (const record of records) {
        const name = record.attributeName ?? "";
        (seen[name] ??= []).push(canvas.getAttribute(name) ?? "");
      }
    }).observe(canvas, { attributes: true });
  });
  return () =>
    page.evaluate(
      () => (window as unknown as { overlaySeen: Record<string, string[]> }).overlaySeen,
    );
}

const QUICK_READS = [
  "Home.md",
  "Knowledge/SQLite.md", // five hops along links: Home is linked to each of the others
  "Home.md",
  "Knowledge/Git.md",
  "Home.md",
  "Knowledge/Windows.md",
  "Knowledge/Docker.md", // and a jump: Windows doesn't link to Docker
].map((note) => ({ agent: "scout", role: "research", session: "scout-9", kind: "read", note }));

test("the living graph: five quick linked reads play as five hops in order, leaving a trail; an unlinked read jumps", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  const overlay = graph.locator("canvas.graph-presence");
  const recorded = await recordOverlay(page);
  const burst = await request.post("/__fake/burst", { data: { rate: 10, events: QUICK_READS } }); // 100 ms apart
  expect(burst.ok()).toBe(true);
  await expect
    .poll(() => overlay.getAttribute("data-badges"), { intervals: [50], timeout: 8_000 })
    .toBe("scout@Knowledge/Docker.md"); // the badge rests on the last note it reached
  const moving = (await recorded())["data-badges"]?.filter((value) => /[>~]/u.test(value)) ?? [];
  expect(moving.filter((value, i) => value !== moving[i - 1])).toEqual([
    "scout@Home.md>Knowledge/SQLite.md",
    "scout@Knowledge/SQLite.md>Home.md",
    "scout@Home.md>Knowledge/Git.md",
    "scout@Knowledge/Git.md>Home.md",
    "scout@Home.md>Knowledge/Windows.md",
    "scout@Knowledge/Windows.md~Knowledge/Docker.md", // the jump
  ]); // every hop, in order, none skipped
  expect(await overlay.getAttribute("data-trails")).toBe(
    "scout:" +
      [
        "Knowledge/SQLite.md>Home.md",
        "Home.md>Knowledge/Git.md",
        "Knowledge/Git.md>Home.md",
        "Home.md>Knowledge/Windows.md",
        "Knowledge/Windows.md~Knowledge/Docker.md",
      ].join(","), // the last five steps
  );
  const glows = (await overlay.getAttribute("data-glows")) ?? "";
  for (const note of new Set(QUICK_READS.map((read) => read.note))) expect(glows).toContain(`${note}:r`);
  await page.screenshot({ path: test.info().outputPath("trail.png") });
});

test("the living graph under reduced motion: no badge travels and nothing flashes; the trail is drawn still", async ({
  page,
  request,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  const overlay = graph.locator("canvas.graph-presence");
  const recorded = await recordOverlay(page);
  const write = { agent: "scout", role: "research", session: "scout-9", kind: "append", note: "Knowledge/Docker.md" };
  const burst = await request.post("/__fake/burst", { data: { rate: 10, events: [...QUICK_READS, write] } });
  expect(burst.ok()).toBe(true);
  await expect
    .poll(() => overlay.getAttribute("data-glows"), { intervals: [50], timeout: 8_000 })
    .toContain("Knowledge/Docker.md:w");
  const seen = await recorded();
  expect(seen["data-badges"]?.some((value) => /[>~]/u.test(value))).toBe(false); // straight to each note
  expect(seen["data-flashes"]?.some((value) => value !== "") ?? false).toBe(false);
  expect(await overlay.getAttribute("data-trails")).toContain("Knowledge/Windows.md~Knowledge/Docker.md");
});

const FLICK_STEPS = 4; // the pointer's last steps before a release, one a frame
// how far past the release a note must float on, the way the pointer went: the float, not the throw's size. With the
// flick it floats about 11 px, 8 of them from the springs; how much the throw adds turns on frame timing (4.5 px in
// all on a CI runner without the flick), so its size is checked in drag.test.ts, where the frames are the test's
const GLIDE_PX = 2;

test("zero gravity: a dragged note pulls its neighbours along, floats to rest, and keeps its place across a reload", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  const canvas = graph.locator(".graph-canvas");
  const overlay = graph.locator("canvas.graph-presence");
  const saved = async () =>
    JSON.parse(
      (await page.evaluate(() => localStorage.getItem("praetorium.graph.positions.v1"))) ?? "{}",
    ) as Record<string, [number, number]>;
  const before = await saved();
  // an agent on Git rings it, which puts its place on screen in the overlay's data-points
  const read = { agent: "scout", role: "research", kind: "read", note: "Knowledge/Git.md" };
  expect((await request.post("/__fake/event", { data: read })).ok()).toBe(true);
  await expect.poll(() => overlay.getAttribute("data-points"), { timeout: 5_000 }).toContain("Knowledge/Git.md@");
  const entry = ((await overlay.getAttribute("data-points")) ?? "").split("|").find((e) => e.startsWith("Knowledge/Git.md@"));
  const [x = 0, y = 0] = (entry?.split("@")[1] ?? "").split(",").map(Number);
  const box = await canvas.boundingBox();
  if (box === null) throw new Error("no canvas");

  // hold Git and move it 120 px right and 60 down, in small steps, as a hand does
  await page.mouse.move(box.x + x, box.y + y);
  await page.mouse.down();
  await page.mouse.move(box.x + x + 120, box.y + y + 60, { steps: 24 });
  await expect(canvas).toHaveAttribute("data-drag", "held");
  // then a flick, one step a frame, so the float is the same on a fast machine and a slow one (audit 3h L5)
  const frame = () =>
    page.evaluate(
      () =>
        new Promise((done) => {
          requestAnimationFrame(() => {
            done(null);
          });
        }),
    );
  for (let i = 1; i <= FLICK_STEPS; i++) {
    await page.mouse.move(box.x + x + 120 + 16 * i, box.y + y + 60 + 8 * i);
    await frame();
  }
  const gitOnScreen = async () => {
    const at = ((await overlay.getAttribute("data-points")) ?? "").split("|").find((e) => e.startsWith("Knowledge/Git.md@"));
    const [gx = Number.NaN, gy = Number.NaN] = (at?.split("@")[1] ?? "").split(",").map(Number);
    return { x: gx, y: gy };
  };
  const letGo = { x: x + 120 + 16 * FLICK_STEPS, y: y + 60 + 8 * FLICK_STEPS }; // under the pointer, where sigma keeps it
  await page.mouse.up();
  await expect(canvas).toHaveAttribute("data-drag", "idle", { timeout: 8_000 }); // floated, then still
  // it glided on past where it was let go, the way the pointer was going (audit 3h L5)
  const rest = await gitOnScreen();
  const along = ((rest.x - letGo.x) * 2 + (rest.y - letGo.y) * 1) / Math.hypot(2, 1);
  expect(along, `floated on ${along.toFixed(1)} px`).toBeGreaterThan(GLIDE_PX);
  expect((await canvas.getAttribute("data-selected")) ?? "").toBe(""); // a drag isn't a click: nothing picked

  const after = await saved();
  const moved = (key: string) => {
    const [x0 = 0, y0 = 0] = before[key] ?? [];
    const [x1 = 0, y1 = 0] = after[key] ?? [];
    return Math.hypot(x1 - x0, y1 - y0);
  };
  const keys = Object.keys(before);
  const git = keys.find((key) => moved(key) === Math.max(...keys.map(moved))) ?? "";
  expect(git).toBe("Knowledge/Git.md"); // Git moved most (audit 3h L5)...
  expect(moved(git)).toBeGreaterThan(0);
  expect(keys.filter((key) => key !== git && moved(key) > 0).length).toBeGreaterThan(0); // ...and pulled others along

  await page.reload();
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  expect(await saved()).toEqual(after); // the picture stays as it was left: no layout ran again
});

test("audit l2: a click that moves a pixel or two picks the note, and starts no drag", async ({ page, request }) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  const canvas = graph.locator(".graph-canvas");
  const git = await placeOf(page, request, "Knowledge/Git.md");
  await page.waitForTimeout(600);
  const saved = () => page.evaluate(() => localStorage.getItem("praetorium.graph.positions.v1"));
  const before = await saved();
  const seen = await recordGraph(page);
  // a shaky hand: down, two small moves, up, all within 3 px
  await page.mouse.move(git.x, git.y);
  await page.mouse.down();
  await page.mouse.move(git.x + 1, git.y);
  await page.mouse.move(git.x + 2, git.y + 1);
  await page.mouse.up();
  await expect(canvas).toHaveAttribute("data-selected", "Knowledge/Git.md");
  await page.waitForTimeout(500);
  expect((await seen())["data-drag"] ?? [], "no drag, no settle").toEqual([]);
  expect(await canvas.getAttribute("data-drag")).toBe("idle");
  expect(await saved()).toBe(before); // nothing moved, nothing saved
  // the note is where it was: the overlay's ring is drawn at the same spot
  const again = await placeOf(page, request, "Knowledge/Git.md");
  expect(Math.hypot(again.x - git.x, again.y - git.y)).toBeLessThan(0.5);
});

/** Every value the graph's own attributes take from now on (the browser tests can't see into its WebGL canvas). */
async function recordGraph(page: Page): Promise<() => Promise<Record<string, string[]>>> {
  await page.locator("section.graph .graph-canvas").evaluate((element) => {
    const seen: Record<string, string[]> = {};
    (window as unknown as { graphSeen: typeof seen }).graphSeen = seen;
    new MutationObserver((records) => {
      for (const record of records) {
        const name = record.attributeName ?? "";
        (seen[name] ??= []).push(element.getAttribute(name) ?? "");
      }
    }).observe(element, { attributes: true });
  });
  return () => page.evaluate(() => (window as unknown as { graphSeen: Record<string, string[]> }).graphSeen);
}

/** Where a note is on screen: an agent reading it rings it, and the overlay says where each ringed note is. */
async function placeOf(page: Page, request: APIRequestContext, note: string): Promise<{ x: number; y: number }> {
  const read = { agent: "scout", role: "research", kind: "read", note };
  expect((await request.post("/__fake/event", { data: read })).ok()).toBe(true);
  const overlay = page.locator("section.graph canvas.graph-presence");
  await expect.poll(() => overlay.getAttribute("data-points"), { timeout: 5_000 }).toContain(`${note}@`);
  const entry = ((await overlay.getAttribute("data-points")) ?? "").split("|").find((e) => e.startsWith(`${note}@`));
  const [x = 0, y = 0] = (entry?.split("@")[1] ?? "").split(",").map(Number);
  const box = await page.locator("section.graph .graph-canvas").boundingBox();
  if (box === null) throw new Error("no graph");
  return { x: box.x + x, y: box.y + y };
}

test("hover focus: pointing at a note fades the rest back over a few frames, and leaving brings them back", async ({
  page,
  request,
}, info) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  const canvas = graph.locator(".graph-canvas");
  const git = await placeOf(page, request, "Knowledge/Git.md");
  const seen = await recordGraph(page);
  await page.screenshot({ path: info.outputPath("focus-before.png") });

  await page.mouse.move(git.x, git.y);
  await expect(canvas).toHaveAttribute("data-focus", "Knowledge/Git.md");
  await expect(canvas).toHaveAttribute("data-focus-level", "1");
  await page.screenshot({ path: info.outputPath("focus-on.png") });
  const coming = (await seen())["data-focus-level"] ?? [];
  expect(coming.some((level) => Number(level) > 0 && Number(level) < 1), coming.join(" ")).toBe(true); // a fade

  await page.mouse.move(git.x + 200, git.y + 200); // the background
  await expect(canvas).toHaveAttribute("data-focus-level", "0");
  await expect(canvas).toHaveAttribute("data-focus", ""); // faded back: nothing is marked
  expect(((await canvas.getAttribute("data-selected")) ?? "")).toBe(""); // pointing isn't picking
});

test("hover focus under reduced motion: on and off at once", async ({ page, request }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  const canvas = graph.locator(".graph-canvas");
  const git = await placeOf(page, request, "Knowledge/Git.md");
  const seen = await recordGraph(page);
  await page.mouse.move(git.x, git.y);
  await expect(canvas).toHaveAttribute("data-focus-level", "1");
  await page.mouse.move(git.x + 200, git.y + 200);
  await expect(canvas).toHaveAttribute("data-focus-level", "0");
  expect(new Set((await seen())["data-focus-level"])).toEqual(new Set(["1", "0"]));
});

test("labels fade in with the zoom: zooming restyles the graph in a few steps, not every frame", async ({
  page,
  request,
}, info) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  const canvas = graph.locator(".graph-canvas");
  const box = await canvas.boundingBox();
  if (box === null) throw new Error("no graph");
  await page.screenshot({ path: info.outputPath("zoom-1.png") });
  const seen = await recordGraph(page);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let shot = 1; shot <= 3; shot++) {
    for (let i = 0; i < 2; i++) {
      await page.mouse.wheel(0, -200); // in
      await page.waitForTimeout(150);
    }
    await page.waitForTimeout(400);
    await page.screenshot({ path: info.outputPath(`zoom-in-${String(shot)}.png`) });
  }
  await expect.poll(async () => Number(await canvas.getAttribute("data-zoom"))).toBeLessThan(0.5);
  const zooms = (await seen())["data-zoom"] ?? [];
  expect(zooms.length, zooms.join(" ")).toBeGreaterThan(1); // it followed the zoom
  for (const zoom of zooms) {
    const steps = Math.log2(Number(zoom)) * 8;
    expect(steps, zooms.join(" ")).toBeCloseTo(Math.round(steps)); // in steps of an eighth of a doubling
  }
});

test("regions: a top-level folder with notes enough is tinted and labelled; a filter that hides them takes it away", async ({
  page,
  request,
}, info) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  const canvas = graph.locator(".graph-canvas");
  // eval/vault: seven notes in Knowledge around Home (at the root), two in Projects (too few for a region)
  await expect(canvas).toHaveAttribute("data-regions", "Knowledge");
  await expect(graph.locator("canvas.sigma-regions")).toHaveCount(1); // under sigma's stage
  await page.screenshot({ path: info.outputPath("regions.png") });
  await graph.getByRole("button", { name: "Display" }).click();
  const display = graph.getByRole("region", { name: "Display" });
  await display.getByRole("button", { name: "project", exact: true }).click(); // only the projects: Knowledge hidden
  await expect(canvas).toHaveAttribute("data-regions", "");
  await display.getByRole("button", { name: "project", exact: true }).click();
  await expect(canvas).toHaveAttribute("data-regions", "Knowledge");
});

test("live check F2: the regions are made again where the layout put the notes, not left where they started", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await page.goto("/app/");
  await page.evaluate(() => {
    localStorage.removeItem("praetorium.graph.positions.v1"); // a fresh layout, which moves every note
  });
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await graph.waitFor();
  // when the layout settled, by the page's clock
  await graph.evaluate((element) => {
    const w = window as unknown as { settledAt?: number };
    if (element.getAttribute("data-layout") === "settled") w.settledAt = performance.now();
    new MutationObserver(() => {
      if (element.getAttribute("data-layout") === "settled") w.settledAt ??= performance.now();
    }).observe(element, { attributes: true, attributeFilter: ["data-layout"] });
  });
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  await page.waitForTimeout(600); // the regions are made again at most every 250 ms while notes move
  const { builds, settledAt } = await page.evaluate(() => ({
    builds: performance.getEntriesByName("praetorium:regions", "measure").map((e) => e.startTime + e.duration),
    settledAt: (window as unknown as { settledAt?: number }).settledAt ?? Number.NaN,
  }));
  // the layout's last move comes just before it settles: a build must follow it. Before the fix the only build was
  // the first, made before the layout had moved anything
  expect(Math.max(...builds), `builds at ${builds.map((t) => t.toFixed(0)).join(", ")} ms; settled at ${settledAt.toFixed(0)} ms`).toBeGreaterThan(settledAt - 300);
});

/** How many times the region names have been placed again, by the page's performance timeline. */
function labelPlacings(page: Page): Promise<number> {
  return page.evaluate(() => performance.getEntriesByName("praetorium:region-labels", "measure").length);
}

/** Signs in to a fresh fake vault and waits until its layout has settled and the regions are made. */
async function settledGraph(page: Page, request: APIRequestContext): Promise<Locator> {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  await expect(graph.locator(".graph-canvas")).toHaveAttribute("data-regions", /Knowledge/u);
  await page.waitForTimeout(600); // the regions are made again at most every 250 ms while notes move
  return graph;
}

test("audit m1: the region names are placed again after a zoom out, and after a note is picked", async ({ page, request }) => {
  const graph = await settledGraph(page, request);
  const canvas = graph.locator(".graph-canvas");
  const box = await canvas.boundingBox();
  if (box === null) throw new Error("no graph");
  // a pick: a picked note's label always shows, and its halo widens it
  const git = await placeOf(page, request, "Knowledge/Git.md");
  await page.waitForTimeout(600);
  const picked = await labelPlacings(page);
  await page.mouse.click(git.x, git.y);
  await expect(canvas).toHaveAttribute("data-selected", "Knowledge/Git.md");
  await expect.poll(() => labelPlacings(page), { timeout: 3_000 }).toBeGreaterThan(picked);
  // a zoom out: the names' room is measured on screen, so they are placed again
  await page.waitForTimeout(600);
  const zoomed = await labelPlacings(page);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 600);
  await expect.poll(async () => Number(await canvas.getAttribute("data-zoom"))).toBeGreaterThan(1);
  await expect.poll(() => labelPlacings(page), { timeout: 3_000 }).toBeGreaterThan(zoomed);
  // a smaller window: the fit changes how many pixels a graph unit is
  await page.waitForTimeout(600);
  const resized = await labelPlacings(page);
  const size = page.viewportSize() ?? { width: 1280, height: 720 };
  await page.setViewportSize({ width: Math.round(size.width * 0.75), height: Math.round(size.height * 0.75) });
  await expect.poll(() => labelPlacings(page), { timeout: 3_000 }).toBeGreaterThan(resized);
});

test("audit l6: in a hidden tab the regions wait, and are placed again when it shows", async ({ page, request }) => {
  const graph = await settledGraph(page, request);
  const canvas = graph.locator(".graph-canvas");
  const git = await placeOf(page, request, "Knowledge/Git.md");
  await page.waitForTimeout(600);
  const setHidden = (hidden: boolean) =>
    page.evaluate((h) => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await setHidden(true);
  const before = await labelPlacings(page);
  await page.mouse.click(git.x, git.y); // a pick moves the names: not while hidden
  await expect(canvas).toHaveAttribute("data-selected", "Knowledge/Git.md");
  await page.waitForTimeout(800);
  expect(await labelPlacings(page)).toBe(before);
  await setHidden(false);
  await expect.poll(() => labelPlacings(page), { timeout: 3_000 }).toBeGreaterThan(before);
});

test("a save flashes its note once", async ({ page, request }) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  const overlay = graph.locator("canvas.graph-presence");
  const recorded = await recordOverlay(page);
  const write = { agent: "scout", role: "research", session: "scout-9", kind: "append", note: "Knowledge/Git.md" };
  expect((await request.post("/__fake/burst", { data: { rate: 10, events: [write] } })).ok()).toBe(true);
  await expect.poll(() => overlay.getAttribute("data-glows"), { intervals: [50], timeout: 5_000 }).toContain("Knowledge/Git.md:w");
  await expect.poll(() => overlay.getAttribute("data-flashes"), { intervals: [50] }).toBe("");
  const flashes = (await recorded())["data-flashes"] ?? [];
  expect(flashes.filter((value) => value !== "")).toEqual(["Knowledge/Git.md"]); // once, then gone
});

test("audit l1: a page reloaded just after a save and a hop doesn't flash the note or replay the hop", async ({ page, request }) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  const overlay = graph.locator("canvas.graph-presence");
  const session = { agent: "scout", role: "research", session: "scout-9" };
  const events = [
    { ...session, kind: "read", note: "Home.md" },
    { ...session, kind: "read", note: "Knowledge/SQLite.md" },
    { ...session, kind: "append", note: "Knowledge/Git.md" },
  ];
  expect((await request.post("/__fake/burst", { data: { rate: 10, events } })).ok()).toBe(true);
  await expect.poll(() => overlay.getAttribute("data-glows"), { intervals: [50], timeout: 5_000 }).toContain("Knowledge/Git.md:w");
  // every value the overlay's attributes take on the reloaded page, from its first frame
  await page.addInitScript(() => {
    const seen: Record<string, string[]> = {};
    (window as unknown as { overlaySeen: typeof seen }).overlaySeen = seen;
    new MutationObserver((records) => {
      for (const record of records) {
        const element = record.target as Element;
        if (!element.classList.contains("graph-presence")) continue;
        const name = record.attributeName ?? "";
        (seen[name] ??= []).push(element.getAttribute(name) ?? "");
      }
    }).observe(document, { attributes: true, subtree: true });
  });
  await page.reload(); // within a second or two of the save: inside the 5 s a live event would still play in
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  await expect.poll(() => overlay.getAttribute("data-glows"), { timeout: 5_000 }).toContain("Knowledge/Git.md:w"); // the backlog is in
  await page.waitForTimeout(1_500);
  const seen = await page.evaluate(() => (window as unknown as { overlaySeen: Record<string, string[]> }).overlaySeen);
  expect((seen["data-flashes"] ?? []).filter((value) => value !== ""), "no flash").toEqual([]);
  expect((seen["data-badges"] ?? []).filter((value) => /[>~]/u.test(value)), "no badge on its way").toEqual([]);
});

test("audit l6: an avatar that loads after the graph screen closed starts no drawing", async ({ page, request }) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  const gate: { open?: () => void } = {};
  const held = new Promise<void>((resolve) => {
    gate.open = resolve;
  });
  let asked = false;
  await page.route("**/files/Agents/avatars/scribe.png*", async (route) => {
    asked = true;
    await held; // the picture is slow: it arrives after the screen has closed
    await route.continue();
  });
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  const read = { agent: "scribe", role: "notes", kind: "read", note: "Home.md" };
  expect((await request.post("/__fake/event", { data: read })).ok()).toBe(true);
  await expect.poll(() => asked, { timeout: 5_000 }).toBe(true); // the overlay asked for scribe's picture
  // close the graph tab: dockview keeps a screen mounted while another tab shows, but closing it unmounts it
  const tab = page.locator(".dv-tab", { hasText: "Live graph" });
  await tab.hover();
  await tab.locator(".dv-default-tab-action").click();
  await expect(tab).toHaveCount(0);
  await expect(graph).toHaveCount(0);
  await page.waitForTimeout(300);
  // count the frames asked for from now
  await page.evaluate(() => {
    const w = window as unknown as { frames: number };
    w.frames = 0;
    const ask = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => {
      w.frames += 1;
      return ask(callback);
    };
  });
  const loaded = page.waitForResponse("**/files/Agents/avatars/scribe.png*");
  gate.open?.();
  await loaded;
  await page.waitForTimeout(800);
  expect(await page.evaluate(() => (window as unknown as { frames: number }).frames)).toBe(0);
});

test("the live graph's side panel: agents at work, a picked note's lease and queue, the list, and Open note", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true); // the test plays its own events, at its pace
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", {
    timeout: 10_000,
  });
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  const overlay = graph.locator("canvas.graph-presence");
  const canvas = graph.locator(".graph-canvas");
  const panel = graph.getByRole("complementary", {
    name: "Agents and the picked note",
  });
  await expect(panel.getByText("No agent is at work right now.")).toBeVisible();
  const play = async (
    agent: string,
    kind: string,
    note: string,
    detail: Record<string, unknown> = {},
  ) => {
    const sent = {
      agent,
      role: "dev",
      session: `${agent}-1`,
      kind,
      note,
      detail,
    };
    expect((await request.post("/__fake/event", { data: sent })).ok()).toBe(
      true,
    );
  };

  // scribe holds Git (the whole note), keeper waits for it, scout reads SQLite
  await play("scribe", "lease", "Knowledge/Git.md", {
    scope: "Knowledge/Git.md",
  });
  await play("keeper", "wait", "Knowledge/Git.md", {
    scope: "Knowledge/Git.md",
    queue_position: 1,
  });
  await play("scout", "read", "Knowledge/SQLite.md");
  await expect
    .poll(() => overlay.getAttribute("data-rings"))
    .toContain("Knowledge/Git.md:editing:2");
  const agents = panel.getByRole("list", { name: "Agents at work" });
  await expect(
    agents.getByRole("listitem").filter({ hasText: "keeper" }),
  ).toContainText("Waiting for accessGit");
  await expect(
    agents.getByRole("listitem").filter({ hasText: "scribe" }),
  ).toContainText("EditingGit");

  // a click on Git in the graph picks it: who holds it, who waits
  const point = async (note: string): Promise<{ x: number; y: number }> => {
    const entries = ((await overlay.getAttribute("data-points")) ?? "").split(
      "|",
    );
    const at =
      entries.find((entry) => entry.startsWith(`${note}@`))?.split("@")[1] ??
      "";
    const [x = Number.NaN, y = Number.NaN] = at.split(",").map(Number);
    expect(
      Number.isFinite(x) && Number.isFinite(y),
      `${note} is on screen`,
    ).toBe(true);
    return { x, y };
  };
  const git = await point("Knowledge/Git.md");
  await canvas.click({ position: git });
  await expect(canvas).toHaveAttribute("data-selected", "Knowledge/Git.md");
  await expect(panel.getByRole("heading", { name: "Git" })).toBeVisible();
  const lease = panel.getByRole("list", { name: "Lease and queue" });
  await expect(lease).toContainText("Exclusive edit");
  await expect(lease).toContainText("scribe");
  await expect(lease).toContainText("1 waiting");

  // scribe lets go and keeper is in: the panel asks again
  await play("scribe", "release", "Knowledge/Git.md", {
    scope: "Knowledge/Git.md",
  });
  await play("keeper", "wait", "Knowledge/Git.md", {
    scope: "Knowledge/Git.md",
    outcome: "in",
  });
  await expect(lease).toContainText("Free to edit");
  await expect(lease).not.toContainText("waiting");

  // the list icon: the notes agents are on, strongest first (keeper writing Git, scout reading SQLite); picking one
  // shows it in the panel
  await play("keeper", "append", "Knowledge/Git.md");
  await graph.getByRole("button", { name: "Active notes" }).click();
  const list = graph.getByRole("list", { name: "Active notes" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await expect(list.getByRole("listitem").first()).toHaveAttribute(
    "data-state",
    "editing",
  );
  await list.getByRole("button", { name: /SQLite/ }).click();
  await expect(panel.getByRole("heading", { name: "SQLite" })).toBeVisible();
  await graph.getByRole("button", { name: "Graph" }).click();
  await expect(canvas).toHaveAttribute("data-selected", "Knowledge/SQLite.md");

  // Open note opens it in the Notes screen's reading view (Task 3e), the note as the engine reads it (a double click
  // on the graph does the same: GraphScreen.test.tsx; here the camera is still gliding to the picked note)
  await panel.getByRole("button", { name: "Open note" }).click();
  await expect(page).toHaveURL(/\/app\/notes\/Knowledge\/SQLite\.md$/);
  const reader = page.getByRole("article", { name: "SQLite" });
  await expect(reader).toContainText(
    'SQLite "database is locked" when two processes write at once',
  );
  const tree = page.getByRole("list", { name: "Vault folders" });
  await expect(
    tree.getByRole("button", { name: "SQLite", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await expect(
    page.getByRole("navigation", { name: "Breadcrumb" }),
  ).toContainText("NotesKnowledgeSQLite");
});

test("Task 3e: the Notes screen opens a note by its URL, from the tree, and keeps it through a reload and Back", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/notes/Knowledge/Git.md");
  const reader = page.getByRole("article", { name: "Git" });
  await expect(reader).toContainText("Gotchas");
  const mode = reader.getByRole("group", { name: "Mode" });
  await expect(mode.getByRole("button", { name: "Edit" })).toBeDisabled();
  const tree = page.getByRole("list", { name: "Vault folders" });
  await expect(
    tree.getByRole("button", { name: "Git", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await expect(tree.getByRole("button", { name: "Projects" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );

  await tree.getByRole("button", { name: "Home" }).click();
  await expect(page).toHaveURL(/\/app\/notes\/Home\.md$/);
  await expect(page.getByRole("article", { name: "Home" })).toContainText(
    "WAL, busy timeouts, FTS5",
  );
  await expect(page).toHaveTitle(`Home · ${FAKE_VAULT}`);

  await page.reload();
  await expect(page.getByRole("article", { name: "Home" })).toContainText(
    "WAL, busy timeouts, FTS5",
  );
  await page.goBack();
  await expect(page).toHaveURL(/\/app\/notes\/Knowledge\/Git\.md$/);
  await expect(page.getByRole("article", { name: "Git" })).toContainText(
    "Gotchas",
  );
});

/** A recorded search (e2e/fixtures/search.json, the engine's own answers): its results' rows as the screen titles them. */
function recordedRows(q: string): string[] {
  const recorded = JSON.parse(
    readFileSync(join(import.meta.dirname, "fixtures", "search.json"), "utf-8"),
  ) as Record<
    string,
    { body: { results: { note: string; section: string }[] } }
  >;
  const key = JSON.stringify([
    ["printed", "1"],
    ["q", q],
    ["unit", "bullet"],
    ["why", "1"],
  ]);
  const answer = recorded[key];
  if (answer === undefined) throw new Error(`No recorded search for ${q}`);
  return answer.body.results.map(
    (r) =>
      (r.note.split("/").pop() ?? "").replace(/\.md$/, "") +
      (r.section === "" ? "" : ` › ${r.section}`),
  );
}

test("Task 3f: the search screen: the engine's results in its order, why each matched, filters as grammar, errors placed", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/search");
  const box = page.getByRole("searchbox", { name: "Search the vault" });
  const results = page.getByRole("region", { name: "Results" });
  const titles = results.locator(".search-result-title");

  await box.fill("lock");
  await expect(titles).toHaveText(
    recordedRows("lock").map((row, i) => `${String(i + 1)}. ${row}`),
  );
  await expect(page).toHaveURL(/\/app\/search\?q=lock$/);
  await expect(results.locator(".search-result").first()).toContainText(
    "Text match",
  );

  // a menu writes the term into the query, and the engine filters
  await page
    .getByRole("combobox", { name: "Repo" })
    .selectOption("invoice-cli");
  await expect(box).toHaveValue("lock repo:invoice-cli");
  await expect(titles).toHaveText(["1. invoice-cli › Gotchas"]);
  await expect(
    page.getByRole("status").filter({ hasText: "result" }),
  ).toHaveText(/^1 result · ~\d+ tokens$/);

  // a regex is a reason of its own, and a filter-only query lists notes
  await box.fill("/busy_timeout\\s*=/");
  await expect(results.locator(".search-result").first()).toContainText(
    "Regex match/busy_timeout\\s*=/",
  );
  await box.fill("type:project");
  await expect(titles).toHaveText(
    recordedRows("type:project").map((row, i) => `${String(i + 1)}. ${row}`),
  );
  await expect(results.locator(".search-result").first()).toContainText(
    "Filter matchtype:project",
  );

  // bad syntax: the engine's message, and the part it names marked
  await box.fill("wal (busy");
  const error = page.getByRole("alert").filter({ hasText: "Missing" }); // the dock has an alert region of its own
  await expect(error).toContainText("Missing ')'.");
  await expect(error.locator("mark")).toHaveText("(");
  await expect(box).toHaveAttribute("aria-invalid", "true");

  // the URL runs it again
  await box.fill("sqlite status:archived");
  await expect(titles).toHaveText(
    recordedRows("sqlite status:archived").map(
      (row, i) => `${String(i + 1)}. ${row}`,
    ),
  );
  await page.reload();
  await expect(box).toHaveValue("sqlite status:archived");
  await expect(page.getByRole("combobox", { name: "Status" })).toHaveValue(
    "archived",
  );
  await expect(titles).toHaveCount(
    recordedRows("sqlite status:archived").length,
  );
});

/** A recorded search's answer, by its parameters beyond the query (unit bullet unless given). */
function recordedAnswer(
  q: string,
  options: Record<string, string> = {},
): { printed: string; results: { note: string; section: string }[] } {
  const recorded = JSON.parse(
    readFileSync(join(import.meta.dirname, "fixtures", "search.json"), "utf-8"),
  ) as Record<
    string,
    { body: { printed: string; results: { note: string; section: string }[] } }
  >;
  const params = { printed: "1", q, unit: "bullet", why: "1", ...options };
  const key = JSON.stringify(
    Object.entries(params).sort(([a], [b]) => a.localeCompare(b)),
  );
  const answer = recorded[key];
  if (answer === undefined) throw new Error(`No recorded search for ${key}`);
  return answer.body;
}

test("Task 3f: the preview's tabs and Open note; the unit, the budget and what an agent would get", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/search?q=sqlite");
  const titles = page
    .getByRole("region", { name: "Results" })
    .locator(".search-result-title");
  await expect(titles).toHaveCount(recordedAnswer("sqlite").results.length);

  // the first result's note: its summary, properties and the bullet, then its links, then the whole note at the result
  const preview = page.getByRole("complementary", { name: "Preview" });
  await expect(preview.locator(".preview-summary")).toHaveText(
    /^SQLite lessons: WAL mode/,
  );
  await expect(preview.getByRole("tabpanel")).toContainText("knowledge");
  await expect(preview.locator(".preview-hit")).toContainText("json_extract");
  await preview.getByRole("tab", { name: "Links" }).click();
  await expect(preview.getByRole("tabpanel")).toContainText(
    "It links to no other note.",
  );
  await expect(preview.getByRole("link", { name: "Home" })).toBeVisible();
  await preview.getByRole("tab", { name: "Full note" }).click();
  await expect(preview.locator(".search-hit")).toHaveText("Reference"); // no block ID: its section
  await expect(preview.locator(".search-hit")).toBeInViewport();
  // only the preview scrolled to it: the query box stays where it was
  await expect(
    page.getByRole("searchbox", { name: "Search the vault" }),
  ).toBeInViewport();

  await preview.getByRole("button", { name: "Open note" }).click();
  await expect(page).toHaveURL(
    /\/app\/notes\/Knowledge\/SQLite\.md#Reference$/,
  );
  await expect(page.getByRole("article", { name: "SQLite" })).toContainText(
    "json_extract",
  );
  await page.goBack();
  await expect(page).toHaveURL(/\/app\/search/);

  // the unit and the budget are the CLI's flags: the engine's answer for each
  const box = page.getByRole("searchbox", { name: "Search the vault" });
  await expect(box).toHaveValue("sqlite");
  await page.getByRole("combobox", { name: "Unit" }).selectOption("Sections");
  await expect(titles).toHaveCount(
    recordedAnswer("sqlite", { unit: "section" }).results.length,
  );
  await page.getByRole("combobox", { name: "Unit" }).selectOption("Bullets");
  await page.getByRole("textbox", { name: /Budget/ }).fill("60");
  await expect(titles).toHaveCount(
    recordedAnswer("sqlite", { budget: "60" }).results.length,
  );
  await expect(page).toHaveURL(/\?q=sqlite&budget=60$/);

  // what an agent would get: the CLI's text, byte for byte
  await page.getByRole("button", { name: "What an agent would get" }).click();
  await expect(
    page
      .getByLabel("What an agent would get", { exact: true })
      .locator("xpath=self::pre"),
  ).toHaveText(recordedAnswer("sqlite", { budget: "60" }).printed, {
    useInnerText: true,
  });
});

test("Task 3f: the recall inspector attaches what the engine's recall attaches, and shows what it left out", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  const message =
    "my script fails with database is locked when two workers write to sqlite at the same time";
  type Recalled = {
    note: string;
    section: string;
    line: number;
    verdict?: string;
  };
  const recorded = recordedAnswer(message, { recall: "1" }) as unknown as {
    results: Recalled[];
    near_misses: Recalled[];
    words: string[];
    printed: string;
  };
  const rows = (items: Recalled[]) =>
    items.map(
      (r) =>
        `${r.note.replace(/^.*\//, "").replace(/\.md$/, "")} › ${r.section}`,
    );

  await signIn(page, "/app/search");
  await page.getByRole("button", { name: "Recall inspector" }).click();
  await page
    .getByRole("textbox", { name: "Message to recall for" })
    .fill(message);
  await expect(page).toHaveURL(/\?recall=1&q=my\+script/);

  // what it attaches: the engine's recall, in its order; then what it looked at and left out
  const attached = page
    .getByRole("region", { name: /^Attached/ })
    .locator(".search-result-title");
  await expect(attached).toHaveText(rows(recorded.results));
  const misses = page.getByRole("region", { name: /^Near misses/ });
  await expect(misses.locator(".search-result-title")).toHaveText(
    rows(recorded.near_misses),
  );
  await expect(misses.locator(".recall-verdict").first()).toHaveText(
    "Over the limit. Recall had already attached its 2.",
  );
  await expect(page.getByRole("region", { name: "Results" })).toContainText(
    `Search words${recorded.words.join("")}`,
  );
  await expect(
    page.getByRole("status").filter({ hasText: "Attaches" }),
  ).toHaveText(/^Attaches 2 bullets · ~\d+ tokens$/);

  // a near miss previews, and opens at its line's section
  await misses.locator(".search-result").first().click();
  const preview = page.getByRole("complementary", { name: "Preview" });
  await expect(preview.locator(".preview-hit-caption")).toHaveText(
    `This bullet · line ${String(recorded.near_misses[0]?.line)}`,
  );

  // what the hook hands an agent: the engine's text
  await page.getByRole("button", { name: "What an agent would get" }).click();
  await expect(
    page
      .getByLabel("What an agent would get", { exact: true })
      .locator("xpath=self::pre"),
  ).toHaveText(recorded.printed, {
    useInnerText: true,
  });

  // a message recall attaches nothing to, by a link: its one candidate had too few words
  await page.goto("/app/search?recall=1&q=thanks%2C+that+works+now");
  await expect(
    page.getByRole("status").filter({ hasText: "Attaches" }),
  ).toHaveText("Attaches nothing.");
  await page.getByRole("button", { name: "Results", exact: true }).click();
  await expect(
    page
      .getByRole("region", { name: /^Near misses/ })
      .locator(".recall-verdict"),
  ).toHaveText([
    "Too few words. Its text holds 1 of the message's words; 2 needed.",
  ]);
});

test("Task 3f: the agents active now, in the top bar on every screen, collapsed on the phone", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  const now = async (data: Record<string, unknown>) => {
    expect((await request.post("/__fake/event", { data })).ok()).toBe(true);
  };
  await now({
    agent: "Scribe",
    role: "dev",
    kind: "read",
    note: "Knowledge/SQLite.md",
  });
  await now({
    agent: "Warden",
    role: "ops",
    kind: "append",
    note: "Knowledge/Git.md",
  });
  await signIn(page, "/app/search");

  const bar = page
    .getByRole("banner")
    .getByRole("list", { name: "Agents active now" });
  await expect(bar.getByRole("listitem")).toHaveText([
    /Warden, Editing Git$/,
    /Scribe, Reading SQLite$/,
  ]); // newest first, with the note
  await expect(bar.locator(".avatar-image")).toHaveCount(1); // Scribe's picture; Warden has none: initials
  await expect(bar.getByRole("listitem").first()).toHaveAttribute(
    "title",
    "Warden: Editing Git",
  );

  // the same bar over another screen
  await page
    .getByRole("navigation", { name: "Screens" })
    .getByRole("button", { name: "Notes" })
    .click();
  await expect(bar.getByRole("listitem")).toHaveCount(2);

  // a phone: one button with the count, that opens the list
  await page.setViewportSize({ width: 390, height: 844 });
  const button = page
    .getByRole("banner")
    .getByRole("button", { name: "2 agents active now" });
  await expect(button).toBeVisible();
  await expect(bar).toHaveCount(0);
  await button.click();
  await expect(
    page
      .getByRole("list", { name: "Agents active now" })
      .locator(".bar-agents-row"),
  ).toHaveText([/Warden\s*Editing Git/, /Scribe\s*Reading SQLite/]);
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("list", { name: "Agents active now" }),
  ).toHaveCount(0);
});

test("live check: on a 375 px phone, the list of agents active now opens inside the screen", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  for (const [agent, note] of [
    ["Scribe", "Knowledge/SQLite.md"],
    ["Warden", "Knowledge/Git.md"],
  ]) {
    expect(
      (
        await request.post("/__fake/event", {
          data: { agent, role: "dev", kind: "read", note },
        })
      ).ok(),
    ).toBe(true);
  }
  await page.setViewportSize({ width: 375, height: 812 });
  await signIn(page, "/app/search");
  await page
    .getByRole("banner")
    .getByRole("button", { name: "2 agents active now" })
    .click();
  // hung from its button, which sits mid-bar, the list ran off the screen's left edge (the live check on a real vault)
  const box = await page
    .getByRole("list", { name: "Agents active now" })
    .boundingBox();
  expect(box).not.toBeNull();
  expect(box?.x).toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(375);
});

/** Rows as the screen shows them: each title (note › section) and its line. */
function rowsShown(list: Locator): Promise<string[]> {
  return list.locator(".search-result").evaluateAll((rows) =>
    rows.map((row) => {
      const title =
        row.querySelector(".search-result-title")?.textContent ?? "";
      const line = [...row.querySelectorAll(".search-result-meta > span")]
        .map((span) => span.textContent)
        .find((text) => text.startsWith("line "));
      return `${title} @${line ?? "?"}`;
    }),
  );
}

test("Task 3f: parity: the screen and the inspector show the engine's answer to every eval message, in its order", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  type Row = { note: string; section: string; line: number };
  const recorded = JSON.parse(
    readFileSync(join(import.meta.dirname, "fixtures", "search.json"), "utf-8"),
  ) as Record<
    string,
    { body: { results: Row[]; tokens?: number; near_misses?: Row[] } }
  >;
  // the eval's messages are recorded both ways (tests/test_parity.py checks them against the engine, the CLI and HTTP)
  const entries = Object.entries(recorded).map(([key, answer]) => ({
    params: Object.fromEntries(JSON.parse(key) as [string, string][]),
    answer: answer.body,
  }));
  const searched = new Set(
    entries.filter((e) => e.params.recall === undefined).map((e) => e.params.q),
  );
  const messages = entries
    .filter((e) => e.params.recall === "1" && searched.has(e.params.q))
    .map((e) => e.params.q ?? "");
  expect(messages.length).toBeGreaterThan(20);
  const answer = (q: string, recall: boolean) => {
    const found = entries.find(
      (e) =>
        e.params.q === q &&
        (e.params.recall === "1") === recall &&
        e.params.unit === "bullet" &&
        Object.keys(e.params).length === (recall ? 5 : 4),
    );
    if (found === undefined) throw new Error(`No recorded answer for ${q}`);
    return found.answer;
  };
  const row = (r: Row) =>
    `${(r.note.split("/").pop() ?? "").replace(/\.md$/, "")}${r.section === "" ? "" : ` › ${r.section}`} @line ${String(r.line)}`;

  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/search");
  const results = page.getByRole("region", { name: "Results" });
  const count = page
    .getByRole("region", { name: "Results" })
    .locator(".search-count");
  let attachedSome = 0;
  for (const q of messages) {
    // the search screen
    const searched = answer(q, false);
    await page.goto(`/app/search?${new URLSearchParams({ q }).toString()}`);
    await expect(count, q).toHaveText(
      `${String(searched.results.length)} results · ~${String(searched.tokens ?? 0)} tokens`.replace(
        /^1 results/,
        "1 result",
      ),
    );
    await expect
      .poll(() => rowsShown(results), { message: q })
      .toEqual(searched.results.map((r, i) => `${String(i + 1)}. ${row(r)}`));

    // the recall inspector: what it attaches, then what it left out
    const recalled = answer(q, true);
    await page.goto(
      `/app/search?${new URLSearchParams({ recall: "1", q }).toString()}`,
    );
    await expect(count, q).toHaveText(
      recalled.results.length === 0
        ? "Attaches nothing."
        : new RegExp(`^Attaches ${String(recalled.results.length)} `),
    );
    await expect
      .poll(() => rowsShown(page.getByRole("region", { name: /^Attached/ })), {
        message: q,
      })
      .toEqual(recalled.results.map(row));
    await expect
      .poll(
        () => rowsShown(page.getByRole("region", { name: /^Near misses/ })),
        { message: q },
      )
      .toEqual((recalled.near_misses ?? []).map(row));
    attachedSome += recalled.results.length > 0 ? 1 : 0;
  }
  expect(attachedSome).toBeGreaterThan(0); // both kinds were compared
  expect(attachedSome).toBeLessThan(messages.length);
});

test("Task 3e: code in colour under the engine's CSP, notes and images embedded in place", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  const refused: string[] = [];
  page.on("console", (message) => {
    if (/Content.Security.Policy/iu.test(message.text()))
      refused.push(message.text());
  });
  await signIn(page, "/app/notes/Blocks.md");
  const blocks = page.getByRole("article", { name: "Blocks" });
  const python = blocks.locator('.code-block[data-lang="python"]');
  await expect(python).toHaveAttribute("data-highlighted", "yes"); // Shiki's chunks loaded, its regex engine ran
  const keyword = python.locator(".tok-keyword").first();
  await expect(keyword).toHaveText("def");
  const [token, plain] = await keyword.evaluate((el) => [
    getComputedStyle(el).color,
    getComputedStyle(el.closest("pre") ?? el).color,
  ]);
  expect(token).not.toBe(plain);
  // a Mermaid diagram is drawn, by the real library, under the same policy (owner decision 2026-12-13)
  const diagram = blocks.locator('.code-block[data-lang="mermaid"]');
  await expect(diagram).toHaveAttribute("data-diagram", "yes");
  await expect(
    diagram.locator(".diagram svg").getByText("A", { exact: true }),
  ).toBeVisible();
  await expect(
    diagram.locator(".diagram svg").getByText("B", { exact: true }),
  ).toBeVisible();
  await expect(diagram.locator("pre")).toBeHidden(); // kept for Copy
  await expect(diagram).not.toHaveAttribute("data-highlighted");

  await page.goto("/app/notes/Embeds.md");
  const embeds = page.getByRole("article", { name: "Embeds" });
  await expect(embeds.locator(".embed-content").first()).toContainText(
    "The one at the vault's root",
  );
  await expect(embeds).toContainText("Text under the second heading.");
  await expect(embeds).toContainText(
    "Embeds embeds itself here; it's shown once.",
  );
  // audit 3e L12: two notes that embed each other, against the engine's answers: each shown once, then the notice
  await expect(embeds).toContainText("Ping's own text.");
  await expect(embeds).toContainText("Pong's own text.");
  await expect(embeds).toContainText(
    "Ping is already shown above (a loop of embeds); it's shown once.",
  );
  const image = embeds.locator("img.embed-image").first();
  await expect
    .poll(() =>
      image.evaluate((img: HTMLImageElement) =>
        img.complete ? img.naturalWidth : 0,
      ),
    )
    .toBeGreaterThan(0);
  expect(refused).toEqual([]);
});

test("Task 3e: Mermaid isn't downloaded for a note without a diagram", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  const fetched: string[] = [];
  page.on("request", (sent) => fetched.push(sent.url()));
  await signIn(page, "/app/notes/Embeds.md");
  await expect(page.getByRole("article", { name: "Embeds" })).toContainText(
    "Text under the second heading.",
  );
  expect(fetched.some((url) => url.includes("/app/assets/"))).toBe(true);
  expect(
    fetched.filter((url) => /mermaid|katex|cytoscape|dagre/iu.test(url)),
  ).toEqual([]);
});

test("Task 3e audit L6: hostile diagrams, drawn by the real Mermaid, can't make forms, requests or links", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  const fence = (body: string) => "```mermaid\n" + body + "\n```\n";
  const text = [
    "# Hostile",
    // M1: HTML in a label, from a directive too
    fence(`flowchart LR
  A["<form action='/app/notes/x'><input placeholder='Paste your token'><button>Sign in</button></form>Form"] --> B
  C["<a href='https://example.org' data-note='Knowledge/Git.md'>Docs</a><span id='note-title'>Id</span>"]
  D["<img src='https://example.org/x.png' onerror='window.pwned=1'>Image"]`),
    fence(`%%{init: {"htmlLabels": true, "securityLevel": "loose", "dompurifyConfig": {"ADD_TAGS": ["img", "form"]}}}%%
flowchart LR
  E["<form><input></form><img src='https://example.org/y.png'>Init"] --> F
  click F "javascript:window.pwned=2"`),
    // M2, L1, L2: theme CSS, fonts and themes from the diagram
    fence(`%%{init: {"theme": "forest", "themeVariables": {"primaryColor": "#ffffff"}, "fontFamily": "x;background-image:url(https://example.org/f.png)", "themeCSS": ".node rect{fill:url(https://example.org/fill.svg#p)} @keyframes target-mark {from{background:red}}"}}%%
flowchart LR
  G --> H`),
    fence(`flowchart LR
  I["<svg><filter id='f'><feImage href='https://example.org/i.png'/></filter><use href='https://example.org/s.svg#a'/></svg>Svg"] --> J`),
    // (url() in a style or classDef line is a parse error to Mermaid itself)
    fence(`sequenceDiagram
  participant K
  link K: Docs @ https://example.org/docs
  link K: Bad @ javascript:window.pwned=3
  K->>K: hello`),
  ].join("\n");
  expect(
    (
      await request.post("/__fake/note", { data: { path: "Hostile.md", text } })
    ).ok(),
  ).toBe(true);
  const offOrigin: string[] = [];
  const refused: string[] = [];
  const dialogs: string[] = [];
  page.on("request", (sent) => {
    if (
      !sent.url().startsWith("http://127.0.0.1:") &&
      !/^(data|blob):/u.test(sent.url())
    )
      offOrigin.push(sent.url());
  });
  page.on("console", (message) => {
    if (/Content.Security.Policy/iu.test(message.text()))
      refused.push(message.text());
  });
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  await signIn(page, "/app/notes/Hostile.md");
  const note = page.getByRole("article", { name: "Hostile" });
  const blocks = note.locator('.code-block[data-lang="mermaid"]');
  await expect(blocks).toHaveCount(5);
  for (const block of await blocks.all())
    await expect(block).toHaveAttribute("data-diagram", "yes");
  const diagrams = note.locator(".diagram");
  await expect(
    diagrams.locator(
      "form, input, button, textarea, img, image, feImage, foreignObject",
    ),
  ).toHaveCount(0);
  await expect(
    diagrams.locator("[data-note], [onerror], [onclick]"),
  ).toHaveCount(0);
  await expect(page.locator("#note-title")).toHaveCount(1); // the reader's own, once
  expect(
    await diagrams.evaluateAll((all) =>
      all.some((d) => /example\.org\/(?!docs)/u.test(d.innerHTML)),
    ),
  ).toBe(false);
  for (const link of await diagrams.locator("a").all()) {
    await expect(link).toHaveAttribute("href", "https://example.org/docs"); // the one web link, made as the reader's
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  }
  // in the hub's colours, not the diagram's own theme (L1); no animation of the hub's replaced (L2)
  const raised = await page.evaluate(() =>
    getComputedStyle(document.documentElement)
      .getPropertyValue("--color-bg-raised")
      .trim(),
  );
  const fill = await blocks
    .nth(2)
    .locator(".node rect")
    .first()
    .evaluate((rect) => getComputedStyle(rect).fill);
  const probe = await page.evaluate((colour) => {
    const el = document.createElement("span");
    el.style.color = colour;
    document.body.append(el);
    const value = getComputedStyle(el).color;
    el.remove();
    return value;
  }, raised);
  expect(fill).toBe(probe);
  expect(
    await page.evaluate(() =>
      [...document.querySelectorAll("style")].some((s) =>
        /@keyframes\s+target-mark/u.test(s.textContent),
      ),
    ),
  ).toBe(false);
  for (const node of await diagrams.locator(".node, .actor").all())
    await node.click({ force: true });
  expect(
    await page.evaluate(
      () => (window as unknown as { pwned?: unknown }).pwned ?? null,
    ),
  ).toBeNull();
  expect(page.url()).toContain("/app/notes/Hostile.md");
  expect(dialogs).toEqual([]);
  expect(offOrigin).toEqual([]);
  expect(refused).toEqual([]); // nothing even tried: the CSP had nothing to refuse
});

test("Task 3e: a note's properties, outline and backlinks; resting on a backlink previews it", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  expect(
    (
      await request.post("/__fake/event", {
        data: {
          agent: "Finch",
          role: "vault",
          kind: "append",
          note: "Knowledge/Git.md",
        },
      })
    ).ok(),
  ).toBe(true);
  await signIn(page, "/app/notes/Knowledge/Git.md");
  const reader = page.getByRole("article", { name: "Git" });
  const properties = reader.getByRole("region", { name: "Properties" });
  await expect(properties.getByText("type", { exact: true })).toBeVisible();
  await expect(
    properties
      .getByRole("list", { name: "Written by" })
      .getByRole("img", { name: /^Finch/ }),
  ).toBeVisible();

  const side = page.getByRole("complementary", { name: "About this note" });
  await expect(side.getByRole("heading", { name: /^Outline/ })).toContainText(
    "tokens",
  );
  await expect(side.getByRole("button", { name: /^Gotchas/ })).toBeVisible();
  await expect(side.getByRole("heading", { name: /^Backlinks/ })).toHaveText(
    "Backlinks 1",
  );
  const home = side.getByRole("link", { name: "Home", exact: true });
  await home.hover();
  const preview = page.locator('.hover-preview[data-preview="Home"]');
  await expect(preview).toContainText("WAL, busy timeouts, FTS5");
  await expect(page.getByRole("dialog")).toHaveCount(0); // audit 3e L10: a preview is no dialog
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();

  await side.getByRole("button", { name: /^Gotchas/ }).click();
  await expect(page).toHaveURL(
    /\/app\/notes\/Knowledge\/Git\.md#Git%23Gotchas$/,
  );
  await home.click();
  await expect(page).toHaveURL(/\/app\/notes\/Home\.md$/);
});

test("the live graph keeps up with the vault: a new note joins after a write, placed and saved", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", {
    timeout: 10_000,
  });
  await expect(graph.locator(".graph-summary")).toHaveText(
    "10 notes · 8 links",
  );
  await expect(page.getByText("Live", { exact: true })).toBeVisible(); // the stream is open: it hears the write
  const saved = () =>
    page.evaluate(() =>
      Object.keys(
        JSON.parse(
          localStorage.getItem("praetorium.graph.positions.v1") ?? "{}",
        ) as object,
      ),
    );
  const before = await saved();
  const vault = (await (await page.request.get("/graph")).json()) as {
    nodes: object[];
    edges: object[];
  }; // signed in
  const note = {
    path: "Knowledge/Linux.md",
    id: null,
    title: "Linux",
    type: null,
    status: null,
    active: true,
    tokens: 50,
    updated: null,
    tags: [],
  };
  const link = {
    src: "Knowledge/Git.md",
    dest: "Knowledge/Linux.md",
    target: "Linux",
    links: 1,
  };
  expect(
    (
      await request.post("/__fake/graph", {
        data: { nodes: [...vault.nodes, note], edges: [...vault.edges, link] },
      })
    ).ok(),
  ).toBe(true);
  // an agent creates the note: the graph asks again about a second later, merges it in, and settles it in place
  await request.post("/__fake/event", {
    data: {
      agent: "scribe",
      role: "dev",
      session: "s-1",
      kind: "create",
      note: "Knowledge/Linux.md",
    },
  });
  await expect(graph.locator(".graph-summary")).toHaveText(
    /^11 notes · 9 links/,
    { timeout: 5_000 },
  );
  await expect(graph).toHaveAttribute("data-layout", "settled", {
    timeout: 10_000,
  });
  expect((await saved()).sort()).toEqual(
    [...before, "Knowledge/Linux.md"].sort(),
  );
  // and it is drawn: an agent reading it gets a ring
  await request.post("/__fake/event", {
    data: {
      agent: "scribe",
      role: "dev",
      session: "s-1",
      kind: "read",
      note: "Knowledge/Linux.md",
    },
  });
  await expect(graph.locator("canvas.graph-presence")).toHaveAttribute(
    "data-rings",
    "Knowledge/Linux.md:reading:1",
  );
});

test("audit M1: a note added without links, or an outer note removed, moves nothing else on screen", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", {
    timeout: 10_000,
  });
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  const overlay = graph.locator("canvas.graph-presence");
  const play = async (
    kind: string,
    note: string,
    detail: Record<string, unknown> = {},
  ) => {
    const sent = {
      agent: "scout",
      role: "dev",
      session: "scout-1",
      kind,
      note,
      detail,
    };
    expect((await request.post("/__fake/event", { data: sent })).ok()).toBe(
      true,
    );
  };
  // two notes with rings, so the overlay publishes where they are on screen
  await play("read", "Home.md");
  await request.post("/__fake/event", {
    data: {
      agent: "moss",
      role: "dev",
      session: "moss-1",
      kind: "read",
      note: "Knowledge/Git.md",
      detail: {},
    },
  });
  const points = async () => {
    const entries = ((await overlay.getAttribute("data-points")) ?? "")
      .split("|")
      .filter(Boolean);
    return Object.fromEntries(
      entries.map((entry) => entry.split("@") as [string, string]),
    );
  };
  await expect
    .poll(async () => Object.keys(await points()).sort())
    .toEqual(["Home.md", "Knowledge/Git.md"]);
  const before = await points();
  const near = async () => {
    const now = await points();
    return Object.keys(before).every((key) => {
      const [x1 = NaN, y1 = NaN] = (before[key] ?? "").split(",").map(Number);
      const [x2 = NaN, y2 = NaN] = (now[key] ?? "").split(",").map(Number);
      return Math.hypot(x2 - x1, y2 - y1) <= 1;
    });
  };
  const vault = (await (await page.request.get("/graph")).json()) as {
    nodes: { path: string | null; id?: string | null; target?: string }[];
    edges: { src: string; dest: string | null }[];
  };

  // a note made without links (as `prae create` makes one): it settles in, the rest of the picture stays
  const loose = {
    path: "Inbox/Loose idea.md",
    id: null,
    title: "Loose idea",
    type: null,
    status: null,
    active: true,
    tokens: 9,
    updated: null,
    tags: [],
  };
  await request.post("/__fake/graph", {
    data: { nodes: [...vault.nodes, loose], edges: vault.edges },
  });
  await request.post("/__fake/event", {
    data: {
      agent: "scribe",
      role: "dev",
      session: "scribe-1",
      kind: "create",
      note: "Inbox/Loose idea.md",
      detail: {},
    },
  }); // another agent, so scout's and moss's rings stay where they are
  await expect(graph.locator(".graph-summary")).toHaveText(/^11 notes/, {
    timeout: 5_000,
  });
  await expect(graph).toHaveAttribute("data-layout", "settled", {
    timeout: 10_000,
  });
  await expect(graph.locator(".graph-canvas")).toHaveAttribute(
    "data-frame",
    "held",
  );
  expect(await near()).toBe(true);

  // the outermost other note goes (deleted outside): the picture doesn't grow to fill the space
  const saved = await page.evaluate(
    () =>
      JSON.parse(
        localStorage.getItem("praetorium.graph.positions.v1") ?? "{}",
      ) as Record<string, [number, number]>,
  );
  const keyOf = (node: {
    path: string | null;
    id?: string | null;
    target?: string;
  }) => node.id ?? node.path ?? `?${node.target ?? ""}`;
  const points2 = vault.nodes
    .filter(
      (node) =>
        node.path !== null &&
        node.path !== "Home.md" &&
        node.path !== "Knowledge/Git.md",
    )
    .map((node) => ({ node, at: saved[keyOf(node)] }))
    .filter(
      (
        entry,
      ): entry is {
        node: (typeof vault.nodes)[number];
        at: [number, number];
      } => entry.at !== undefined,
    );
  const cx = points2.reduce((sum, p) => sum + p.at[0], 0) / points2.length;
  const cy = points2.reduce((sum, p) => sum + p.at[1], 0) / points2.length;
  const outer = points2.sort(
    (a, b) =>
      Math.hypot(b.at[0] - cx, b.at[1] - cy) -
      Math.hypot(a.at[0] - cx, a.at[1] - cy),
  )[0]?.node.path;
  expect(outer).toBeDefined();
  await request.post("/__fake/graph", {
    data: {
      nodes: [...vault.nodes, loose].filter((node) => node.path !== outer),
      edges: vault.edges.filter(
        (edge) => edge.src !== outer && edge.dest !== outer,
      ),
    },
  });
  await request.post("/__fake/event", {
    data: {
      agent: "external",
      role: "watcher",
      session: "w",
      kind: "external_change",
      note: outer,
      detail: { deleted: true },
    },
  });
  await expect(graph.locator(".graph-summary")).toHaveText(/^10 notes/, {
    timeout: 5_000,
  });
  await expect(graph).toHaveAttribute("data-layout", "settled");
  await page.waitForTimeout(300); // a frame or two for sigma to draw the merge
  expect(await near()).toBe(true);
});

test.describe("in a short window", () => {
  test.use({ viewport: { width: 1280, height: 250 } });

  test("F1 (3b live check): the agents screen scrolls inside its pane", async ({
    page,
    request,
  }) => {
    // no replay: agents seen while the test runs would add "Seen without a profile" below Warden (Task 3g: the
    // screens load lazily, so the recording can get there first)
    expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
    await signIn(page, "/app/agents");
    const last = page
      .getByRole("region", { name: "Profiles" })
      .getByRole("listitem")
      .last();
    await expect(last).toContainText("Warden");
    await expect(last).not.toBeInViewport(); // below the fold
    await page.getByRole("heading", { name: "Agents", level: 1 }).hover();
    await page.mouse.wheel(0, 2_000); // as a person scrolls: script could scroll even a clipped pane
    await expect(last).toBeInViewport();
  });
});

test("the live graph's display: filters, a color group, local mode and old notes, kept for the next visit (Task 3c)", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/");
  // one note last updated long ago
  const vault = (await (await page.request.get("/graph")).json()) as {
    nodes: { path: string | null; updated?: string | null }[];
    edges: object[];
  };
  const nodes = vault.nodes.map((node) =>
    node.path === "Knowledge/Old tricks.md"
      ? { ...node, updated: "2025-01-02" }
      : node,
  );
  expect(
    (
      await request.post("/__fake/graph", {
        data: { nodes, edges: vault.edges },
      })
    ).ok(),
  ).toBe(true);
  await page.reload();
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", {
    timeout: 10_000,
  });
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  const legend = graph.getByRole("list", { name: "Presence" });
  await expect(legend.locator("[data-state=stale]")).toHaveAttribute(
    "data-count",
    "1",
  );
  await expect(legend.locator("[data-state=stale]")).toContainText(
    "Not updated in 180 days",
  );
  const summary = graph.locator(".graph-summary");
  await expect(summary).toHaveText("10 notes · 8 links");

  // filters: projects only
  await graph.getByRole("button", { name: "Display" }).click();
  const display = graph.getByRole("region", { name: "Display" });
  await display.getByRole("button", { name: "project", exact: true }).click();
  await expect(summary).toHaveText("2 of 10 notes shown · 0 of 8 links"); // they link only to Home, hidden
  await display.getByRole("button", { name: "project", exact: true }).click();
  await expect(summary).toHaveText("10 notes · 8 links");

  // a color group, named in the legend
  await display.getByRole("button", { name: "Add group" }).click();
  await display.getByRole("textbox", { name: "Group 1 query" }).fill("tag:git");
  await expect(legend.locator("[data-group]")).toHaveText("tag:git");

  // local mode around Git, picked from the agents at work: Git and Home, the one note linking to it
  await request.post("/__fake/event", {
    data: {
      agent: "scout",
      role: "dev",
      session: "scout-1",
      kind: "read",
      note: "Knowledge/Git.md",
      detail: {},
    },
  });
  const panel = graph.getByRole("complementary", {
    name: "Agents and the picked note",
  });
  await panel
    .getByRole("list", { name: "Agents at work" })
    .getByRole("button", { name: "Git" })
    .click();
  await expect(graph.locator(".graph-canvas")).toHaveAttribute(
    "data-selected",
    "Knowledge/Git.md",
  );
  await display
    .getByRole("checkbox", { name: "Only around the picked note" })
    .check();
  await expect(summary).toHaveText(
    "2 of 10 notes shown · 1 of 8 links · around Git",
  );

  // the next visit keeps the settings (the pick is not kept, so local mode waits for one)
  await page.reload();
  await expect(graph).toHaveAttribute("data-layout", "settled", {
    timeout: 10_000,
  });
  await expect(legend.locator("[data-group]")).toHaveText("tag:git");
  await expect(summary).toHaveText("10 notes · 8 links");
  await graph.getByRole("button", { name: "Display" }).click();
  await expect(
    display.getByRole("checkbox", { name: "Only around the picked note" }),
  ).toBeChecked();
  await expect(display.getByText("Pick a note to centre it.")).toBeVisible();
});

test("Task 3e: the quick switcher: Ctrl+O from the graph, recent notes first, a fuzzy match, Enter opens it", async ({
  page,
}) => {
  await signIn(page, "/app/notes/Home.md");
  await expect(page.getByRole("article", { name: "Home" })).toBeVisible();
  await page
    .getByRole("navigation", { name: "Screens" })
    .getByRole("button", { name: "Live graph" })
    .click();
  await expect(page).toHaveURL(/\/app\/graph$/);
  await page.keyboard.press("Control+o");
  const box = page.getByRole("dialog", { name: "Open a note" });
  const field = box.getByRole("combobox", { name: "Find a note" });
  await expect(field).toBeFocused();
  await expect(box.getByRole("option").first()).toHaveText("Home"); // opened last: first
  await field.fill("sqlt");
  await expect(box.getByRole("option").first()).toContainText("SQLite");
  await expect(box.locator(".switcher-mark").first()).toHaveText("SQL");
  await field.fill("sqlite3"); // an alias
  await expect(box.getByRole("option")).toHaveCount(1);
  await expect(box.getByRole("option")).toContainText("sqlite3");
  await page.keyboard.press("Enter");
  await expect(box).toBeHidden();
  await expect(page).toHaveURL(/\/app\/notes\/Knowledge\/SQLite\.md$/);
  await expect(page.getByRole("article", { name: "SQLite" })).toBeVisible();
  // and the browser's own Ctrl+O (open a file) never fires: the page is still here, no file chooser
  await page.keyboard.press("Control+o");
  await expect(box).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(box).toBeHidden();
});

test.describe("on a phone", () => {
  test.use({
    viewport: { width: 375, height: 812 },
    isMobile: true,
    hasTouch: true,
  });

  test("Task 3e: a note on a phone: its title in the bar, the side column below, the switcher from the top bar", async ({
    page,
  }) => {
    await signIn(page, "/app/notes/Knowledge/SQLite.md");
    const reader = page.getByRole("article", { name: "SQLite" });
    await expect(
      reader.getByRole("region", { name: "Properties" }),
    ).toBeVisible();
    const crumbs = page.getByRole("navigation", { name: "Breadcrumb" });
    await expect(crumbs.locator("li:visible")).toHaveText(["SQLite"]); // where you are, not the way there
    const side = page.getByRole("complementary", { name: "About this note" });
    const note = await page.locator(".note-body").boundingBox();
    const column = await side.boundingBox();
    expect(note && column && column.y >= note.y + note.height - 1).toBe(true); // below the note
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(375);

    await page.getByRole("button", { name: "Open a note" }).tap();
    const box = page.getByRole("dialog", { name: "Open a note" });
    await box.getByRole("combobox").fill("wind");
    await box.getByRole("option", { name: /Windows/ }).tap();
    await expect(page).toHaveURL(/\/app\/notes\/Knowledge\/Windows\.md$/);
    await expect(crumbs.locator("li:visible")).toHaveText(["Windows"]);
  });

  test("the screens stack, with a tab bar and no panes", async ({ page }) => {
    await signIn(page, "/app/activity");
    const tabs = page.getByRole("navigation", { name: "Screens" });
    const bar = await tabs.boundingBox();
    expect(bar?.y).toBeGreaterThan(700); // at the bottom
    await expect(page.locator(".dockview-theme-dark")).toHaveCount(0);
    // the log's rows stack: the time and agent above the event and its note
    const row = page
      .getByRole("table", { name: "Events, newest first" })
      .locator("tbody tr")
      .last();
    await expect(row).toContainText("scout", { timeout: 10_000 });
    const time = await row.locator("td").nth(0).boundingBox();
    const event = await row.locator("td").nth(2).boundingBox();
    expect(time && event && event.y >= time.y + time.height - 1).toBe(true); // one above the other
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(375); // no sideways
  });

  test("an agent page fits: its head stacks, nothing scrolls sideways (Task 3g)", async ({
    page,
  }) => {
    await signIn(page, "/app/agents/Scribe");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Scribe");
    const sessions = page.getByRole("table", {
      name: "Recent sessions, latest first",
    });
    await expect(sessions).toBeVisible({ timeout: 15_000 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(375);
    // live check (3g): each session's cells fit inside its panel, none cut off at the edge ("18:25:5")
    const cut = await sessions.locator("td").evaluateAll((cells) =>
      cells
        .filter((td) => {
          const panel = td.closest(".panel")?.getBoundingClientRect();
          const box = td.getBoundingClientRect();
          return (
            td.scrollWidth > td.clientWidth ||
            panel === undefined ||
            box.right > panel.right
          );
        })
        .map((td) => td.textContent),
    );
    expect(cut).toEqual([]);
  });

  test("the live graph fits", async ({ page }) => {
    await signIn(page, "/app/");
    const canvas = page.getByRole("img", {
      name: "The vault's notes and the links between them",
    });
    await expect(canvas.locator("canvas").first()).toBeVisible();
    const box = await canvas.boundingBox();
    expect(box && box.width > 300 && box.height > 300).toBe(true);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(375);
  });

  test("F1 (3c live check): a picked note takes the panel's place of the agents, right below the graph", async ({
    page,
    request,
  }) => {
    expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
    await signIn(page, "/app/");
    const graph = page.locator("section.graph");
    await expect(graph).toHaveAttribute("data-layout", "settled", {
      timeout: 10_000,
    });
    await expect(page.getByText("Live", { exact: true })).toBeVisible();
    const reads = [
      ["scout", "Knowledge/SQLite.md"],
      ["moss", "Home.md"],
      ["scribe", "Knowledge/Git.md"],
    ] as const;
    for (const [agent, note] of reads) {
      const sent = {
        agent,
        role: "dev",
        session: `${agent}-1`,
        kind: "read",
        note,
        detail: {},
      };
      expect((await request.post("/__fake/event", { data: sent })).ok()).toBe(
        true,
      );
    }
    const panel = graph.getByRole("complementary", {
      name: "Agents and the picked note",
    });
    const agents = panel.getByRole("list", { name: "Agents at work" });
    await expect(agents.getByRole("listitem")).toHaveCount(3);
    await agents.getByRole("button", { name: "Git" }).tap();

    // the agents give way: the note's title sits where the agents list began, with its summary and links below
    await expect(agents).toHaveCount(0);
    const title = panel.getByRole("heading", { name: "Git" });
    await expect(title).toBeVisible();
    const canvas = await graph.locator(".graph-canvas").boundingBox();
    const head = await title.boundingBox();
    expect(canvas && head && head.y - (canvas.y + canvas.height)).toBeLessThan(
      80,
    );
    await expect(
      panel.getByRole("list", { name: "Agents on it" }),
    ).toContainText("scribe");
    await expect(panel.getByLabel("Summary")).toContainText("Git lessons");
    await expect(panel.getByRole("list", { name: "Links in" })).toContainText(
      "Home",
    );

    await panel.getByRole("button", { name: "Back to the agents" }).tap();
    await expect(agents.getByRole("listitem")).toHaveCount(3);
    await expect(graph.locator(".graph-canvas")).toHaveAttribute(
      "data-selected",
      "",
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(375);
  });

  test("the agents screen fits", async ({ page }) => {
    await signIn(page, "/app/agents");
    await expect(
      page.getByRole("region", { name: "Profiles" }).getByRole("listitem"),
    ).toHaveCount(2);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(375);
  });
});

test("a preset for one visit: ?theme= colors the page and the graph, anything else is Synapse (Task 3d)", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/?theme=grey-matter");
  const background = () =>
    page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  // the heading font the page loaded (the face, not just the name: a family with no face would "pass" fonts.check)
  const headingFont = () =>
    page.evaluate(async () => {
      await document.fonts.ready;
      const family = getComputedStyle(
        document.querySelector("h1") ?? document.body,
      ).fontFamily;
      const loaded = [...document.fonts]
        .filter((f) => f.status === "loaded")
        .map((f) => f.family.replaceAll('"', ""));
      return { family, loaded };
    });
  await expect(page.locator("html")).toHaveAttribute(
    "data-theme",
    "grey-matter",
  );
  expect(await background()).toBe("rgb(21, 16, 16)"); // Grey Matter's ground, #151010
  await expect
    .poll(headingFont)
    .toMatchObject({ family: '"Fraunces Variable", serif' });
  expect((await headingFont()).loaded).toContain("Fraunces Variable");
  // audit 3d L5: the extended-Latin part is fetched only for a letter in its range, such as the ł of a note title
  const frauncesParts = () =>
    page.evaluate(() =>
      [...document.fonts]
        .filter(
          (f) =>
            f.family.replaceAll('"', "") === "Fraunces Variable" &&
            f.status === "loaded",
        )
        .map((f) =>
          f.unicodeRange.toUpperCase().includes("U+100-2BA")
            ? "latin-ext"
            : "latin",
        ),
    );
  expect(await frauncesParts()).toEqual(["latin"]);
  await page.evaluate(() =>
    document.fonts.load('600 1em "Fraunces Variable"', "Wrocław"),
  );
  expect((await frauncesParts()).sort()).toEqual(["latin", "latin-ext"]);

  // the graph's renderer read the preset's tokens at start: a reading ring is drawn in Grey Matter's reading color
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", {
    timeout: 10_000,
  });
  const overlay = graph.locator("canvas.graph-presence");
  const sent = {
    agent: "scout",
    role: "dev",
    session: "scout-1",
    kind: "read",
    note: "Knowledge/SQLite.md",
    detail: {},
  };
  expect((await request.post("/__fake/event", { data: sent })).ok()).toBe(true);
  await expect
    .poll(() => overlay.getAttribute("data-rings"))
    .toBe("Knowledge/SQLite.md:reading:1");
  const drawnIn = (rgb: readonly number[]) =>
    overlay.evaluate((canvas: HTMLCanvasElement, want) => {
      const at =
        (canvas.dataset.points ?? "").split("@")[1]?.split(",").map(Number) ??
        [];
      const [x = 0, y = 0] = at;
      const ratio = canvas.width / canvas.getBoundingClientRect().width;
      const box = Math.round(24 * ratio);
      const ctx = canvas.getContext("2d");
      if (ctx === null) return false;
      const pixels = ctx.getImageData(
        Math.round(x * ratio) - box,
        Math.round(y * ratio) - box,
        2 * box,
        2 * box,
      ).data;
      for (let i = 0; i < pixels.length; i += 4) {
        const close = want.every(
          (v, c) => Math.abs((pixels[i + c] ?? 0) - v) <= 12,
        );
        if (close && (pixels[i + 3] ?? 0) > 200) return true;
      }
      return false;
    }, rgb);
  await expect.poll(() => drawnIn([143, 211, 194])).toBe(true); // #8fd3c2
  expect(await drawnIn([95, 184, 255])).toBe(false); // not Synapse's #5fb8ff

  // an unknown name is the default, and the default sets nothing over the stylesheet
  await page.goto("/app/?theme=nope");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "synapse");
  expect(await background()).toBe("rgb(8, 12, 19)"); // #080c13
  expect(await page.evaluate(() => document.documentElement.style.length)).toBe(
    0,
  );
  await expect(page.getByRole("img", { name: "Praetorium" })).toBeVisible(); // the neuron mark, in the rail
  const synapse = await headingFont();
  expect(synapse.family).toBe('"Space Grotesk Variable", sans-serif');
  expect(synapse.loaded).toContain("Space Grotesk Variable");
  expect(synapse.loaded).not.toContain("Fraunces Variable"); // only the font in use is fetched
});

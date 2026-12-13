// Smoke tests: the built UI in a real browser, against the fake engine replaying a recorded event stream.
import { expect, type Page, test } from "@playwright/test";
import { FAKE_PORT, FAKE_TOKEN, FAKE_VAULT } from "./constants.ts";

// Anything the engine's Content-Security-Policy blocks fails the test: the browser reports it on the console (L4).
const blocked: string[] = [];

test.beforeEach(async ({ request, page }) => {
  const reset = await request.post("/__fake/reset");
  expect(reset.ok()).toBe(true);
  blocked.length = 0;
  page.on("console", (message) => {
    if (message.type() === "error" && /Content Security Policy/i.test(message.text())) blocked.push(message.text());
  });
});

test.afterEach(() => {
  expect(blocked).toEqual([]);
});

async function signIn(page: Page, path = "/app/"): Promise<void> {
  await page.goto(path);
  await page.getByLabel("Token").fill(FAKE_TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText(FAKE_VAULT);
}

test("sign in: a wrong token is refused, the right one opens the shell", async ({ page }) => {
  const served = await page.goto("/app/");
  expect(served?.headers()["content-security-policy"]).toContain("script-src 'self'"); // the engine's policy applies
  await page.goto("/");
  await expect(page).toHaveURL(/\/app\/$/);
  await page.getByLabel("Token").fill("prae_wrong");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toHaveText("That token isn't valid.");

  await page.getByLabel("Token").fill(FAKE_TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText(FAKE_VAULT);
  await expect(page.getByText("Engine 0.0.0-fake")).toBeVisible();
  const cookies = await page.context().cookies();
  expect(cookies.find((c) => c.name === `praetorium_session_${String(FAKE_PORT)}`)).toMatchObject({ httpOnly: true, sameSite: "Strict" });
  expect(await page.evaluate(() => document.cookie)).toBe(""); // page scripts can't read it
});

test("events appear as the agents work, with their presence", async ({ page }) => {
  await signIn(page, "/app/activity");
  await expect(page.getByTitle("The live event stream")).toHaveText("Live");
  const feed = page.getByRole("list", { name: "Events, newest first" });
  await expect(feed.getByRole("listitem").first()).toContainText("scout");
  // the recording: scribe leases Git's Gotchas, keeper's append waits behind it, then goes in on the release
  const agents = page.getByRole("region", { name: "Agents now" });
  await expect(agents.getByRole("listitem").filter({ hasText: "keeper" })).toContainText("waiting", { timeout: 10_000 });
  await expect(agents.getByRole("listitem").filter({ hasText: "keeper" })).toContainText("editing", { timeout: 10_000 });
  await expect(feed.getByRole("listitem").filter({ hasText: "append" })).toHaveCount(2, { timeout: 10_000 });
  await expect(feed.getByRole("listitem")).toHaveCount(14, { timeout: 10_000 }); // each event once
});

test("a reload keeps the session, the screen and the panes", async ({ page }) => {
  await signIn(page);
  const rail = page.getByRole("navigation", { name: "Screens" });
  await rail.getByRole("button", { name: "Activity" }).click();
  await expect(page).toHaveURL(/\/app\/activity$/);
  await page.reload();
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText("Activity log");
  await expect(page.getByLabel("Token")).toHaveCount(0);
  await expect(page.locator(".dv-tab", { hasText: "Live graph" })).toBeVisible(); // the first pane is still open
  await expect(page.locator(".dv-tab", { hasText: "Activity log" })).toBeVisible();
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

test("a session ended elsewhere brings the sign-in screen back through the stream", async ({ page, context }) => {
  await signIn(page, "/app/activity");
  await expect(page.getByTitle("The live event stream")).toHaveText("Live");
  const other = await context.newPage(); // same cookie: signing out there ends this page's session too
  await other.goto("/app/favicon.svg");
  await other.evaluate(() => fetch("/session", { method: "DELETE" }));
  // at once (audit L3): the page asks for its session when the stream drops, not after the browser's 2 s retry
  await expect(page.getByLabel("Token")).toBeVisible({ timeout: 1_500 });
});

test("L1: closing the last pane, then picking its screen in the rail, opens it again", async ({ page }) => {
  await signIn(page, "/app/");
  const tab = page.locator(".dv-tab", { hasText: "Live graph" });
  await expect(tab).toBeVisible();
  await tab.hover();
  await tab.locator(".dv-default-tab-action").click();
  await expect(page.getByText("Pick a screen in the rail.")).toBeVisible();
  await page.getByRole("navigation", { name: "Screens" }).getByRole("button", { name: "Live graph" }).click();
  await expect(tab).toBeVisible();
});

test("profiles: an avatar from the vault, a badge without one, and agents matched by name or role", async ({ page }) => {
  await signIn(page, "/app/agents");
  const profiles = page.getByRole("region", { name: "Profiles" });
  // the avatars sit beside the written names, so they are hidden from screen readers and found by tooltip (3b L6)
  const scribe = profiles.getByTitle("Scribe, Note taker");
  const image = scribe.locator("img");
  await expect(image).toHaveAttribute("src", "/files/Agents/avatars/scribe.png?v=1-2ae"); // versioned (3b L3)
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(48); // loaded, under the CSP
  await expect(profiles.getByTitle("Warden, Fleet manager")).toHaveText("W"); // no image: the badge
  // scout has no profile: once the recording reaches it, it shows as a badge
  const unprofiled = page.getByRole("region", { name: "Seen without a profile" });
  await expect(unprofiled.getByTitle("scout")).toHaveText("S", { timeout: 10_000 });

  await page.getByRole("navigation", { name: "Screens" }).getByRole("button", { name: "Activity" }).click();
  const agents = page.getByRole("region", { name: "Agents now" });
  await expect(agents.getByTitle("scribe, Note taker").locator("img")).toBeVisible({ timeout: 10_000 });
  // keeper has Warden's role: Warden's color, keeper's own letter, marked (3b L5)
  await expect(agents.getByTitle("keeper, matched by role: Warden")).toHaveText("K", { timeout: 10_000 });
});

test("the live graph draws the vault, lays it out once, and opens as it was left (Task 3c)", async ({ page }) => {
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
  const saved = () => page.evaluate(() => localStorage.getItem("praetorium.graph.positions.v1"));
  const first = JSON.parse((await saved()) ?? "{}") as Record<string, [number, number]>;
  expect(Object.keys(first)).toHaveLength(10);
  expect(Object.values(first).every(([x, y]) => Number.isFinite(x) && Number.isFinite(y))).toBe(true);

  await page.reload();
  await expect(graph.getByText(/^10 notes · 8 links$/)).toBeVisible(); // no "laying out": every note had its place
  await expect(graph).toHaveAttribute("data-layout", "settled");
  expect(JSON.parse((await saved()) ?? "{}")).toEqual(first);

  await graph.getByRole("button", { name: "Fullscreen" }).click();
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement?.getAttribute("aria-labelledby")))
    .toBe("screen-graph");
  await graph.getByRole("button", { name: "Leave fullscreen" }).click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
});

test("the live graph shows presence: rings in each state, the legend's counts, and a walked edge's pulse", async ({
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
  const legend = (state: string) => graph.getByRole("list", { name: "Presence" }).locator(`li[data-state=${state}]`);
  expect((await request.post("/__fake/replay")).ok()).toBe(true);

  // scout reads Home, then SQLite, which Home links to: the edge pulses, and SQLite is rung as being read
  await expect
    .poll(() => overlay.getAttribute("data-pulses"), {
      intervals: [50],
      timeout: 5_000,
    })
    .toBe("Home.md>Knowledge/SQLite.md");
  const pulseStart = Date.now();
  await expect.poll(() => overlay.getAttribute("data-pulses"), { intervals: [50] }).toBe("");
  expect(Date.now() - pulseStart).toBeGreaterThan(800); // played from its start: PULSE_MS is 1.2 s
  await expect.poll(rings, { intervals: [50] }).toContain("Knowledge/SQLite.md:reading:1");
  await expect(legend("reading")).toHaveAttribute("data-count", "1"); // Home's ring went with scout
  // scribe leases Git and keeper waits behind it: one ring, editing, two agents
  await expect.poll(rings, { intervals: [50], timeout: 5_000 }).toContain("Knowledge/Git.md:editing:2");
  await expect(legend("editing")).toHaveAttribute("data-count", "1");
  // scribe reads Windows while holding the lease: Git is left to keeper, waiting (dashed, with the hourglass)
  await expect.poll(rings, { intervals: [50], timeout: 5_000 }).toContain("Knowledge/Git.md:waiting:1");
  await expect(legend("waiting")).toHaveAttribute("data-count", "1");
  await expect(legend("waiting").getByLabel("1 note")).toHaveText("1");
  // the release lets keeper's append in: editing again
  await expect.poll(rings, { intervals: [50], timeout: 6_000 }).toContain("Knowledge/Git.md:editing:2");
  expect(await overlay.getAttribute("data-pulses")).toBe(""); // the pulse played once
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
  const play = async (agent: string, kind: string, note: string, detail: Record<string, unknown> = {}) => {
    const sent = {
      agent,
      role: "dev",
      session: `${agent}-1`,
      kind,
      note,
      detail,
    };
    expect((await request.post("/__fake/event", { data: sent })).ok()).toBe(true);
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
  await expect.poll(() => overlay.getAttribute("data-rings")).toContain("Knowledge/Git.md:editing:2");
  const agents = panel.getByRole("list", { name: "Agents at work" });
  await expect(agents.getByRole("listitem").filter({ hasText: "keeper" })).toContainText("Waiting for accessGit");
  await expect(agents.getByRole("listitem").filter({ hasText: "scribe" })).toContainText("EditingGit");

  // a click on Git in the graph picks it: who holds it, who waits
  const point = async (note: string): Promise<{ x: number; y: number }> => {
    const entries = ((await overlay.getAttribute("data-points")) ?? "").split("|");
    const at = entries.find((entry) => entry.startsWith(`${note}@`))?.split("@")[1] ?? "";
    const [x = Number.NaN, y = Number.NaN] = at.split(",").map(Number);
    expect(Number.isFinite(x) && Number.isFinite(y), `${note} is on screen`).toBe(true);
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
  await expect(list.getByRole("listitem").first()).toHaveAttribute("data-state", "editing");
  await list.getByRole("button", { name: /SQLite/ }).click();
  await expect(panel.getByRole("heading", { name: "SQLite" })).toBeVisible();
  await graph.getByRole("button", { name: "Graph" }).click();
  await expect(canvas).toHaveAttribute("data-selected", "Knowledge/SQLite.md");

  // Open note opens it in the Notes screen's reading view (Task 3e), the note as the engine reads it (a double click
  // on the graph does the same: GraphScreen.test.tsx; here the camera is still gliding to the picked note)
  await panel.getByRole("button", { name: "Open note" }).click();
  await expect(page).toHaveURL(/\/app\/notes\/Knowledge\/SQLite\.md$/);
  const reader = page.getByRole("article", { name: "SQLite" });
  await expect(reader).toContainText('SQLite "database is locked" when two processes write at once');
  const tree = page.getByRole("list", { name: "Vault folders" });
  await expect(tree.getByRole("button", { name: "SQLite", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText("NotesKnowledgeSQLite");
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
  await expect(tree.getByRole("button", { name: "Git", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(tree.getByRole("button", { name: "Projects" })).toHaveAttribute("aria-expanded", "false");

  await tree.getByRole("button", { name: "Home" }).click();
  await expect(page).toHaveURL(/\/app\/notes\/Home\.md$/);
  await expect(page.getByRole("article", { name: "Home" })).toContainText("WAL, busy timeouts, FTS5");
  await expect(page).toHaveTitle(`Home · ${FAKE_VAULT}`);

  await page.reload();
  await expect(page.getByRole("article", { name: "Home" })).toContainText("WAL, busy timeouts, FTS5");
  await page.goBack();
  await expect(page).toHaveURL(/\/app\/notes\/Knowledge\/Git\.md$/);
  await expect(page.getByRole("article", { name: "Git" })).toContainText("Gotchas");
});

test("Task 3e: code in colour under the engine's CSP, notes and images embedded in place", async ({ page, request }) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  const refused: string[] = [];
  page.on("console", (message) => {
    if (/Content.Security.Policy/iu.test(message.text())) refused.push(message.text());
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
  await expect(diagram.locator(".diagram svg").getByText("A", { exact: true })).toBeVisible();
  await expect(diagram.locator(".diagram svg").getByText("B", { exact: true })).toBeVisible();
  await expect(diagram.locator("pre")).toBeHidden(); // kept for Copy
  await expect(diagram).not.toHaveAttribute("data-highlighted");

  await page.goto("/app/notes/Embeds.md");
  const embeds = page.getByRole("article", { name: "Embeds" });
  await expect(embeds.locator(".embed-content").first()).toContainText("The one at the vault's root");
  await expect(embeds).toContainText("Text under the second heading.");
  await expect(embeds).toContainText("Embeds embeds itself here; it's shown once.");
  // audit 3e L12: two notes that embed each other, against the engine's answers: each shown once, then the notice
  await expect(embeds).toContainText("Ping's own text.");
  await expect(embeds).toContainText("Pong's own text.");
  await expect(embeds).toContainText("Ping is already shown above (a loop of embeds); it's shown once.");
  const image = embeds.locator("img.embed-image").first();
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => (img.complete ? img.naturalWidth : 0))).toBeGreaterThan(0);
  expect(refused).toEqual([]);
});

test("Task 3e: Mermaid isn't downloaded for a note without a diagram", async ({ page, request }) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  const fetched: string[] = [];
  page.on("request", (sent) => fetched.push(sent.url()));
  await signIn(page, "/app/notes/Embeds.md");
  await expect(page.getByRole("article", { name: "Embeds" })).toContainText("Text under the second heading.");
  expect(fetched.some((url) => url.includes("/app/assets/"))).toBe(true);
  expect(fetched.filter((url) => /mermaid|katex|cytoscape|dagre/iu.test(url))).toEqual([]);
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
  expect((await request.post("/__fake/note", { data: { path: "Hostile.md", text } })).ok()).toBe(true);
  const offOrigin: string[] = [];
  const refused: string[] = [];
  const dialogs: string[] = [];
  page.on("request", (sent) => {
    if (!sent.url().startsWith("http://127.0.0.1:") && !/^(data|blob):/u.test(sent.url())) offOrigin.push(sent.url());
  });
  page.on("console", (message) => {
    if (/Content.Security.Policy/iu.test(message.text())) refused.push(message.text());
  });
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  await signIn(page, "/app/notes/Hostile.md");
  const note = page.getByRole("article", { name: "Hostile" });
  const blocks = note.locator('.code-block[data-lang="mermaid"]');
  await expect(blocks).toHaveCount(5);
  for (const block of await blocks.all()) await expect(block).toHaveAttribute("data-diagram", "yes");
  const diagrams = note.locator(".diagram");
  await expect(diagrams.locator("form, input, button, textarea, img, image, feImage, foreignObject")).toHaveCount(0);
  await expect(diagrams.locator("[data-note], [onerror], [onclick]")).toHaveCount(0);
  await expect(page.locator("#note-title")).toHaveCount(1); // the reader's own, once
  expect(await diagrams.evaluateAll((all) => all.some((d) => /example\.org\/(?!docs)/u.test(d.innerHTML)))).toBe(false);
  for (const link of await diagrams.locator("a").all()) {
    await expect(link).toHaveAttribute("href", "https://example.org/docs"); // the one web link, made as the reader's
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  }
  // in the hub's colours, not the diagram's own theme (L1); no animation of the hub's replaced (L2)
  const raised = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--color-bg-raised").trim());
  const fill = await blocks.nth(2).locator(".node rect").first().evaluate((rect) => getComputedStyle(rect).fill);
  const probe = await page.evaluate((colour) => {
    const el = document.createElement("span");
    el.style.color = colour;
    document.body.append(el);
    const value = getComputedStyle(el).color;
    el.remove();
    return value;
  }, raised);
  expect(fill).toBe(probe);
  expect(await page.evaluate(() => [...document.querySelectorAll("style")].some((s) => /@keyframes\s+target-mark/u.test(s.textContent)))).toBe(false);
  for (const node of await diagrams.locator(".node, .actor").all()) await node.click({ force: true });
  expect(await page.evaluate(() => (window as unknown as { pwned?: unknown }).pwned ?? null)).toBeNull();
  expect(page.url()).toContain("/app/notes/Hostile.md");
  expect(dialogs).toEqual([]);
  expect(offOrigin).toEqual([]);
  expect(refused).toEqual([]); // nothing even tried: the CSP had nothing to refuse
});

test("Task 3e: a note's properties, outline and backlinks; resting on a backlink previews it", async ({ page, request }) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  expect(
    (await request.post("/__fake/event", { data: { agent: "Finch", role: "vault", kind: "append", note: "Knowledge/Git.md" } })).ok(),
  ).toBe(true);
  await signIn(page, "/app/notes/Knowledge/Git.md");
  const reader = page.getByRole("article", { name: "Git" });
  const properties = reader.getByRole("region", { name: "Properties" });
  await expect(properties.getByText("type", { exact: true })).toBeVisible();
  await expect(properties.getByRole("list", { name: "Written by" }).getByRole("img", { name: /^Finch/ })).toBeVisible();

  const side = page.getByRole("complementary", { name: "About this note" });
  await expect(side.getByRole("heading", { name: /^Outline/ })).toContainText("tokens");
  await expect(side.getByRole("button", { name: /^Gotchas/ })).toBeVisible();
  await expect(side.getByRole("heading", { name: /^Backlinks/ })).toHaveText("Backlinks 1");
  const home = side.getByRole("link", { name: "Home", exact: true });
  await home.hover();
  const preview = page.locator('.hover-preview[data-preview="Home"]');
  await expect(preview).toContainText("WAL, busy timeouts, FTS5");
  await expect(page.getByRole("dialog")).toHaveCount(0); // audit 3e L10: a preview is no dialog
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();

  await side.getByRole("button", { name: /^Gotchas/ }).click();
  await expect(page).toHaveURL(/\/app\/notes\/Knowledge\/Git\.md#Git%23Gotchas$/);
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
  await expect(graph.locator(".graph-summary")).toHaveText("10 notes · 8 links");
  await expect(page.getByText("Live", { exact: true })).toBeVisible(); // the stream is open: it hears the write
  const saved = () =>
    page.evaluate(() =>
      Object.keys(JSON.parse(localStorage.getItem("praetorium.graph.positions.v1") ?? "{}") as object),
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
  await expect(graph.locator(".graph-summary")).toHaveText(/^11 notes · 9 links/, { timeout: 5_000 });
  await expect(graph).toHaveAttribute("data-layout", "settled", {
    timeout: 10_000,
  });
  expect((await saved()).sort()).toEqual([...before, "Knowledge/Linux.md"].sort());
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
  await expect(graph.locator("canvas.graph-presence")).toHaveAttribute("data-rings", "Knowledge/Linux.md:reading:1");
});

test("audit M1: a note added without links, or an outer note removed, moves nothing else on screen", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/");
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  const overlay = graph.locator("canvas.graph-presence");
  const play = async (kind: string, note: string, detail: Record<string, unknown> = {}) => {
    const sent = { agent: "scout", role: "dev", session: "scout-1", kind, note, detail };
    expect((await request.post("/__fake/event", { data: sent })).ok()).toBe(true);
  };
  // two notes with rings, so the overlay publishes where they are on screen
  await play("read", "Home.md");
  await request.post("/__fake/event", {
    data: { agent: "moss", role: "dev", session: "moss-1", kind: "read", note: "Knowledge/Git.md", detail: {} },
  });
  const points = async () => {
    const entries = ((await overlay.getAttribute("data-points")) ?? "").split("|").filter(Boolean);
    return Object.fromEntries(entries.map((entry) => entry.split("@") as [string, string]));
  };
  await expect.poll(async () => Object.keys(await points()).sort()).toEqual(["Home.md", "Knowledge/Git.md"]);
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
  const loose = { path: "Inbox/Loose idea.md", id: null, title: "Loose idea", type: null, status: null, tokens: 9, updated: null, tags: [] };
  await request.post("/__fake/graph", { data: { nodes: [...vault.nodes, loose], edges: vault.edges } });
  await request.post("/__fake/event", {
    data: { agent: "scribe", role: "dev", session: "scribe-1", kind: "create", note: "Inbox/Loose idea.md", detail: {} },
  }); // another agent, so scout's and moss's rings stay where they are
  await expect(graph.locator(".graph-summary")).toHaveText(/^11 notes/, { timeout: 5_000 });
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  await expect(graph.locator(".graph-canvas")).toHaveAttribute("data-frame", "held");
  expect(await near()).toBe(true);

  // the outermost other note goes (deleted outside): the picture doesn't grow to fill the space
  const saved = await page.evaluate(
    () => JSON.parse(localStorage.getItem("praetorium.graph.positions.v1") ?? "{}") as Record<string, [number, number]>,
  );
  const keyOf = (node: { path: string | null; id?: string | null; target?: string }) =>
    node.id ?? node.path ?? `?${node.target ?? ""}`;
  const points2 = vault.nodes
    .filter((node) => node.path !== null && node.path !== "Home.md" && node.path !== "Knowledge/Git.md")
    .map((node) => ({ node, at: saved[keyOf(node)] }))
    .filter((entry): entry is { node: (typeof vault.nodes)[number]; at: [number, number] } => entry.at !== undefined);
  const cx = points2.reduce((sum, p) => sum + p.at[0], 0) / points2.length;
  const cy = points2.reduce((sum, p) => sum + p.at[1], 0) / points2.length;
  const outer = points2.sort((a, b) => Math.hypot(b.at[0] - cx, b.at[1] - cy) - Math.hypot(a.at[0] - cx, a.at[1] - cy))[0]
    ?.node.path;
  expect(outer).toBeDefined();
  await request.post("/__fake/graph", {
    data: {
      nodes: [...vault.nodes, loose].filter((node) => node.path !== outer),
      edges: vault.edges.filter((edge) => edge.src !== outer && edge.dest !== outer),
    },
  });
  await request.post("/__fake/event", {
    data: { agent: "external", role: "watcher", session: "w", kind: "external_change", note: outer, detail: { deleted: true } },
  });
  await expect(graph.locator(".graph-summary")).toHaveText(/^10 notes/, { timeout: 5_000 });
  await expect(graph).toHaveAttribute("data-layout", "settled");
  await page.waitForTimeout(300); // a frame or two for sigma to draw the merge
  expect(await near()).toBe(true);
});

test.describe("in a short window", () => {
  test.use({ viewport: { width: 1280, height: 250 } });

  test("F1 (3b live check): the agents screen scrolls inside its pane", async ({ page }) => {
    await signIn(page, "/app/agents");
    const last = page.getByRole("region", { name: "Profiles" }).getByRole("listitem").last();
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
    node.path === "Knowledge/Old tricks.md" ? { ...node, updated: "2025-01-02" } : node,
  );
  expect((await request.post("/__fake/graph", { data: { nodes, edges: vault.edges } })).ok()).toBe(true);
  await page.reload();
  const graph = page.locator("section.graph");
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  const legend = graph.getByRole("list", { name: "Presence" });
  await expect(legend.locator("[data-state=stale]")).toHaveAttribute("data-count", "1");
  await expect(legend.locator("[data-state=stale]")).toContainText("Not updated in 180 days");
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
    data: { agent: "scout", role: "dev", session: "scout-1", kind: "read", note: "Knowledge/Git.md", detail: {} },
  });
  const panel = graph.getByRole("complementary", { name: "Agents and the picked note" });
  await panel.getByRole("list", { name: "Agents at work" }).getByRole("button", { name: "Git" }).click();
  await expect(graph.locator(".graph-canvas")).toHaveAttribute("data-selected", "Knowledge/Git.md");
  await display.getByRole("checkbox", { name: "Only around the picked note" }).check();
  await expect(summary).toHaveText("2 of 10 notes shown · 1 of 8 links · around Git");

  // the next visit keeps the settings (the pick is not kept, so local mode waits for one)
  await page.reload();
  await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
  await expect(legend.locator("[data-group]")).toHaveText("tag:git");
  await expect(summary).toHaveText("10 notes · 8 links");
  await graph.getByRole("button", { name: "Display" }).click();
  await expect(display.getByRole("checkbox", { name: "Only around the picked note" })).toBeChecked();
  await expect(display.getByText("Pick a note to centre it.")).toBeVisible();
});

test("Task 3e: the quick switcher: Ctrl+O from the graph, recent notes first, a fuzzy match, Enter opens it", async ({
  page,
}) => {
  await signIn(page, "/app/notes/Home.md");
  await expect(page.getByRole("article", { name: "Home" })).toBeVisible();
  await page.getByRole("navigation", { name: "Screens" }).getByRole("button", { name: "Live graph" }).click();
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
  test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });

  test("Task 3e: a note on a phone: its title in the bar, the side column below, the switcher from the top bar", async ({
    page,
  }) => {
    await signIn(page, "/app/notes/Knowledge/SQLite.md");
    const reader = page.getByRole("article", { name: "SQLite" });
    await expect(reader.getByRole("region", { name: "Properties" })).toBeVisible();
    const crumbs = page.getByRole("navigation", { name: "Breadcrumb" });
    await expect(crumbs.locator("li:visible")).toHaveText(["SQLite"]); // where you are, not the way there
    const side = page.getByRole("complementary", { name: "About this note" });
    const note = await page.locator(".note-body").boundingBox();
    const column = await side.boundingBox();
    expect(note && column && column.y >= note.y + note.height - 1).toBe(true); // below the note
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);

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
    const agents = await page.getByRole("region", { name: "Agents now" }).boundingBox();
    const feed = await page.getByRole("region", { name: "Live feed" }).boundingBox();
    expect(agents && feed && feed.y > agents.y + agents.height - 1).toBe(true); // one above the other
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375); // no sideways
  });

  test("the live graph fits", async ({ page }) => {
    await signIn(page, "/app/");
    const canvas = page.getByRole("img", {
      name: "The vault's notes and the links between them",
    });
    await expect(canvas.locator("canvas").first()).toBeVisible();
    const box = await canvas.boundingBox();
    expect(box && box.width > 300 && box.height > 300).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });

  test("F1 (3c live check): a picked note takes the panel's place of the agents, right below the graph", async ({
    page,
    request,
  }) => {
    expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
    await signIn(page, "/app/");
    const graph = page.locator("section.graph");
    await expect(graph).toHaveAttribute("data-layout", "settled", { timeout: 10_000 });
    await expect(page.getByText("Live", { exact: true })).toBeVisible();
    const reads = [
      ["scout", "Knowledge/SQLite.md"],
      ["moss", "Home.md"],
      ["scribe", "Knowledge/Git.md"],
    ] as const;
    for (const [agent, note] of reads) {
      const sent = { agent, role: "dev", session: `${agent}-1`, kind: "read", note, detail: {} };
      expect((await request.post("/__fake/event", { data: sent })).ok()).toBe(true);
    }
    const panel = graph.getByRole("complementary", { name: "Agents and the picked note" });
    const agents = panel.getByRole("list", { name: "Agents at work" });
    await expect(agents.getByRole("listitem")).toHaveCount(3);
    await agents.getByRole("button", { name: "Git" }).tap();

    // the agents give way: the note's title sits where the agents list began, with its summary and links below
    await expect(agents).toHaveCount(0);
    const title = panel.getByRole("heading", { name: "Git" });
    await expect(title).toBeVisible();
    const canvas = await graph.locator(".graph-canvas").boundingBox();
    const head = await title.boundingBox();
    expect(canvas && head && head.y - (canvas.y + canvas.height)).toBeLessThan(80);
    await expect(panel.getByRole("list", { name: "Agents on it" })).toContainText("scribe");
    await expect(panel.getByLabel("Summary")).toContainText("Git lessons");
    await expect(panel.getByRole("list", { name: "Links in" })).toContainText("Home");

    await panel.getByRole("button", { name: "Back to the agents" }).tap();
    await expect(agents.getByRole("listitem")).toHaveCount(3);
    await expect(graph.locator(".graph-canvas")).toHaveAttribute("data-selected", "");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });

  test("the agents screen fits", async ({ page }) => {
    await signIn(page, "/app/agents");
    await expect(page.getByRole("region", { name: "Profiles" }).getByRole("listitem")).toHaveCount(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });
});

test("a preset for one visit: ?theme= colors the page and the graph, anything else is Synapse (Task 3d)", async ({
  page,
  request,
}) => {
  expect((await request.post("/__fake/reset?play=0")).ok()).toBe(true);
  await signIn(page, "/app/?theme=grey-matter");
  const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  // the heading font the page loaded (the face, not just the name: a family with no face would "pass" fonts.check)
  const headingFont = () =>
    page.evaluate(async () => {
      await document.fonts.ready;
      const family = getComputedStyle(document.querySelector("h1") ?? document.body).fontFamily;
      const loaded = [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replaceAll('"', ""));
      return { family, loaded };
    });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "grey-matter");
  expect(await background()).toBe("rgb(21, 16, 16)"); // Grey Matter's ground, #151010
  await expect.poll(headingFont).toMatchObject({ family: '"Fraunces Variable", serif' });
  expect((await headingFont()).loaded).toContain("Fraunces Variable");
  // audit 3d L5: the extended-Latin part is fetched only for a letter in its range, such as the ł of a note title
  const frauncesParts = () =>
    page.evaluate(() =>
      [...document.fonts]
        .filter((f) => f.family.replaceAll('"', "") === "Fraunces Variable" && f.status === "loaded")
        .map((f) => (f.unicodeRange.toUpperCase().includes("U+100-2BA") ? "latin-ext" : "latin")),
    );
  expect(await frauncesParts()).toEqual(["latin"]);
  await page.evaluate(() => document.fonts.load('600 1em "Fraunces Variable"', "Wrocław"));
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
  await expect.poll(() => overlay.getAttribute("data-rings")).toBe("Knowledge/SQLite.md:reading:1");
  const drawnIn = (rgb: readonly number[]) =>
    overlay.evaluate((canvas: HTMLCanvasElement, want) => {
      const at = (canvas.dataset.points ?? "").split("@")[1]?.split(",").map(Number) ?? [];
      const [x = 0, y = 0] = at;
      const ratio = canvas.width / canvas.getBoundingClientRect().width;
      const box = Math.round(24 * ratio);
      const ctx = canvas.getContext("2d");
      if (ctx === null) return false;
      const pixels = ctx.getImageData(Math.round(x * ratio) - box, Math.round(y * ratio) - box, 2 * box, 2 * box).data;
      for (let i = 0; i < pixels.length; i += 4) {
        const close = want.every((v, c) => Math.abs((pixels[i + c] ?? 0) - v) <= 12);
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
  expect(await page.evaluate(() => document.documentElement.style.length)).toBe(0);
  await expect(page.getByRole("img", { name: "Praetorium" })).toBeVisible(); // the neuron mark, in the rail
  const synapse = await headingFont();
  expect(synapse.family).toBe('"Space Grotesk Variable", sans-serif');
  expect(synapse.loaded).toContain("Space Grotesk Variable");
  expect(synapse.loaded).not.toContain("Fraunces Variable"); // only the font in use is fetched
});

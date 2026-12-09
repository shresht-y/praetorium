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
  await expect(feed.getByRole("listitem")).toHaveCount(12, { timeout: 10_000 }); // each event once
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

test.describe("on a phone", () => {
  test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });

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

  test("the agents screen fits", async ({ page }) => {
    await signIn(page, "/app/agents");
    await expect(page.getByRole("region", { name: "Profiles" }).getByRole("listitem")).toHaveCount(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });
});

import { expect, test, type Page } from "@playwright/test";

// A Riot ID that has never been looked up in this database, so the whole
// queue -> fetcher -> database flow runs. Riot game names are at most 16 characters.
const freshName = () => `E2E${Date.now().toString().slice(-10)}`;

async function search(page: Page, riotId: string) {
  await page.getByLabel("Riot ID").fill(riotId);
  await page.getByLabel("Region").selectOption("euw1");
  await page.getByRole("button", { name: "Search" }).click();
}

// One card per match; each card also holds a nested list of items.
const matchCards = (page: Page) =>
  page.getByRole("region", { name: "Match history" }).locator("ol.matches > li");

async function riotCalls(page: Page, puuid: string): Promise<number> {
  const res = await page.request.get(`http://127.0.0.1:4010/__calls?puuid=${encodeURIComponent(puuid)}`);
  return ((await res.json()) as { calls: number }).calls;
}

test("search a new player: waits for the fetch job, then shows profile, rank and match history", async ({ page }) => {
  const name = freshName();
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Find a player" })).toBeVisible();

  await search(page, `${name}#EUW`);

  // The API answered 202 and the app is polling the job while the fetcher works.
  await expect(page.getByRole("status")).toContainText("Fetching matches from Riot");

  // Profile from summoner-v4/account-v1, stored by the fetcher and read back through the API.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`${name}#EUW`);
  await expect(page.getByText("Gold II").first()).toBeVisible();
  await expect(page.getByText("50 LP").first()).toBeVisible();

  // Match history from match-v5.
  const matches = matchCards(page);
  await expect(matches).toHaveCount(1);
  await expect(matches.first()).toContainText("Victory");
  await expect(matches.first().locator('img[alt="Ahri"]')).toHaveCount(1);
  await expect(matches.first()).toContainText(/10\s*\/\s*2\s*\/\s*8/);
  await expect(page.getByText("Sample data")).toHaveCount(0);
});

test("a second search is served from the database without calling Riot again", async ({ page }) => {
  const name = freshName();
  const puuid = `e2e-${name}-euw`.toLowerCase();
  await page.goto("/");

  await search(page, `${name}#EUW`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`${name}#EUW`);
  const callsAfterFirst = await riotCalls(page, puuid);
  expect(callsAfterFirst).toBeGreaterThan(0);

  await page.reload();
  await search(page, `${name}#EUW`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`${name}#EUW`);
  await expect(matchCards(page)).toHaveCount(1);
  expect(await riotCalls(page, puuid)).toBe(callsAfterFirst);
});

test("an unknown Riot ID shows a readable error", async ({ page }) => {
  await page.goto("/");
  await search(page, `Missing${Date.now().toString().slice(-6)}#EUW`);
  await expect(page.getByRole("alert")).toContainText(/hittades inte|not found/i, { timeout: 30_000 });
  await expect(page.getByRole("region", { name: "Match history" })).toHaveCount(0);
});

test("an invalid Riot ID is rejected before any request is sent", async ({ page }) => {
  const apiRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().startsWith("http://127.0.0.1:3000/")) apiRequests.push(req.url());
  });
  await page.goto("/");
  await search(page, "NoTagHere");
  await expect(page.getByRole("alert")).toContainText("Enter a Riot ID as Name#TAG");
  expect(apiRequests).toEqual([]);
});

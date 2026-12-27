import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("the page's demo merges two devices, and leaves nothing in the browser", async ({
  context,
  page,
}) => {
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
  context.on("request", (request) => {
    if (!request.url().startsWith("http://localhost:")) problems.push(request.url());
  });
  await page.goto("/localkeep/");
  await page.locator("#demo").scrollIntoViewIfNeeded();
  const both = page.getByRole("button", { name: "Sync both" });
  const names = (device: string) =>
    page
      .locator(`#${device} li`)
      .evaluateAll((rows) =>
        rows.map((row) => [...row.querySelectorAll("input")].map((i) => i.checked || i.value)),
      );
  await expect(both).toBeVisible();

  await page.getByRole("button", { name: "Tick on one, rename on the other" }).click();
  await both.click();
  for (const device of ["phone", "laptop"])
    await expect.poll(() => names(device)).toContainEqual([true, "Passport and visa"]);

  await page.getByRole("button", { name: "Rename the same item on both" }).click();
  await both.click();
  const panel = page.locator("localkeep-panel");
  await expect(panel.getByRole("button", { name: /^Put back Umbrella/ })).toBeVisible();
  await expect.poll(() => names("phone")).toEqual(await names("laptop"));

  await page.getByRole("button", { name: "Erase the phone" }).click();
  await page.getByRole("button", { name: "Sync the phone" }).click();
  await panel.getByRole("button", { name: "Bring everything back" }).click();
  await expect(page.locator("#phone li")).toHaveCount(5);

  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"])
    .analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join("\n")}`)).toEqual([]);
  // The demo hides the page's own localStorage: seen from another one.
  const other = await context.newPage();
  await other.goto("/localkeep/robots.txt");
  expect(
    await other.evaluate(async () => [localStorage.length, (await indexedDB.databases()).length]),
  ).toEqual([0, 0]);
  expect(problems).toEqual([]);
});

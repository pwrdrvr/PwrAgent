import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

// The To-dos panel's All list over several computers, in the real CSS. Text
// and controls stay inside the panel at every width it can have, every
// computer that was not read is named, and an answer takes only its own row.

const settle = (page: Page) => page.evaluate(async () => {
  await document.fonts.ready;
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
});
const rows = (page: Page) => page.locator(".inbox-entry");
const open = async (page: Page, query = "") => {
  await page.goto(`/action-inbox.html?${query}`);
  await page.getByRole("tab", { name: /^All/ }).click();
  await expect(page.locator(".thread-todos-panel__coverage")).not.toContainText("Reading");
};

const violations = async (page: Page) => (await runAxeAudit(page, ".thread-todos-panel")).violations;

const problems = (page: Page) => page.evaluate(() => {
  const found: string[] = [];
  const panel = document.querySelector<HTMLElement>(".thread-todos-panel")!;
  const box = panel.getBoundingClientRect();
  if (panel.scrollWidth > panel.clientWidth) found.push("panel scrolls sideways");
  const body = document.querySelector<HTMLElement>(".thread-todos-panel__body")!;
  if (body.scrollWidth > body.clientWidth) found.push("list scrolls sideways");
  for (const element of panel.querySelectorAll<HTMLElement>("button, p, pre")) {
    const inner = element.getBoundingClientRect();
    if (inner.width && (inner.left < box.left || inner.right > box.right + 0.5)) found.push(`outside: ${element.textContent}`);
  }
  for (const place of panel.querySelectorAll(".inbox-entry__place")) {
    const context = place.querySelector(".inbox-entry__context")!.getBoundingClientRect();
    const button = place.querySelector(":scope > button")?.getBoundingClientRect();
    if (button && context.right > button.left + 0.5) found.push(`context under its button: ${place.textContent}`);
    if (context.width < 90) found.push(`context squeezed to ${context.width}px: ${place.textContent}`);
  }
  for (const entry of panel.querySelectorAll(".inbox-entry")) {
    const title = entry.querySelector(".thread-todos-panel__row-title")?.getBoundingClientRect().left;
    if (title === undefined) continue; // An open card stands in for its row.
    for (const part of entry.querySelectorAll(".inbox-entry__context, .inbox-details")) {
      if (Math.abs(part.getBoundingClientRect().left - title) > 1.5) found.push(`not under its title: ${part.textContent}`);
    }
  }
  const entries = [...panel.querySelectorAll(".inbox-entry")].map((entry) => entry.getBoundingClientRect());
  entries.slice(1).forEach((entry, index) => { if (entry.top < entries[index]!.bottom - 0.5) found.push(`row ${index + 1} overlaps`); });
  return found;
});

test("an answer goes to its own computer and takes only its row", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 900 });
  await open(page);
  await expect(rows(page).locator(".thread-todos-panel__row-title")).toHaveText([
    /db:migrate/, /terraform apply/, /audit the receipt emails/, /Which region/, /Merge the retry fix/, /Review the importer/,
  ]);
  const remote = rows(page).nth(1);
  await expect(remote).toContainText("Mac mini");
  await remote.getByRole("button", { name: /^Details/ }).click();
  await expect(remote.locator(".inbox-details")).toContainText("/work/storefront");
  await remote.locator(".thread-todos-panel__row-actions button", { hasText: /^(Allow|Approve)/ }).first().click();
  await expect(rows(page)).toHaveCount(5);
  expect(await page.evaluate(() => (window as unknown as { answered: [string][] }).answered.map(([key]) => key))).toEqual([expect.stringContaining("mini")]);
});

test("the project choice joins clones by repository and keeps a namesake apart", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 900 });
  await open(page);
  await page.getByRole("combobox", { name: "Project" }).click();
  await expect(page.getByRole("option")).toHaveText([/All projects \(6\)/, /orders \(3\)\s*acme\/orders/, /orders \(1\)\s*northwind\/orders/, /storefront \(2\)/]);
  await page.getByRole("option", { name: /orders \(3\)/ }).click();
  await expect(rows(page)).toHaveCount(3);
});

// Rule `label-content-name-mismatch`: a name holds the painted text, in its
// order, however many counts and marks a header or row shows.
test("every name holds its visible text in each lens, open and folded", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 900 });
  await open(page, "thread=l1");
  await expect(page.locator(".thread-todo-card__progress")).toHaveText("1 of 3");
  expect(await violations(page), "all").toEqual([]);
  const headers = page.locator(".thread-todos-panel__group-toggle");
  const audit = async (lens: string) => {
    expect(await violations(page), lens).toEqual([]);
    for (const header of await headers.all()) await header.click();
    await expect(page.locator('.thread-todos-panel__group-toggle[aria-expanded="true"]')).toHaveCount(0);
    expect(await violations(page), `${lens}, folded`).toEqual([]);
  };
  await page.getByRole("combobox", { name: "Order" }).click();
  await page.getByRole("option", { name: "By project" }).click();
  await expect(headers).not.toHaveCount(0);
  await audit("all by project");
  await page.getByRole("tab", { name: /^Project/ }).click();
  await expect(headers.filter({ hasText: "This thread" })).toHaveCount(1);
  await expect(headers.filter({ hasText: "turn paused" })).toHaveCount(1);
  await audit("project");
});

for (const theme of ["dark", "light"] as const) {
  for (const [width, text] of [[240, "short"], [300, "long"], [380, "short"], [560, "long"]] as const) {
    test(`the inbox fits a ${width}px panel with ${text} titles in ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 1000 });
      const look = `theme=${theme}&width=${width}&text=${text}`;
      await open(page, look);
      await expect(rows(page)).toHaveCount(6);
      await settle(page);
      await page.screenshot({ path: testInfo.outputPath("list.png") });
      expect(await problems(page)).toEqual([]);
      for (const index of [0, 2]) {
        await rows(page).nth(index).getByRole("button", { name: /^Details/ }).click();
        await settle(page);
        await page.screenshot({ path: testInfo.outputPath(`details-${index}.png`) });
        expect(await problems(page), `details ${index}`).toEqual([]);
        expect(await violations(page), `details ${index}`).toEqual([]);
      }
      await page.getByRole("combobox", { name: "Order" }).click();
      await page.getByRole("option", { name: "By project" }).click();
      await settle(page);
      await page.screenshot({ path: testInfo.outputPath("project.png") });
      expect(await violations(page)).toEqual([]);
      await open(page, `${look}&scene=quiet`);
      await expect(page.locator(".thread-todos-panel__coverage p")).toHaveText([
        "Offline: Attic server, Travel laptop", "Does not share approvals with this computer: Studio display Mac",
      ]);
      await expect(page.getByText("Nothing to do.")).toHaveCount(0);
      await settle(page);
      await page.screenshot({ path: testInfo.outputPath("quiet.png") });
      expect(await problems(page)).toEqual([]);
    });
  }
}

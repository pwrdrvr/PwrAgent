import { expect, test } from "@playwright/test";

test("the Full Access description leaves the launchpad workspace controls clickable", async ({ page }) => {
  await page.goto("/pickers.html?fixture=launchpad");
  const access = page.getByRole("button", { name: /^Access: / });
  const panel = page.getByRole("dialog", { name: "Access" });
  await access.click();
  await panel.locator('[data-access="full-access"]').click();
  await panel.getByRole("button", { name: "Allow Full Access" }).click();
  await expect(access).toHaveAttribute("data-value", "full-access");

  // Leave the pointer at the trigger with the non-modal dialog still open.
  await access.hover();
  const description = panel.locator('[aria-live="polite"]');
  await expect(description).toBeVisible();
  await expect(description).toContainText("Full Access");
  await expect(panel.getByRole("slider")).toHaveAccessibleDescription(/Full Access/);

  const workspace = page.getByRole("group", { name: "New thread workspace" });
  const environment = workspace.getByRole("button", { name: "Environment: No environment", exact: true });
  await expect(environment).toBeEnabled();
  const hitTests = await workspace.getByRole("button").evaluateAll((buttons) => {
    const panel = document.querySelector('[role="dialog"][aria-label="Access"]')!;
    const description = panel.querySelector('[aria-live="polite"]')!.getBoundingClientRect();
    return buttons.filter((button) => !button.matches(":disabled")).map((button) => {
      const bounds = button.getBoundingClientRect();
      const target = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      return {
        button: button.getAttribute("aria-label") ?? button.textContent,
        bounds: bounds.toJSON(),
        description: description.toJSON(),
        target: target?.closest("button") === button ? "button" : target?.outerHTML.slice(0, 180),
      };
    });
  });
  expect(
    hitTests.filter(({ target }) => target !== "button"),
    "enabled workspace controls receive pointer events",
  ).toEqual([]);
  const panelBottom = await panel.evaluate((element) => element.getBoundingClientRect().bottom);
  const workspaceTop = await workspace.evaluate((element) => element.getBoundingClientRect().top);
  expect(panelBottom).toBeLessThanOrEqual(workspaceTop);
  await expect(description).toBeInViewport({ ratio: 1 });

  await environment.click();
  await expect(panel).toBeHidden();
  await page.getByRole("option", { name: "Example environment" }).click();
  await expect(workspace.getByRole("button", { name: "Environment: Example environment" })).toBeVisible();
});

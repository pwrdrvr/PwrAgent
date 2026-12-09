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

for (const { height, side } of [{ height: 426, side: "above" }, { height: 300, side: "below" }]) {
  test(`a tall draft keeps the Access title painted ${side} the workspace at ${height}px`, async ({ page }) => {
    await page.setViewportSize({ width: 640, height });
    await page.goto("/pickers.html?fixture=launchpad&draft=tall");
    const access = page.getByRole("button", { name: /^Access: / });
  await access.click();
    const panel = page.getByRole("dialog", { name: "Access" });
    const geometry = await panel.evaluate((element) => {
      const clip = element.closest(".thread-view__layout")!.getBoundingClientRect();
      const workspace = element.closest(".composer__box")!
        .querySelector(".composer__launchpad-bar")!.getBoundingClientRect();
      const title = element.querySelector(".access-picker__title")!;
      const heading = title.getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      return {
        withinClip: bounds.top >= clip.top && bounds.bottom <= clip.bottom,
        side: bounds.bottom <= workspace.top ? "above" : bounds.top >= workspace.bottom ? "below" : "overlap",
        titlePainted: title.contains(document.elementFromPoint(
          heading.left + heading.width / 2,
          heading.top + heading.height / 2,
        )),
        scrollTop: element.scrollTop,
        bounds: { top: bounds.top, bottom: bounds.bottom, clipTop: clip.top, workspaceTop: workspace.top },
      };
    });
    expect(geometry).toMatchObject({ withinClip: true, side, titlePainted: true, scrollTop: 0 });
    await page.getByRole("button", { name: /^Environment: / }).click({ trial: true });
  });
}

test("keyboard confirmation restores visible slider focus without scrolling the thread", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 375 });
  await page.goto("/pickers.html?fixture=launchpad&draft=tall");
  const access = page.getByRole("button", { name: /^Access: / });
  await access.click();
  const panel = page.getByRole("dialog", { name: "Access" });
  const slider = panel.getByRole("slider");
  const allow = panel.getByRole("button", { name: "Allow Full Access" });
  const cancel = panel.getByRole("button", { name: "Cancel" });
  await expect(slider).toBeFocused();
  const threadScroll = () => page.locator(".thread-view").evaluate((thread) => thread.scrollTop);
  const initialThreadScroll = await threadScroll();

  for (const action of [cancel, allow]) {
    await page.keyboard.press("End");
    await page.keyboard.press("Tab");
    await expect(allow).toBeFocused();
    if (action === cancel) await page.keyboard.press("Tab");
    await expect(action).toBeFocused();
    expect(await panel.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await page.keyboard.press("Enter");
    // Flush macrotasks so a delayed composer focus call cannot steal focus after assertion.
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 20)));
    await expect(slider).toBeFocused();
    const visibleInPanel = await slider.evaluate((element) => {
      const panel = element.closest<HTMLElement>(".access-picker__panel")!;
      const top = panel.getBoundingClientRect().top + panel.clientTop;
      const bounds = element.getBoundingClientRect();
      return bounds.top - 4 >= top && bounds.bottom + 4 <= top + panel.clientHeight
        && element.contains(document.elementFromPoint(
          bounds.left + bounds.width / 2,
          bounds.top + bounds.height / 2,
        ));
    });
    expect(visibleInPanel).toBe(true);
    expect(await threadScroll()).toBe(initialThreadScroll);
  }

  // Stepping back to a non-confirmation stop must also keep slider focus.
  await page.keyboard.press("Home");
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 20)));
  await expect(access).toHaveAttribute("data-value", "default");
  await expect(slider).toBeFocused();
  expect(await threadScroll()).toBe(initialThreadScroll);
});

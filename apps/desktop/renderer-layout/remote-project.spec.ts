import { expect, test } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

for (const theme of ["dark", "light"] as const) {
  test(`remote project dialog layout and keyboard flows in ${theme}`, async ({ page }) => {
    await page.goto(`/remote-project.html?theme=${theme}`);
    const trigger = page.getByRole("button", { name: "New thread" });
    const add = page.getByRole("menuitem", { name: "Add project on Build box / studio…" });
    await trigger.focus();
    await expect(add).toBeVisible();
    await add.click();
    const dialog = page.getByRole("dialog", { name: "Add a project on Build box / studio" });
    const url = dialog.getByRole("textbox", { name: "Repository URL" });
    await expect(url).toBeFocused();

    for (const width of [650, 900, 1200, 1440]) {
      await page.setViewportSize({ width, height: 720 });
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      const geometry = await page.evaluate(() => (window as typeof window & {
        checkRemoteProjectGeometry: () => {
          overflow: { checkedControls: number; violations: unknown[] };
          hitTests: { checked: number; violations: unknown[] };
        };
      }).checkRemoteProjectGeometry());
      expect(geometry.overflow.checkedControls).toBeGreaterThan(3);
      expect(geometry.hitTests.checked).toBeGreaterThan(3);
      expect(geometry.overflow.violations, `overflow at ${width}px`).toEqual([]);
      expect(geometry.hitTests.violations, `hit tests at ${width}px`).toEqual([]);
    }

    const cloneAudit = await runAxeAudit(page, ".remote-project");
    expect(cloneAudit.violations).toEqual([]);
    await url.fill("https://git.example.org/team/private");
    await dialog.getByRole("button", { name: "Clone and add project" }).click();
    await expect(dialog.getByRole("alert")).toContainText("Check Git credentials");
    await expect(dialog.getByRole("alert")).toBeFocused();

    await dialog.getByRole("radio", { name: /^Existing folder/ }).check();
    const list = dialog.getByRole("listbox", { name: "Folders" });
    await expect(list.getByRole("option", { name: "orbit-web" })).toBeVisible();
    const folderAudit = await runAxeAudit(page, ".remote-project");
    expect(folderAudit.violations).toEqual([]);

    await dialog.getByRole("combobox", { name: "Allowed project root" }).click();
    await expect(dialog.getByRole("combobox", { name: "Allowed project root" })).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("combobox", { name: "Allowed project root" })).toHaveAttribute("aria-expanded", "false");
    await list.focus();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("alert")).toContainText("can’t read restricted");
    await expect(dialog.getByRole("group", { name: "Folder browser" })).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await list.getByRole("option", { name: "orbit-web" }).click();
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("status")).toContainText("no subfolders");
    await expect(dialog.getByRole("group", { name: "Folder browser" })).toBeFocused();
    await expect(dialog.getByRole("button", { name: "Back to workspace" })).toBeVisible();
    expect((await runAxeAudit(page, ".remote-project")).violations).toEqual([]);
    await dialog.getByRole("button", { name: "Add orbit-web" }).click();
    await expect(dialog.getByRole("status")).toContainText("orbit-web is a project");
    await dialog.getByRole("button", { name: "Start chat in orbit-web" }).click();
    await expect(page.locator("output")).toHaveText("directory:/home/outpost/workspace/orbit-web");
    await expect(trigger).toBeFocused();
  });
}

test("opens an exact folder outside the bounded browse results", async ({ page }) => {
  await page.goto("/remote-project.html?wide");
  await page.getByRole("button", { name: "New thread" }).hover();
  await page.getByRole("menuitem", { name: "Add project on Build box / studio…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("radio", { name: /^Existing folder/ }).check();
  await dialog.getByRole("textbox", { name: "Filter folders" }).fill("deep-folder");
  await expect(dialog.getByRole("option", { name: "deep-folder" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Open folder named deep-folder" }).click();
  await dialog.getByRole("button", { name: "Add deep-folder" }).click();
  await expect(dialog.getByRole("status")).toContainText("deep-folder is a project");
});

test("a pointer user can return to the only allowed root and open a sibling folder", async ({ page }) => {
  await page.goto("/remote-project.html?one-root");
  await page.getByRole("button", { name: "New thread" }).hover();
  await page.getByRole("menuitem", { name: "Add project on Build box / studio…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("radio", { name: /^Existing folder/ }).check();
  await dialog.getByRole("option", { name: "orbit-web" }).dblclick();
  await expect(dialog.getByRole("status")).toContainText("no subfolders");
  await dialog.getByRole("navigation", { name: "Folder path" }).getByRole("button", { name: "Back to workspace" }).click();
  await dialog.getByRole("option", { name: "docs" }).dblclick();
  await expect(dialog.getByRole("button", { name: "Add docs" })).toBeEnabled();
});

for (const scenario of ["lost-ack", "lost-clone-reply"] as const) {
  test(`retries a cancelled clone with a new request after ${scenario}`, async ({ page }) => {
    await page.goto(`/remote-project.html?cancel-retry=${scenario}`);
    await page.getByRole("button", { name: "New thread" }).hover();
    await page.getByRole("menuitem", { name: "Add project on Build box / studio…" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Repository URL" }).fill("https://git.example.org/team/orbit-web");
    const submit = dialog.getByRole("button", { name: "Clone and add project" });
    await submit.click();
    await dialog.getByRole("button", { name: "Cancel clone" }).click();
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(dialog.getByRole("button", { name: "Start chat in orbit-web" })).toBeVisible();
  });
}

test("Escape dismisses the hovered New thread preview and reaches the focused composer", async ({ page }) => {
  await page.goto("/remote-project.html?external-focus");
  const composer = page.getByRole("textbox", { name: "Compose message" });
  await composer.focus();
  await page.getByRole("button", { name: "New thread" }).hover();
  const menu = page.getByRole("menu", { name: "New thread options" });
  const suggestions = page.getByText("Composer suggestions");
  await expect(menu).toBeVisible();
  await expect(suggestions).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(suggestions).toBeHidden();
  await expect(composer).toBeFocused();
});

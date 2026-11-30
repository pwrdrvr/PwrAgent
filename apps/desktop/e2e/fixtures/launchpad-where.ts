import { expect, type Locator, type Page } from "@playwright/test";

/**
 * The visible workspace bar at the top of a new-thread launchpad composer,
 * holding the project picker, Local / New worktree toggle, base branch, and
 * environment controls.
 */
export function launchpadWorkspaceBar(page: Page): Locator {
  return page.getByRole("group", { name: "New thread workspace" });
}

/**
 * Ensures the new-thread workspace controls are visible. On launchpads they
 * sit directly at the top of the composer rather than behind a Where panel.
 */
export async function openLaunchpadWherePanel(page: Page): Promise<void> {
  await expect(launchpadWorkspaceBar(page)).toBeVisible();
}

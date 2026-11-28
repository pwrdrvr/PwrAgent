import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";

const fixturePath = fileURLToPath(new URL("./fixtures/agent-notifications/replay.fixture.json", import.meta.url));

test("an agent's notice reaches the operator while another thread is focused", async ({ browserName: _browserName }, testInfo) => {
  const app = await launchElectronApp({ fixturePath, windowSize: { width: 1280, height: 860 } });
  try {
    const { window } = app;

    await window.locator('.thread-row-shell[data-thread-key="codex:notice-focused"]').first().click();
    await expect(window.getByRole("heading", { level: 2, name: "Router cleanup before the 2.4 cut" })).toBeVisible();
    await expect(window.getByText("Compare the release notes with the changelog.", { exact: true })).toBeVisible();
    // No notice yet: the bell is not in the window.
    await expect(window.getByTestId("agent-notifications-button")).toHaveCount(0);
    await window.screenshot({ path: testInfo.outputPath("agent-notice-before.png") });

    await app.advance({ stepId: "started" });
    await app.advance({ stepId: "notice-now" });

    const notice = window.locator(".app-notice-toast").filter({ hasText: "Review the 2.4 changelog" });
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("the changelog draft is ready");
    // The operator is still on the other thread.
    await expect(window.getByRole("heading", { level: 2, name: "Router cleanup before the 2.4 cut" })).toBeVisible();
    const bell = window.getByTestId("agent-notifications-button").first();
    await expect(bell).toHaveAccessibleName("Notifications, 1 unread");
    await notice.screenshot({ path: testInfo.outputPath("agent-notice-toast.png") });

    await app.advance({ stepId: "notice-later" });
    await expect(bell).toHaveAccessibleName("Notifications, 1 unread, 1 scheduled");
    await bell.click();
    const popover = window.getByTestId("agent-notifications-popover");
    // The list is a portal, so opening it moves keyboard focus into it.
    await expect(popover).toBeFocused();
    await expect(popover.getByRole("region", { name: "Unread" })).toContainText("Review the 2.4 changelog");
    const scheduled = popover.getByRole("region", { name: "Scheduled" });
    await expect(scheduled).toContainText("Check the nightly benchmark");
    await window.screenshot({ path: testInfo.outputPath("agent-notice-window.png") });
    await scheduled.getByRole("button", { name: "Cancel Check the nightly benchmark", exact: true }).click();
    await expect(bell).toHaveAccessibleName("Notifications, 1 unread");
    await window.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);

    await notice.getByRole("button", { name: "Open thread", exact: true }).click();
    await expect(window.getByRole("heading", { level: 2, name: "Release notes draft" })).toBeVisible();
    await expect(notice).toHaveCount(0);
    await expect(window.getByTestId("agent-notifications-button")).toHaveCount(0);
  } finally {
    await app.close();
  }
});

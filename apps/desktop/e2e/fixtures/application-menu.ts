import type { ElectronApplication } from "@playwright/test";
import { expect } from "./electron-test";
import { retryTransientRpcCall, tolerateTransientRpcFailure } from "./transient-rpc-poll";

/**
 * Clicks a row of the menu bar, as the operator does from the native menu.
 * Some rows (View → Resources) arrive when owner services start and the menu
 * is rebuilt, so this waits for the row; a moved row still fails the spec.
 * The wait only reads, and the click is one call after it, so a retried read
 * can never click twice.
 */
export async function clickApplicationMenuItem(electronApp: ElectronApplication, menu: string, label: string): Promise<void> {
  const path = { menu, label };
  const present = tolerateTransientRpcFailure(async () => await electronApp.evaluate(({ Menu }, row) =>
    Menu.getApplicationMenu()?.items.find((item) => item.label === row.menu)?.submenu?.items
      .some((item) => item.label === row.label) ?? false, path));
  await expect
    .poll(present.read, { message: `${menu} → ${label} menu row` })
    .toBe(true)
    .catch(present.rethrowWithLastFailure);
  await retryTransientRpcCall(() => electronApp.evaluate(({ BrowserWindow, Menu }, row) => {
    const item = Menu.getApplicationMenu()?.items.find((entry) => entry.label === row.menu)?.submenu?.items
      .find((entry) => entry.label === row.label);
    if (!item) throw new Error(`No ${row.menu} → ${row.label} menu row.`);
    const focused = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    item.click(undefined, focused, focused?.webContents);
  }, path));
}

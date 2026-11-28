import type { ElectronApplication } from "@playwright/test";
import { expect } from "./electron-test";

/**
 * Clicks a row of the menu bar, as the operator does from the native menu.
 * Some rows (View → Resources) arrive when owner services start and the menu
 * is rebuilt, so this waits for the row; a moved row still fails the spec.
 */
export async function clickApplicationMenuItem(electronApp: ElectronApplication, menu: string, label: string): Promise<void> {
  await expect.poll(() => electronApp.evaluate(({ BrowserWindow, Menu }, path) => {
    const top = Menu.getApplicationMenu()?.items.find((item) => item.label === path.menu);
    const row = top?.submenu?.items.find((item) => item.label === path.label);
    if (!row) return false;
    const focused = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    row.click(undefined, focused, focused?.webContents);
    return true;
  }, { menu, label }), { message: `${menu} → ${label} menu row` }).toBe(true);
}

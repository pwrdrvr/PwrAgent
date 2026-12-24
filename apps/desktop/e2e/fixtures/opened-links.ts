import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ElectronApplication } from "@playwright/test";

/**
 * Records the links PwrAgent hands to the operating system, so no browser
 * starts. A started browser inherits Electron's pipes and holds up its close.
 *
 * Links leave through `shell.openExternal`, except on Linux, where PwrAgent
 * asks the desktop portal and then runs `xdg-open` (see
 * `src/main/linux-external-links.ts`). There the portal is made unreachable
 * and an `xdg-open` that writes its argument down comes first on `PATH`.
 */
export async function recordOpenedLinks(
  electronApp: ElectronApplication,
  directory: string,
): Promise<() => Promise<string[]>> {
  if (process.platform !== "linux") {
    await electronApp.evaluate(({ shell }) => {
      const urls: string[] = [];
      (globalThis as unknown as { openedLinks: string[] }).openedLinks = urls;
      shell.openExternal = async (url) => { urls.push(url); };
    });
    return async () => await electronApp.evaluate(
      () => (globalThis as unknown as { openedLinks: string[] }).openedLinks,
    );
  }

  const bin = path.join(directory, "bin");
  const record = path.join(directory, "opened-links.txt");
  await mkdir(bin, { recursive: true });
  await writeFile(record, "");
  await writeFile(
    path.join(bin, "xdg-open"),
    "#!/bin/sh\nprintf '%s\\n' \"$1\" >> \"$(dirname \"$0\")/../opened-links.txt\"\n",
    { mode: 0o755 },
  );
  await electronApp.evaluate((_electron, paths) => {
    process.env.PATH = `${paths.bin}:${process.env.PATH ?? ""}`;
    process.env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${paths.bin}/no-session-bus`;
  }, { bin });
  return async () => (await readFile(record, "utf8")).split("\n").filter(Boolean);
}

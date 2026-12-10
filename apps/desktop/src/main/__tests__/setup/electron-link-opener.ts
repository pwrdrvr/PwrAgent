import { vi } from "vitest";

// Keep shell tests on their Electron mocks. The real Linux adapter can
// contact the session bus and start desktop launchers.
vi.mock("../../shell/open-external", async () => {
  const electron = await import("electron");
  return {
    openExternal: async (url: string) => {
      await electron.shell.openExternal(url);
    },
    openPath: (path: string) => electron.shell.openPath(path),
  };
});

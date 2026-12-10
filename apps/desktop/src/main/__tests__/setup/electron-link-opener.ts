import { vi } from "vitest";

// Shell tests mock Electron's `shell`. Keep those mocks in use on Linux,
// where the real adapter starts desktop launchers directly.
vi.mock("../../shell/open-external", async () => {
  const electron = await import("electron");
  return {
    openExternal: async (url: string) => {
      await electron.shell.openExternal(url);
    },
    openPath: (path: string) => electron.shell.openPath(path),
  };
});

import { vi } from "vitest";

// Shell tests mock Electron's `shell` and assert on `shell.openExternal`. On
// Linux the real opener asks the desktop portal over the session bus
// instead, which would reach the runner's real bus and launchers and skip
// those mocks. The Linux path is covered through its injected portal and
// launcher in the linux-external-links and linux-portal-open-uri tests.
vi.mock("../../shell/open-external", async () => {
  const electron = await import("electron");
  return {
    openExternal: async (url: string) => {
      await electron.shell.openExternal(url);
    },
  };
});

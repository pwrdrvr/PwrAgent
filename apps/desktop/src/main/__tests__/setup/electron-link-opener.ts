import { vi } from "vitest";

// Shell tests mock Electron's `shell` and assert on `shell.openExternal`. On
// Linux the real opener asks the desktop portal instead, which would start
// real launchers on a Linux runner and skip those mocks. The Linux path is
// covered through its injected launcher in linux-external-links tests.
vi.mock("../../shell/open-external", async () => {
  const electron = await import("electron");
  return {
    openExternal: async (url: string) => {
      await electron.shell.openExternal(url);
    },
  };
});

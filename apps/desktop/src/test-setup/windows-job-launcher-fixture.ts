// Routes `windowsJobLauncherPath()` to the run-owned compiled launcher
// prepared by `native-helper-fixtures.ts` when Vitest runs without a prior
// desktop build. Production code stays test-unaware, explicit `moduleUrl`
// probes (such as `dev.test.mjs`) keep exercising the real path resolver, and
// shards without a Windows Job launcher consumer observe `undefined`.
import { inject, vi } from "vitest";

vi.mock(import("../main/windows-job-launcher-path"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    windowsJobLauncherPath: (moduleUrl?: string) => {
      if (moduleUrl === undefined) {
        try {
          const fixture = inject("nativeHelperFixtures")?.windowsGitJobLauncher;
          if (fixture) return fixture;
        } catch {
          // Outside worker context, defer to the production resolver.
        }
      }
      return actual.windowsJobLauncherPath(moduleUrl);
    },
  };
});

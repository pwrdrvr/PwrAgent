import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["apps/desktop/scripts/voice-manager-reopen.probe.ts"],
    pool: "forks",
    env: { PWRAGENT_HOME: join(tmpdir(), `pwragent-voice-manager-probe-${process.pid}`) },
  },
});

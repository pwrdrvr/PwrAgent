import { expect, it, vi } from "vitest";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";

// Federation and IPC both serve this answer, so the error has to survive here.
it("reports a failed Claude listing to viewers and lets Refresh retry it", async () => {
  const readCatalog = vi.fn(async () => ({
    commands: [{ name: "release", description: "", argumentHint: "" }],
    skills: [{ name: "release", source: "projectSettings" as const, path: "/repo/.claude/skills/release/SKILL.md", tokens: 1 }],
  })).mockRejectedValueOnce(new Error("Claude command discovery timed out."));
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({}),
    overlayStore: createOverlayStoreMock(),
    claudeBackendOptions: {
      inspectInstallation: async () => ({ executable: "/fixture/claude", version: "2.1.354", authStatus: "signed-in" }),
      discoverModels: async () => [],
      findSkillFiles: async () => new Map(),
      readCatalog,
    },
  });
  try {
    const request = { backend: "claude" as const, cwd: "/repo", cwds: ["/repo"] };
    const failed = { data: [{ commands: [], skills: [], errors: [expect.stringContaining("didn't list")] }] };
    expect(await registry.listSkills(request)).toEqual(failed);
    expect(await registry.listSkills(request)).toEqual(failed);
    expect(readCatalog).toHaveBeenCalledTimes(1);

    const { data } = await registry.listSkills({ ...request, refresh: true });
    expect(data.flatMap((entry) => entry.skills.map((skill) => skill.name))).toEqual(["release"]);
    expect(data.some((entry) => entry.errors)).toBe(false);
  } finally {
    await registry.close();
  }
});

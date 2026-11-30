import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pruneReleaseStage, REQUIRED_STAGE_SRC_ASSETS } from "./prune-release-stage.mjs";

const tempDirs = [];

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "pwragent-prune-stage-"));
  tempDirs.push(root);
  const desktopRoot = join(root, "desktop");
  const stageDir = join(root, "release-stage");
  mkdirSync(desktopRoot, { recursive: true });
  mkdirSync(stageDir, { recursive: true });

  for (const asset of REQUIRED_STAGE_SRC_ASSETS) {
    const source = join(desktopRoot, asset);
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, `png:${asset}`);
  }
  return { desktopRoot, stageDir };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("pruneReleaseStage", () => {
  it("removes unreferenced .pnpm store, dugite/git, and unused dirs while preserving required src icons", () => {
    const { desktopRoot, stageDir } = createFixture();
    mkdirSync(join(stageDir, "node_modules/.pnpm/foo@1.0.0"), { recursive: true });
    writeFileSync(join(stageDir, "node_modules/.pnpm/foo@1.0.0/index.js"), "module.exports = 1;\n");
    mkdirSync(join(stageDir, "node_modules/foo"), { recursive: true });
    writeFileSync(join(stageDir, "node_modules/foo/index.js"), "module.exports = 1;\n");
    mkdirSync(join(stageDir, "node_modules/dugite/git/bin"), { recursive: true });
    writeFileSync(join(stageDir, "node_modules/dugite/git/bin/git"), "binary");
    writeFileSync(join(stageDir, "node_modules/dugite/index.js"), "module.exports = {};\n");
    for (const dir of ["src/main", "e2e", "docs", "eval", "renderer-layout", "native/mcp-ipc-relay"]) {
      mkdirSync(join(stageDir, dir), { recursive: true });
      writeFileSync(join(stageDir, dir, "sample.ts"), "export const x = 1;\n");
    }

    const result = pruneReleaseStage({ stageDir, desktopRoot });

    expect(result.removedPnpmStore).toBe(true);
    expect(result.removedDugiteGit).toBe(true);
    expect(result.removedDirs).toEqual(["e2e", "docs", "eval", "renderer-layout", "src"]);
    expect(existsSync(join(stageDir, "node_modules/.pnpm"))).toBe(false);
    expect(existsSync(join(stageDir, "node_modules/foo/index.js"))).toBe(true);
    expect(existsSync(join(stageDir, "node_modules/dugite/git"))).toBe(false);
    expect(existsSync(join(stageDir, "node_modules/dugite/index.js"))).toBe(true);
    expect(existsSync(join(stageDir, "src/main/sample.ts"))).toBe(false);
    expect(existsSync(join(stageDir, "e2e"))).toBe(false);
    expect(existsSync(join(stageDir, "native/mcp-ipc-relay/sample.ts"))).toBe(true);
    for (const asset of REQUIRED_STAGE_SRC_ASSETS) {
      expect(readFileSync(join(stageDir, asset), "utf8")).toBe(`png:${asset}`);
    }
  });

  it.skipIf(process.platform === "win32")(
    "refuses to remove node_modules/.pnpm if any symlink outside .pnpm points into it",
    () => {
      const { desktopRoot, stageDir } = createFixture();
      mkdirSync(join(stageDir, "node_modules/.pnpm/bar@1.0.0/node_modules/bar"), { recursive: true });
      writeFileSync(join(stageDir, "node_modules/.pnpm/bar@1.0.0/node_modules/bar/index.js"), "module.exports = 1;\n");
      symlinkSync(".pnpm/bar@1.0.0/node_modules/bar", join(stageDir, "node_modules/bar"));

      expect(() => pruneReleaseStage({ stageDir, desktopRoot })).toThrow(/symlinks into \.pnpm/);
      expect(existsSync(join(stageDir, "node_modules/.pnpm"))).toBe(true);
    },
  );
});

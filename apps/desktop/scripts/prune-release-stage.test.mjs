import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isPathWithin, pruneReleaseStage, REQUIRED_STAGE_SRC_ASSETS } from "./prune-release-stage.mjs";

const dirLinkType = process.platform === "win32" ? "junction" : "dir";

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
  it("removes unused store packages and stage files while preserving the installed lockfile and icons", () => {
    const { desktopRoot, stageDir } = createFixture();
    mkdirSync(join(stageDir, "node_modules/.pnpm/foo@1.0.0"), { recursive: true });
    writeFileSync(join(stageDir, "node_modules/.pnpm/lock.yaml"), "lockfileVersion: '9.0'\n");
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
    expect(readdirSync(join(stageDir, "node_modules/.pnpm"))).toEqual(["lock.yaml"]);
    expect(readFileSync(join(stageDir, "node_modules/.pnpm/lock.yaml"), "utf8")).toBe("lockfileVersion: '9.0'\n");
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

  it("refuses to remove node_modules/.pnpm if any symlink or Windows junction outside .pnpm points into it", () => {
    const { desktopRoot, stageDir } = createFixture();
    const target = join(stageDir, "node_modules/.pnpm/bar@1.0.0/node_modules/bar");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "index.js"), "module.exports = 1;\n");
    symlinkSync(
      process.platform === "win32" ? target : ".pnpm/bar@1.0.0/node_modules/bar",
      join(stageDir, "node_modules/bar"),
      dirLinkType,
    );

    expect(() => pruneReleaseStage({ stageDir, desktopRoot })).toThrow(/symlinks into \.pnpm/);
    expect(existsSync(join(stageDir, "node_modules/.pnpm"))).toBe(true);
  });

  it("removes a linked store without pruning its target", () => {
    const { desktopRoot, stageDir } = createFixture();
    const store = join(dirname(stageDir), "linked-store");
    mkdirSync(join(store, "foo@1.0.0"), { recursive: true });
    writeFileSync(join(store, "lock.yaml"), "lockfileVersion: '9.0'\n");
    mkdirSync(join(stageDir, "node_modules"), { recursive: true });
    const storeLink = join(stageDir, "node_modules/.pnpm");
    symlinkSync(store, storeLink, dirLinkType);

    pruneReleaseStage({ stageDir, desktopRoot });

    expect(existsSync(storeLink)).toBe(false);
    expect(readdirSync(store).sort()).toEqual(["foo@1.0.0", "lock.yaml"]);
  });

  it("detects canonicalized absolute targets through a symlinked stage ancestor and chained links", () => {
    const { desktopRoot, stageDir } = createFixture();
    const parentRoot = dirname(stageDir);
    const aliasParent = join(parentRoot, "stage-alias");
    symlinkSync(stageDir, aliasParent, dirLinkType);

    const target = join(stageDir, "node_modules/.pnpm/baz@1.0.0/node_modules/baz");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "index.js"), "module.exports = 1;\n");

    // Link through a symlink outside node_modules and via canonical absolute path
    const intermediate = join(parentRoot, "intermediate-link");
    symlinkSync(realpathSync(target), intermediate, dirLinkType);
    symlinkSync(intermediate, join(stageDir, "node_modules/baz"), dirLinkType);

    expect(() => pruneReleaseStage({ stageDir: aliasParent, desktopRoot })).toThrow(/symlinks into \.pnpm/);
    expect(existsSync(join(stageDir, "node_modules/.pnpm"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "handles dangling symlinks and ..-prefixed entries inside .pnpm without bypassing the guard",
    () => {
      const { desktopRoot, stageDir } = createFixture();
      mkdirSync(join(stageDir, "node_modules/.pnpm/..prefixed"), { recursive: true });
      symlinkSync(".pnpm/..prefixed", join(stageDir, "node_modules/dotdot-link"));
      expect(() => pruneReleaseStage({ stageDir, desktopRoot })).toThrow(/symlinks into \.pnpm/);
      expect(existsSync(join(stageDir, "node_modules/.pnpm"))).toBe(true);

      rmSync(join(stageDir, "node_modules/dotdot-link"));
      symlinkSync(".pnpm/missing@1.0.0/node_modules/missing", join(stageDir, "node_modules/dangling-into-pnpm"));
      expect(() => pruneReleaseStage({ stageDir, desktopRoot })).toThrow(/symlinks into \.pnpm/);
      expect(existsSync(join(stageDir, "node_modules/.pnpm"))).toBe(true);
    },
  );

  it("matches Windows extended-length junction targets inside .pnpm and rejects siblings", () => {
    const pnpm = "C:\\repo\\apps\\desktop\\release-stage\\node_modules\\.pnpm";
    expect(isPathWithin(pnpm, "\\\\?\\C:\\repo\\apps\\desktop\\release-stage\\node_modules\\.pnpm\\pkg", win32)).toBe(true);
    expect(isPathWithin(pnpm, "\\\\?\\C:\\repo\\apps\\desktop\\release-stage\\node_modules\\.pnpm\\..prefixed", win32)).toBe(true);
    expect(isPathWithin(pnpm, "\\\\?\\C:\\repo\\apps\\desktop\\release-stage\\node_modules\\pkg", win32)).toBe(false);
    expect(isPathWithin("\\\\server\\share\\stage\\node_modules\\.pnpm", "\\\\?\\UNC\\server\\share\\stage\\node_modules\\.pnpm\\pkg", win32)).toBe(true);
  });
});

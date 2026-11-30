import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  rmSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

// Relative paths under apps/desktop/src/ that electron-builder.yml references
// via extraResources. Everything else in src/ is TypeScript/test/asset source
// already bundled into out/ and excluded from app.asar.
export const REQUIRED_STAGE_SRC_ASSETS = [
  "src/renderer/src/assets/pwrsnap/pwrsnap-app-icon.png",
  "src/renderer/src/assets/pwrgit/pwrgit-app-icon.png",
];

// Top-level directories copied by `pnpm deploy` that electron-builder never
// packages into the app bundle. (`native/` is intentionally kept because
// beforePack compiles `native/mcp-ipc-relay/main.c`.)
const UNUSED_STAGE_DIRS = [
  "e2e",
  "docs",
  "eval",
  "renderer-layout",
  "src",
];

function findSymlinkPointingInto(dir, forbiddenTarget) {
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current)) {
      const fullPath = join(current, entry);
      if (fullPath === forbiddenTarget) continue;
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        const linkTarget = readlinkSync(fullPath);
        const resolved = resolve(dirname(fullPath), linkTarget);
        const rel = relative(forbiddenTarget, resolved);
        if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
          return { link: fullPath, target: linkTarget };
        }
      } else if (stat.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
  return null;
}

// Prunes files from a hoisted release-stage that electron-builder never packs:
// 1. Unreferenced node_modules/.pnpm left behind by pnpm 12 hoisted deploys (~865 MB)
// 2. node_modules/dugite/git (~151 MB), which beforePack unconditionally replaces
// 3. Unused source/test/doc directories copied by pnpm deploy (~96 MB), while
//    preserving the two icon PNGs under src/ referenced by electron-builder.yml.
export function pruneReleaseStage({
  stageDir,
  desktopRoot,
  removeDugiteGit = true,
}) {
  const stageRoot = resolve(stageDir);
  const nodeModulesDir = join(stageRoot, "node_modules");
  const pnpmDir = join(nodeModulesDir, ".pnpm");
  let removedPnpmStore = false;

  if (existsSync(pnpmDir)) {
    const ref = findSymlinkPointingInto(nodeModulesDir, pnpmDir);
    if (ref) {
      throw new Error(
        `Cannot prune ${pnpmDir}: ${ref.link} symlinks into .pnpm (${ref.target})`,
      );
    }
    rmSync(pnpmDir, { recursive: true, force: true });
    removedPnpmStore = true;
  }

  let removedDugiteGit = false;
  if (removeDugiteGit) {
    const dugiteGitDir = join(nodeModulesDir, "dugite", "git");
    if (existsSync(dugiteGitDir)) {
      rmSync(dugiteGitDir, { recursive: true, force: true });
      removedDugiteGit = true;
    }
  }

  const removedDirs = [];
  for (const dir of UNUSED_STAGE_DIRS) {
    const target = join(stageRoot, dir);
    if (existsSync(target)) {
      rmSync(target, { recursive: true, force: true });
      removedDirs.push(dir);
    }
  }

  const preservedAssets = [];
  for (const asset of REQUIRED_STAGE_SRC_ASSETS) {
    const source = resolve(desktopRoot, asset);
    if (!existsSync(source)) {
      throw new Error(`Missing required desktop stage asset: ${source}`);
    }
    const target = join(stageRoot, asset);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    preservedAssets.push(asset);
  }

  return {
    removedPnpmStore,
    removedDugiteGit,
    removedDirs,
    preservedAssets,
  };
}

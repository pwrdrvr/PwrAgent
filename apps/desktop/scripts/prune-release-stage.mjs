import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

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

export function stripWindowsExtendedPrefix(filePath) {
  if (filePath.startsWith("\\\\?\\UNC\\")) {
    return `\\\\${filePath.slice("\\\\?\\UNC\\".length)}`;
  }
  if (filePath.startsWith("\\\\?\\")) {
    return filePath.slice("\\\\?\\".length);
  }
  return filePath;
}

export function isPathWithin(parentDir, candidatePath, pathImpl = { relative, isAbsolute, sep }) {
  const normalizedParent = stripWindowsExtendedPrefix(parentDir);
  const normalizedCandidate = stripWindowsExtendedPrefix(candidatePath);
  const rel = pathImpl.relative(normalizedParent, normalizedCandidate);
  return rel === ""
    || (rel !== ".." && !rel.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(rel));
}

function resolveLinkTarget(fullPath, linkTarget) {
  try {
    return realpathSync(fullPath);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
    // Dangling link: canonicalize the link's parent directory when possible so
    // relative targets still compare against the canonical .pnpm path.
    let linkDir = dirname(fullPath);
    try {
      linkDir = realpathSync(linkDir);
    } catch {
      // Keep lexical parent directory when canonicalization is unavailable.
    }
    return resolve(stripWindowsExtendedPrefix(linkDir), stripWindowsExtendedPrefix(linkTarget));
  }
}

function findSymlinkPointingInto(dir, forbiddenTarget) {
  const lexicalForbidden = stripWindowsExtendedPrefix(resolve(forbiddenTarget));
  const canonicalForbidden = stripWindowsExtendedPrefix(realpathSync(forbiddenTarget));
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current)) {
      const fullPath = join(current, entry);
      if (fullPath === forbiddenTarget) continue;
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        const linkTarget = readlinkSync(fullPath);
        const resolved = resolveLinkTarget(fullPath, linkTarget);
        if (isPathWithin(canonicalForbidden, resolved) || isPathWithin(lexicalForbidden, resolved)) {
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
// 1. Unreferenced packages in node_modules/.pnpm left behind by pnpm 12
//    hoisted deploys (~865 MB), while keeping the installed dependency lockfile.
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
    // pnpm list reads this lockfile even when all installed packages are
    // hoisted. Electron-builder uses that list to collect stage dependencies.
    const entries = lstatSync(pnpmDir).isDirectory() ? readdirSync(pnpmDir) : [];
    if (entries.includes("lock.yaml")) {
      const storeEntries = entries.filter((entry) => entry !== "lock.yaml");
      for (const entry of storeEntries) {
        rmSync(join(pnpmDir, entry), { recursive: true, force: true });
      }
      removedPnpmStore = storeEntries.length > 0;
    } else {
      rmSync(pnpmDir, { recursive: true, force: true });
      removedPnpmStore = true;
    }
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

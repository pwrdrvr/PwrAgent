#!/usr/bin/env node

import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkPlatformSigningInput,
  runtimeModules,
  signingInputPaths,
} from "./check-signing-input.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const macosToolchainPaths = new Set(["apps/desktop/node_modules", "node_modules"]);
const copyOptions = {
  recursive: true,
  dereference: false,
  errorOnExist: true,
  force: false,
  verbatimSymlinks: true,
};

function pnpmStoreEntryName(targetPath, pnpmRoot) {
  const rel = relative(pnpmRoot, targetPath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.split(sep)[0];
}

// Copy only the pnpm store closure required by the macOS signing toolchain
// (electron-builder and @electron/asar) instead of the entire workspace
// node_modules tree. Verbatim symlinks preserve pnpm's relative layout while
// cpSync breaks source hard links.
function materializeMacosToolchain(sourceRoot, destination, packages) {
  const pnpmStorePath = resolve(sourceRoot, "node_modules/.pnpm");
  if (!existsSync(pnpmStorePath)) {
    throw new Error(`macOS signing toolchain requires pnpm store at ${pnpmStorePath}`);
  }
  const pnpmRoot = realpathSync(pnpmStorePath);
  const visited = new Set();
  const queue = [];

  for (const pkg of packages) {
    const sourcePkg = resolve(sourceRoot, "apps/desktop/node_modules", pkg);
    const targetPkg = resolve(destination, "apps/desktop/node_modules", pkg);
    const resolved = realpathSync(sourcePkg);
    const entryName = pnpmStoreEntryName(resolved, pnpmRoot);
    if (!entryName) {
      throw new Error(
        `macOS signing toolchain package ${pkg} must resolve inside node_modules/.pnpm (got ${resolved})`,
      );
    }
    mkdirSync(dirname(targetPkg), { recursive: true });
    cpSync(sourcePkg, targetPkg, copyOptions);
    queue.push(entryName);
  }

  while (queue.length > 0) {
    const entryName = queue.pop();
    if (visited.has(entryName)) continue;
    visited.add(entryName);

    const sourceEntry = resolve(pnpmRoot, entryName);
    const targetEntry = resolve(destination, "node_modules/.pnpm", entryName);
    mkdirSync(dirname(targetEntry), { recursive: true });
    cpSync(sourceEntry, targetEntry, copyOptions);

    const entryNodeModules = resolve(sourceEntry, "node_modules");
    if (!existsSync(entryNodeModules)) continue;
    for (const entry of readdirSync(entryNodeModules)) {
      if (entry.startsWith(".")) continue;
      const full = resolve(entryNodeModules, entry);
      const depPaths = entry.startsWith("@")
        ? readdirSync(full).map((sub) => resolve(full, sub))
        : [full];
      for (const depPath of depPaths) {
        const depReal = realpathSync(depPath);
        const depEntry = pnpmStoreEntryName(depReal, pnpmRoot);
        if (!depEntry) {
          throw new Error(
            `macOS signing toolchain dependency ${depPath} resolves outside node_modules/.pnpm (${depReal})`,
          );
        }
        if (!visited.has(depEntry)) {
          queue.push(depEntry);
        }
      }
    }
  }
}

// fs.cp copies each regular file, rather than retaining the source tree's
// hard-link graph. Windows tar.exe otherwise writes hard-link records that can
// point outside the explicit signing-input manifest.
export function materializeSigningInput(
  platform,
  destinationRoot,
  paths = signingInputPaths[platform],
  sourceRoot = repoRoot,
) {
  checkPlatformSigningInput(platform, paths, sourceRoot);
  const destination = resolve(destinationRoot);
  mkdirSync(destination, { recursive: true });
  let materializedToolchain = false;
  for (const path of paths) {
    if (platform.startsWith("macos-") && macosToolchainPaths.has(path)) {
      if (!materializedToolchain) {
        materializeMacosToolchain(sourceRoot, destination, runtimeModules);
        materializedToolchain = true;
      }
      continue;
    }
    const source = resolve(sourceRoot, path);
    const target = resolve(destination, path);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(source, target, copyOptions);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [platform, destination] = process.argv.slice(2);
  if (!platform || !destination) {
    console.error("Usage: materialize-signing-input.mjs <macos-x64|macos-arm64|windows> <destination>");
    process.exitCode = 1;
  } else {
    try {
      materializeSigningInput(platform, destination);
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}

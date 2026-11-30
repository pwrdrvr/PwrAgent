import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as vm from "node:vm";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const signingInputPaths = JSON.parse(readFileSync(
  resolve(repoRoot, "scripts/release/signing-input-paths.json"), "utf8",
));

// These are invoked by the jobs or by release.mjs as subprocesses, so they
// are roots even when no other module imports them.
const requiredPaths = {
  macos: [
    "apps/desktop/release-stage", "apps/desktop/release-stage-arm64",
    ".github/actions/select-xcode-for-actool",
    "apps/desktop/scripts/release.mjs", "apps/desktop/scripts/assemble-mac-release.mjs",
    "apps/desktop/scripts/verify-asar-contents.mjs",
    "apps/desktop/scripts/windows-release-artifacts.mjs",
    "apps/desktop/node_modules", "node_modules",
    "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
  ],
  windows: [
    "apps/desktop/release-stage", "apps/desktop/scripts/release.mjs",
    "apps/desktop/scripts/verify-asar-contents.mjs",
    "apps/desktop/scripts/windows-release-artifacts.mjs",
    "scripts/release/install-trusted-signing.ps1",
  ],
};

// The protected jobs do not install dependencies. These are the CommonJS
// entry points release.mjs uses from the extracted signing input, so loading
// them proves the staged package manager closure survived archiving.
export const runtimeModules = {
  macos: ["electron-builder", "@electron/asar"],
  windows: ["electron-builder", "@electron/asar"],
};

// Workspace packages that must never leak into the pruned macOS signing
// toolchain archive (they belong only to dev/test or already live in the
// deployed release stages).
const forbiddenMacosToolchainPrefixes = [
  "electron@",
  "playwright-core@",
  "typescript@",
];

// Parse without executing release entry points (which package apps or exit).
// Node's module parser handles multiline imports and re-exports, including
// transitive imports: every explicitly staged module is inspected.
export function checkSigningInput(paths, readSource = (path) => readFileSync(resolve(repoRoot, path), "utf8")) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error("Signing input needs a nonempty path allowlist");
  }
  const included = new Set(paths);
  for (const path of paths) {
    if (!path.endsWith(".mjs")) continue;
    const module = new vm.SourceTextModule(readSource(path), { identifier: path });
    for (const specifier of module.dependencySpecifiers) {
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) continue;
      const dependency = posix.normalize(posix.join(posix.dirname(path), specifier));
      if (!included.has(dependency)) {
        throw new Error(`${path} imports ${specifier}, but signing input omits ${dependency}`);
      }
    }
  }
}

// Archive producers and release:check use this complete platform contract,
// including roots that an import-closure check cannot discover.
export function checkPlatformSigningInput(
  platform,
  paths = signingInputPaths[platform],
  sourceRoot = repoRoot,
) {
  checkSigningInput(paths, (path) => readFileSync(resolve(sourceRoot, path), "utf8"));
  for (const path of requiredPaths[platform]) {
    if (!paths.includes(path)) throw new Error(`Signing input omits required entry point ${path}`);
  }
}

export function checkPlatformRuntimeClosure(platform, sourceRoot = repoRoot) {
  const modules = runtimeModules[platform];
  if (!modules) throw new Error(`Unknown signing-input platform ${platform}`);
  const require = createRequire(resolve(
    sourceRoot,
    "apps/desktop/release-stage/package.json",
  ));
  for (const module of modules) {
    try {
      require(module);
    } catch (error) {
      throw new Error(
        `${platform} signing input cannot load ${module} from the staged toolchain: ${error.message}`,
      );
    }
  }
  if (platform === "macos") {
    try {
      const assembleRequire = createRequire(resolve(
        sourceRoot,
        "apps/desktop/scripts/assemble-mac-release.mjs",
      ));
      const builderRequire = createRequire(assembleRequire.resolve("electron-builder/package.json"));
      const libraryRequire = createRequire(builderRequire.resolve("app-builder-lib/package.json"));
      libraryRequire("js-yaml");
    } catch (error) {
      throw new Error(
        `macos signing input cannot load js-yaml for assemble-mac-release.mjs: ${error.message}`,
      );
    }
    const pnpmStore = resolve(sourceRoot, "node_modules/.pnpm");
    if (existsSync(pnpmStore)) {
      const leaked = readdirSync(pnpmStore).filter((entry) => (
        forbiddenMacosToolchainPrefixes.some((prefix) => entry.startsWith(prefix))
      ));
      if (leaked.length > 0) {
        throw new Error(
          `macos signing input includes non-toolchain workspace packages in node_modules/.pnpm: ${leaked.join(", ")}`,
        );
      }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const paths = signingInputPaths[process.argv[2]];
    checkPlatformSigningInput(process.argv[2], paths);
    process.stdout.write(`${paths.join("\n")}\n`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

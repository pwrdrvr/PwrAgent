import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as vm from "node:vm";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const sharedPaths = JSON.parse(readFileSync(
  resolve(repoRoot, "scripts/release/signing-input-paths.json"), "utf8",
));
const stagePaths = {
  "macos-x64": "apps/desktop/release-stage-x64",
  "macos-arm64": "apps/desktop/release-stage-arm64",
  windows: "apps/desktop/release-stage",
};
export const signingInputPaths = {
  "macos-x64": [stagePaths["macos-x64"], ...sharedPaths.macos],
  "macos-arm64": [stagePaths["macos-arm64"], ...sharedPaths.macos],
  windows: sharedPaths.windows,
};

// These are invoked by the jobs or by release.mjs as subprocesses, so they
// are roots even when no other module imports them.
const requiredPaths = {
  macos: [
    ".github/actions/select-xcode-for-actool",
    "apps/desktop/scripts/release.mjs",
    "apps/desktop/scripts/verify-asar-contents.mjs",
    "apps/desktop/scripts/windows-release-artifacts.mjs",
    "apps/desktop/node_modules", "node_modules",
    "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
  ],
  windows: [
    "apps/desktop/scripts/release.mjs",
    "apps/desktop/scripts/verify-asar-contents.mjs",
    "apps/desktop/scripts/windows-release-artifacts.mjs",
    "scripts/release/install-trusted-signing.ps1",
  ],
};

// The protected jobs do not install dependencies. These are the CommonJS
// entry points release.mjs uses from the extracted signing input, so loading
// them proves the staged package manager closure survived archiving.
export const runtimeModules = ["electron-builder", "@electron/asar"];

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
  const stage = stagePaths[platform];
  for (const path of [stage, ...requiredPaths[platform === "windows" ? "windows" : "macos"]]) {
    if (!paths.includes(path)) throw new Error(`Signing input omits required entry point ${path}`);
  }
  for (const otherStage of Object.values(stagePaths)) {
    if (otherStage !== stage && paths.includes(otherStage)) {
      throw new Error(`Signing input for ${platform} includes unrelated stage ${otherStage}`);
    }
  }
}

export function checkPlatformRuntimeClosure(platform, sourceRoot = repoRoot) {
  const stage = stagePaths[platform];
  if (!stage) throw new Error(`Unknown signing-input platform ${platform}`);
  const manifest = resolve(sourceRoot, stage, "package.json");
  readFileSync(manifest);
  const require = createRequire(manifest);
  const root = realpathSync(sourceRoot);
  // Node also searches ancestor node_modules and NODE_PATH. Keep the check
  // inside the archive for both the entry points and their startup dependencies.
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      if (result.url.startsWith("node:")) return result;
      const target = realpathSync(fileURLToPath(result.url));
      const fromRoot = relative(root, target);
      if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
        throw new Error(`${specifier} resolves outside the signing input: ${target}`);
      }
      return result;
    },
  });
  try {
    for (const module of runtimeModules) {
      try {
        require(module);
      } catch (error) {
        throw new Error(
          `${platform} signing input cannot load ${module} from the staged toolchain: ${error.message}`,
        );
      }
    }
  } finally {
    hooks.deregister();
  }
  if (platform.startsWith("macos-")) {
    const pnpmStore = resolve(sourceRoot, "node_modules/.pnpm");
    if (existsSync(pnpmStore)) {
      const leaked = readdirSync(pnpmStore).filter((entry) => (
        forbiddenMacosToolchainPrefixes.some((prefix) => entry.startsWith(prefix))
      ));
      if (leaked.length > 0) {
        throw new Error(
          `${platform} signing input includes non-toolchain workspace packages in node_modules/.pnpm: ${leaked.join(", ")}`,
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

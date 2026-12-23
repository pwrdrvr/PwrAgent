import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  discoverWorkspacePackages,
  resolveWorkspacePackageSpecifier,
} from "../../../shared/workspace-resolve.mjs";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const { build } = createRequire(path.join(repoRoot, "apps/desktop/package.json"))("esbuild");

// The policy decides what a reviewer may reach, so drivers bundle the real one.
const REAL_POLICY_MODULE = "@pwragent/desktop-main/owner-runtime-policy";
const REAL_PACKAGE = "@pwragent/shared";

/**
 * Bundle an eval driver with `stub` in place of the desktop modules it imports.
 * The runtime policy, everything the policy imports, and `@pwragent/shared` are
 * pure code, so they stay real.
 */
export async function bundleDriverWithStubs({ entryPoint, outfile, stub }) {
  const workspacePackages = discoverWorkspacePackages(repoRoot);
  const desktopMain = path.join(repoRoot, "apps/desktop/src/main") + path.sep;
  const packages = path.join(repoRoot, "packages") + path.sep;
  await build({
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    // jsonc-parser's `main` is a UMD build whose relative requires do not survive bundling.
    mainFields: ["module", "main"],
    logLevel: "error",
    plugins: [{
      name: "pwragent-stubs",
      setup(builder) {
        builder.onResolve({ filter: /^@pwragent\// }, (args) => {
          const real = args.path === REAL_POLICY_MODULE
            || args.path === REAL_PACKAGE
            || args.path.startsWith(`${REAL_PACKAGE}/`)
            || args.importer.startsWith(desktopMain)
            || args.importer.startsWith(packages);
          return real
            ? { path: resolveWorkspacePackageSpecifier(args.path, repoRoot, workspacePackages) }
            : { path: "stub", namespace: "stub" };
        });
        builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: stub, loader: "js" }));
      },
    }],
  });
}

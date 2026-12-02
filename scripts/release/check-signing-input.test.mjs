import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const checker = fileURLToPath(new URL("./check-signing-input.mjs", import.meta.url));
const checkerModule = new URL("./check-signing-input.mjs", import.meta.url);
const materializerModule = new URL("./materialize-signing-input.mjs", import.meta.url);
const archiveVerifierModule = new URL("./verify-signing-input-archive.mjs", import.meta.url);

function check(code, env = process.env) {
  return spawnSync(process.execPath, [
    "--experimental-vm-modules", "--input-type=module", "-e",
    `import { checkPlatformRuntimeClosure, checkSigningInput, checkPlatformSigningInput, signingInputPaths } from ${JSON.stringify(checkerModule.href)};\n${code}`,
  ], { encoding: "utf8", env });
}

function copyWindowsSigningInputSources(input, paths) {
  const root = resolve(dirname(checker), "../..");
  for (const path of paths.filter((path) => path !== "apps/desktop/release-stage")) {
    mkdirSync(dirname(join(input, path)), { recursive: true });
    cpSync(join(root, path), join(input, path));
  }
}

function writeStagedToolchain(input, { missingSimplify = false } = {}) {
  const stage = join(input, "apps/desktop/release-stage");
  const cache = join(input, "toolchain-cache/semver");
  const nestedSemver = join(stage, "node_modules/app-builder-lib/node_modules/semver");
  mkdirSync(join(stage, "node_modules/electron-builder"), { recursive: true });
  mkdirSync(join(stage, "node_modules/app-builder-lib"), { recursive: true });
  mkdirSync(join(stage, "node_modules/@electron/asar"), { recursive: true });
  mkdirSync(join(cache, "ranges"), { recursive: true });
  mkdirSync(nestedSemver, { recursive: true });
  mkdirSync(join(nestedSemver, "ranges"), { recursive: true });
  writeFileSync(join(stage, "package.json"), "{}\n");
  writeFileSync(
    join(stage, "node_modules/electron-builder/index.js"),
    'module.exports = require("app-builder-lib");\n',
  );
  writeFileSync(
    join(stage, "node_modules/app-builder-lib/index.js"),
    'module.exports = require("./node_modules/semver");\n',
  );
  writeFileSync(join(stage, "node_modules/@electron/asar/index.js"), "module.exports = {};\n");
  writeFileSync(
    join(cache, "index.js"),
    'module.exports = require("./ranges/simplify");\n',
  );
  linkSync(join(cache, "index.js"), join(nestedSemver, "index.js"));
  if (!missingSimplify) {
    writeFileSync(join(cache, "ranges/simplify.js"), "module.exports = [];\n");
    linkSync(
      join(cache, "ranges/simplify.js"),
      join(nestedSemver, "ranges/simplify.js"),
    );
  }
  return { cache, nestedSemver, stage };
}

function materializeWindowsSigningInput(input, output) {
  return spawnSync(process.execPath, [
    "--experimental-vm-modules", "--input-type=module", "-e",
    `import { materializeSigningInput } from ${JSON.stringify(materializerModule.href)};
import { signingInputPaths } from ${JSON.stringify(checkerModule.href)};
materializeSigningInput("windows", ${JSON.stringify(output)}, signingInputPaths.windows, ${JSON.stringify(input)});`,
  ], { encoding: "utf8" });
}

function fileInode(path) {
  // Distinct 64-bit NTFS file IDs can round to the same JavaScript number.
  return statSync(path, { bigint: true }).ino;
}

function verifyWindowsSigningInputArchive(archive, mode = "quiet") {
  const options = mode === "quiet" ? "{}" : `{
  spawnTar(command, args, options) {
    if (${JSON.stringify(mode)} === "missing") return spawn("pwragent-nonexistent-tar-fixture", args, options);
    return spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(`
      import { spawnSync } from "node:child_process";
      import { writeSync } from "node:fs";
      const result = spawnSync(process.argv[1], process.argv.slice(2), { stdio: "ignore" });
      if (result.error || result.status !== 0) process.exit(90);
      for (const fd of [1, 2]) {
        for (let i = 0; i < 48; i++) writeSync(fd, "x".repeat(65536));
        writeSync(fd, "\\nfinal tar diagnostic on fd " + fd + "\\n");
      }
      if (${JSON.stringify(mode)} === "signaled") process.kill(process.pid, "SIGTERM");
      else process.exit(${mode === "failed" ? 23 : 0});
    `)}, command, ...args], options);
  },
}`;
  return spawnSync(process.execPath, [
    "--experimental-vm-modules", "--input-type=module", "-e",
    `import { spawn } from "node:child_process";
import { verifySigningInputArchive } from ${JSON.stringify(archiveVerifierModule.href)};
import { signingInputPaths } from ${JSON.stringify(checkerModule.href)};
await verifySigningInputArchive("windows", ${JSON.stringify(archive)}, signingInputPaths.windows, ${options});`,
  ], { encoding: "utf8" });
}

for (const platform of ["windows", "macos-x64", "macos-arm64"]) {
  it(`${platform} archive includes the ASAR helper and all static local imports`, () => {
    const result = spawnSync(process.execPath, ["--experimental-vm-modules", checker, platform], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.split(/\r?\n/)).toContain("apps/desktop/scripts/packaged-html-rules.mjs");
  });

  it(`${platform} rejects the beta.2 missing-helper regression`, () => {
    const result = check(`checkPlatformSigningInput("${platform}", signingInputPaths[${JSON.stringify(platform)}].filter(path => !path.endsWith("/packaged-html-rules.mjs")));`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("verify-asar-contents.mjs imports ./packaged-html-rules.mjs");
  });
}

it.each(["x64", "arm64"])("requires exactly the signing stage for macOS %s", (arch) => {
  const platform = JSON.stringify("macos-" + arch);
  const stage = "apps/desktop/release-stage-" + arch;
  const otherStage = "apps/desktop/release-stage-" + (arch === "x64" ? "arm64" : "x64");
  const missing = check(`const paths = signingInputPaths[${platform}]; checkPlatformSigningInput(${platform}, paths.filter(path => path !== ${JSON.stringify(stage)}));`);
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain(`Signing input omits required entry point ${stage}`);
  const mixed = check(`checkPlatformSigningInput(${platform}, [...signingInputPaths[${platform}], ${JSON.stringify(otherStage)}]);`);
  expect(mixed.status).toBe(1);
  expect(mixed.stderr).toContain(`includes unrelated stage ${otherStage}`);
});

it("checks transitive re-exports without executing staged scripts or reading import-like comments", () => {
  const sources = {
    "entry.mjs": 'import { x } from "./lib/helper.mjs"; process.exit(99); // import "./comment.mjs"',
    "lib/helper.mjs": 'export { x } from "../missing.mjs";',
  };
  const result = check(`const sources = ${JSON.stringify(sources)}; checkSigningInput(Object.keys(sources), path => sources[path]);`);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("lib/helper.mjs imports ../missing.mjs");
  expect(result.stderr).not.toContain("omits comment.mjs");
});

it.each(["quiet", "noisy", "failed", "missing", ...(process.platform === "win32" ? [] : ["signaled"]), "missing-runtime"])(
  "materializes and validates the extracted archive with tar mode %s", (mode) => {
    const root = resolve(dirname(checker), "../..");
    const paths = JSON.parse(readFileSync(join(root, "scripts/release/signing-input-paths.json"), "utf8")).windows;
    const temp = mkdtempSync(join(tmpdir(), "signing-input-contract-"));
    try {
      const input = join(temp, "input");
      const materialized = join(temp, "materialized");
      copyWindowsSigningInputSources(input, paths);
      const { cache, nestedSemver } = writeStagedToolchain(input);
      const cacheFile = join(cache, "index.js");
      expect(fileInode(join(nestedSemver, "index.js"))).toBe(fileInode(cacheFile));

      const copied = materializeWindowsSigningInput(input, materialized);
      expect(copied.status, copied.stderr).toBe(0);
      expect(fileInode(join(materialized, "apps/desktop/release-stage/node_modules/app-builder-lib/node_modules/semver/index.js")))
        .not.toBe(fileInode(cacheFile));
      if (mode === "missing-runtime") {
        rmSync(join(materialized, "apps/desktop/release-stage/node_modules/app-builder-lib/node_modules/semver/ranges/simplify.js"));
      }

      const archive = join(temp, "input.tgz");
      // Git for Windows' tar treats an absolute C:\\ path as a remote-host
      // archive name, so keep the test fixture's archive path relative.
      const packed = spawnSync("tar", ["-czf", "../input.tgz", ...paths], {
        cwd: materialized,
        encoding: "utf8",
      });
      expect(packed.status, packed.stderr).toBe(0);
      const verified = verifyWindowsSigningInputArchive(archive, mode);
      expect(verified.status, verified.stderr).toBe(["quiet", "noisy"].includes(mode) ? 0 : 1);
      expect(verified.stderr.length).toBeLessThan(40 * 1024);
      if (!["quiet", "missing"].includes(mode)) {
        expect(verified.stderr).toContain("tar stdout: 3145758 bytes (last 16384 bytes)");
        expect(verified.stderr).toContain("tar stderr: 3145758 bytes (last 16384 bytes)");
        expect(verified.stderr).toContain("final tar diagnostic on fd 2");
      }
      if (mode === "failed") expect(verified.stderr).toContain("tar exit 23");
      if (mode === "missing") expect(verified.stderr).toContain("ENOENT");
      if (mode === "signaled") expect(verified.stderr).toContain("signal SIGTERM");
      if (mode === "missing-runtime") expect(verified.stderr).toContain("cannot load electron-builder");
      // Cleanup happens after both completion and failure, including spawn errors.
      expect(existsSync(join(temp, "input.tgz"))).toBe(true);
      expect(readdirSync(temp).some((entry) => entry.startsWith("pwragent-windows-signing-input-"))).toBe(false);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  },
);

it("rejects a staged Windows toolchain with a missing transitive dependency", () => {
  const temp = mkdtempSync(join(tmpdir(), "signing-input-runtime-"));
  try {
    writeStagedToolchain(temp, { missingSimplify: true });
    const result = check(`checkPlatformRuntimeClosure("windows", ${JSON.stringify(temp)});`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot load electron-builder from the staged toolchain");
    expect(result.stderr).toContain("./ranges/simplify");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

function writeMacosPnpmFixture(input, paths, platform) {
  const root = resolve(dirname(checker), "../..");
  const stage = "apps/desktop/release-stage-" + platform.slice("macos-".length);
  const generated = new Set([
    stage,
    "apps/desktop/node_modules",
    "node_modules",
  ]);
  for (const path of paths.filter((entry) => !generated.has(entry))) {
    mkdirSync(dirname(join(input, path)), { recursive: true });
    cpSync(join(root, path), join(input, path), { recursive: true });
  }
  mkdirSync(join(input, stage), { recursive: true });
  writeFileSync(join(input, stage, "package.json"), "{}\n");

  const pnpm = join(input, "node_modules/.pnpm");
  const ebEntry = "electron-builder@26.18.0";
  const ablEntry = "app-builder-lib@26.18.0";
  const yamlEntry = "js-yaml@4.3.2";
  const asarEntry = "@electron+asar@4.3.2";
  const electronEntry = "electron@44.11.3";
  const playwrightEntry = "playwright-core@1.63.0";

  // Toolchain closure: electron-builder -> app-builder-lib -> js-yaml, plus @electron/asar
  mkdirSync(join(pnpm, ebEntry, "node_modules/electron-builder"), { recursive: true });
  writeFileSync(
    join(pnpm, ebEntry, "node_modules/electron-builder/package.json"),
    '{"name":"electron-builder","main":"index.js"}\n',
  );
  writeFileSync(
    join(pnpm, ebEntry, "node_modules/electron-builder/index.js"),
    'module.exports = require("app-builder-lib");\n',
  );
  symlinkSync(
    `../../${ablEntry}/node_modules/app-builder-lib`,
    join(pnpm, ebEntry, "node_modules/app-builder-lib"),
  );

  mkdirSync(join(pnpm, ablEntry, "node_modules/app-builder-lib"), { recursive: true });
  writeFileSync(
    join(pnpm, ablEntry, "node_modules/app-builder-lib/package.json"),
    '{"name":"app-builder-lib","main":"index.js"}\n',
  );
  writeFileSync(
    join(pnpm, ablEntry, "node_modules/app-builder-lib/index.js"),
    'module.exports = require("js-yaml");\n',
  );
  mkdirSync(join(pnpm, yamlEntry, "node_modules/js-yaml"), { recursive: true });
  writeFileSync(
    join(pnpm, yamlEntry, "node_modules/js-yaml/package.json"),
    '{"name":"js-yaml","main":"index.js"}\n',
  );
  writeFileSync(
    join(pnpm, yamlEntry, "node_modules/js-yaml/index.js"),
    "module.exports = { load: () => ({}) };\n",
  );
  symlinkSync(
    `../../${yamlEntry}/node_modules/js-yaml`,
    join(pnpm, ablEntry, "node_modules/js-yaml"),
  );

  mkdirSync(join(pnpm, asarEntry, "node_modules/@electron/asar"), { recursive: true });
  writeFileSync(
    join(pnpm, asarEntry, "node_modules/@electron/asar/package.json"),
    '{"name":"@electron/asar","main":"index.js"}\n',
  );
  writeFileSync(
    join(pnpm, asarEntry, "node_modules/@electron/asar/index.js"),
    "module.exports = {};\n",
  );

  // Non-toolchain workspace bloat that must be pruned out
  for (const [entry, pkg] of [[electronEntry, "electron"], [playwrightEntry, "playwright-core"]]) {
    mkdirSync(join(pnpm, entry, "node_modules", pkg), { recursive: true });
    writeFileSync(join(pnpm, entry, "node_modules", pkg, "index.js"), "module.exports = {};\n");
  }

  // apps/desktop/node_modules links into root node_modules/.pnpm
  mkdirSync(join(input, "apps/desktop/node_modules/@electron"), { recursive: true });
  symlinkSync(
    `../../../node_modules/.pnpm/${ebEntry}/node_modules/electron-builder`,
    join(input, "apps/desktop/node_modules/electron-builder"),
  );
  symlinkSync(
    `../../../../node_modules/.pnpm/${asarEntry}/node_modules/@electron/asar`,
    join(input, "apps/desktop/node_modules/@electron/asar"),
  );
  symlinkSync(
    `../../../node_modules/.pnpm/${electronEntry}/node_modules/electron`,
    join(input, "apps/desktop/node_modules/electron"),
  );
  return [asarEntry, yamlEntry].map((entry) => join(pnpm, entry, "node_modules"));
}

it.skipIf(process.platform === "win32").each(["macos-x64", "macos-arm64"])(
  "prunes the %s signing input to the electron-builder and @electron/asar closure",
  (platform) => {
    const target = JSON.stringify(platform);
    const list = check(`process.stdout.write(signingInputPaths[${target}].join("\\n"));`);
    expect(list.status, list.stderr).toBe(0);
    const paths = list.stdout.split("\n");
    const temp = mkdtempSync(join(tmpdir(), "signing-input-macos-prune-"));
    try {
      const input = join(temp, "input");
      const materialized = join(temp, "materialized");
      const ambientPaths = writeMacosPnpmFixture(input, paths, platform);
      const ambientEnv = { ...process.env, NODE_PATH: ambientPaths.join(delimiter) };

      const copied = spawnSync(process.execPath, [
        "--experimental-vm-modules", "--input-type=module", "-e",
        `import { materializeSigningInput } from ${JSON.stringify(materializerModule.href)};
import { signingInputPaths } from ${JSON.stringify(checkerModule.href)};
materializeSigningInput(${target}, ${JSON.stringify(materialized)}, signingInputPaths[${target}], ${JSON.stringify(input)});`,
      ], { encoding: "utf8" });
      expect(copied.status, copied.stderr).toBe(0);

      // Verify workspace bloat was excluded from both node_modules trees
      expect(existsSync(join(materialized, "apps/desktop/node_modules/electron"))).toBe(false);
      const stagedPnpmEntries = readdirSync(join(materialized, "node_modules/.pnpm"));
      expect(stagedPnpmEntries).toContain("electron-builder@26.18.0");
      expect(stagedPnpmEntries).toContain("app-builder-lib@26.18.0");
      expect(stagedPnpmEntries).toContain("js-yaml@4.3.2");
      expect(stagedPnpmEntries).toContain("@electron+asar@4.3.2");
      expect(stagedPnpmEntries).not.toContain("electron@44.11.3");
      expect(stagedPnpmEntries).not.toContain("playwright-core@1.63.0");

      // Pack and verify the archive in isolation
      const archive = join(temp, "macos-input.tgz");
      const packed = spawnSync("tar", ["-czf", "../macos-input.tgz", ...paths], {
        cwd: materialized,
        encoding: "utf8",
      });
      expect(packed.status, packed.stderr).toBe(0);

      const verified = spawnSync(process.execPath, [
        "--experimental-vm-modules", "--input-type=module", "-e",
        `import { verifySigningInputArchive } from ${JSON.stringify(archiveVerifierModule.href)};
import { signingInputPaths } from ${JSON.stringify(checkerModule.href)};
await verifySigningInputArchive(${target}, ${JSON.stringify(archive)}, signingInputPaths[${target}]);`,
      ], { encoding: "utf8" });
      expect(verified.status, verified.stderr).toBe(0);

      const stagedAsar = join(materialized, "apps/desktop/node_modules/@electron/asar");
      rmSync(stagedAsar);
      const missing = check(`checkPlatformRuntimeClosure(${target}, ${JSON.stringify(materialized)});`, ambientEnv);
      expect(missing.status, missing.stderr).toBe(1);
      expect(missing.stderr).toContain("cannot load @electron/asar");
      expect(missing.stderr).toContain("@electron/asar resolves outside the signing input");
      symlinkSync("../../../../node_modules/.pnpm/@electron+asar@4.3.2/node_modules/@electron/asar", stagedAsar);

      const stagedYaml = join(materialized, "node_modules/.pnpm/app-builder-lib@26.18.0/node_modules/js-yaml");
      rmSync(stagedYaml);
      const missingTransitive = check(`checkPlatformRuntimeClosure(${target}, ${JSON.stringify(materialized)});`, ambientEnv);
      expect(missingTransitive.status, missingTransitive.stderr).toBe(1);
      expect(missingTransitive.stderr).toContain("cannot load electron-builder");
      expect(missingTransitive.stderr).toContain("js-yaml resolves outside the signing input");
      symlinkSync("../../js-yaml@4.3.2/node_modules/js-yaml", stagedYaml);

      // If non-toolchain bloat leaks into node_modules/.pnpm, the closure check must reject it
      mkdirSync(join(materialized, "node_modules/.pnpm/electron@44.11.3"), { recursive: true });
      const leaked = check(`checkPlatformRuntimeClosure(${target}, ${JSON.stringify(materialized)});`);
      expect(leaked.status).toBe(1);
      expect(leaked.stderr).toContain("non-toolchain workspace packages");
      expect(leaked.stderr).toContain("electron@44.11.3");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  },
);

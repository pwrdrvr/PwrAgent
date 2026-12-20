import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { parse } from "yaml";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

test("provisions both relay targets before packaging the universal preview", () => {
  const { jobs } = parse(readFileSync(join(repoRoot, ".github/workflows/preview-build.yml"), "utf8"));
  const { steps } = jobs.preview;
  const packageIndex = steps.findIndex(({ run }) => run?.includes("package:dryrun"));
  expect(packageIndex).toBeGreaterThan(0);
  const setup = steps.slice(0, packageIndex).find(({ run }) => run?.startsWith("rustup target add "));
  expect(setup?.run.split(/\s+/)).toEqual(expect.arrayContaining(["aarch64-apple-darwin", "x86_64-apple-darwin"]));
});

const directories = [];
const signingInputPaths = JSON.parse(readFileSync(join(repoRoot, "scripts/release/signing-input-paths.json"), "utf8"));
const sources = new Set([
  "pnpm-workspace.yaml",
  "scripts/check-desktop-release-metadata.mjs",
  "scripts/release/check-signing-input.mjs",
  "scripts/release/signing-input-paths.json",
  "scripts/release/install-trusted-signing.ps1",
  "scripts/release/archive-windows-signing-input.ps1",
  "apps/desktop/package.json",
  "packages/pwragent/package.json",
  "packages/pwragent/scripts/release.mjs",
  "apps/desktop/electron-builder.yml",
  ".github/workflows/ci.yml",
  ".github/workflows/release.yml",
  ".github/workflows/preview-build.yml",
  ".github/actions/select-xcode-for-actool/action.yml",
  "docs/desktop-release-runbook.md",
  "CHANGELOG.md",
  ...Object.values(signingInputPaths).flat().filter((path) => path.endsWith(".mjs")),
]);

function fixture() {
  const local = join(repoRoot, ".local");
  mkdirSync(local, { recursive: true });
  const root = mkdtempSync(join(local, "release-metadata-test-"));
  directories.push(root);
  for (const path of sources) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(join(repoRoot, path), join(root, path));
  }
  return root;
}

function releaseFixture(desktopVersion, outpostVersion, npmChannel) {
  const root = fixture();
  const desktopPath = join(root, "apps/desktop/package.json");
  const desktop = JSON.parse(readFileSync(desktopPath, "utf8"));
  desktop.version = desktopVersion;
  writeFileSync(desktopPath, JSON.stringify(desktop));

  const outpostPath = join(root, "packages/pwragent/package.json");
  const outpost = JSON.parse(readFileSync(outpostPath, "utf8"));
  outpost.version = outpostVersion;
  outpost.publishConfig.tag = npmChannel;
  writeFileSync(outpostPath, JSON.stringify(outpost));

  writeFileSync(join(root, "CHANGELOG.md"), `# Changelog\n\n## v${desktopVersion}\n`);
  return root;
}

function replace(root, path, before, after) {
  const file = join(root, path);
  const source = readFileSync(file, "utf8");
  expect(source).toContain(before);
  writeFileSync(file, source.replace(before, after));
}

function check(root) {
  const { version } = JSON.parse(readFileSync(join(root, "apps/desktop/package.json"), "utf8"));
  return spawnSync(process.execPath, [
    join(root, "scripts/check-desktop-release-metadata.mjs"), "--tag", `v${version}`,
  ], { cwd: root, encoding: "utf8" });
}

afterEach(() => {
  directories.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});

test("accepts the current packaging contract with Linux naming delegated to its helper", () => {
  const result = check(fixture());
  expect(result.status, result.stderr).toBe(0);
});

// Outpost must match the desktop version exactly and use the npm channel for
// that version form. Each rejection changes one field of a valid release.
describe.each([
  { version: "1.5.0", otherVersion: "1.5.1", channel: "latest", otherChannel: "next" },
  { version: "1.5.0-prerelease.1", otherVersion: "1.5.0-prerelease.2", channel: "next", otherChannel: "latest" },
])("Outpost metadata for desktop v$version", ({ version, otherVersion, channel, otherChannel }) => {
  test(`accepts the matching desktop version on ${channel}`, () => {
    const result = check(releaseFixture(version, version, channel));
    expect(result.status, result.stderr).toBe(0);
  });

  test(`rejects version ${otherVersion} on the correct npm channel`, () => {
    const result = check(releaseFixture(version, otherVersion, channel));
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("Outpost release metadata: Desktop tag must match package version");
  });

  test(`rejects npm channel ${otherChannel} with the matching desktop version`, () => {
    const result = check(releaseFixture(version, version, otherChannel));
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("Outpost release metadata: publishConfig.tag must match the version channel");
  });
});

test.each([
  ...["sign", "windows-sign", "publish-release-assets"].flatMap((job) =>
    ["outpost-validate", "lint", "test", "unit-replay"].map((dependency) => ({ job, dependency })),
  ),
  ...["sign", "windows-sign"].map((job) => ({ job, dependency: "prepare" })),
  { job: "windows-sign", dependency: "windows-prepare" },
  ...["linux-package", "assemble-macos", "windows-sign"].map((dependency) => ({ job: "publish-release-assets", dependency })),
  { job: "outpost-validate", dependency: "release-preflight" },
])("rejects $job bypassing the $dependency release gate", ({ job, dependency }) => {
  const root = fixture();
  const path = ".github/workflows/release.yml";
  const workflow = readFileSync(join(root, path), "utf8");
  const jobBody = workflow.split(`\n  ${job}:\n`)[1].split(/\n  [A-Za-z0-9_-]+:\n/)[0];
  const need = `      - ${dependency}\n`;
  expect(jobBody).toContain(need);
  replace(root, path, jobBody, jobBody.replace(need, ""));
  const result = check(root);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`${job} must depend on ${dependency}`);
});

test.each(["linux-package", "windows-prepare"].flatMap((job) => [
  { job, change: "      - release-preflight" },
  { job, change: "      - outpost-validate\n      - lint" },
]))("rejects $job with unsigned work gated by $change", ({ job, change }) => {
  const root = fixture();
  const path = ".github/workflows/release.yml";
  const workflow = readFileSync(join(root, path), "utf8");
  const jobBody = workflow.split(`\n  ${job}:\n`)[1].split(/\n  [A-Za-z0-9_-]+:\n/)[0];
  const gate = "      - outpost-validate";
  expect(jobBody).toContain(gate);
  replace(root, path, jobBody, jobBody.replace(gate, change));
  const result = check(root);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`${job} must depend only on outpost-validate`);
});

test.each([
  { job: "linux-package", separator: "      # Keep these checks together.\n" },
  { job: "windows-prepare", separator: "\n" },
])("rejects an extra $job dependency after a YAML comment or blank line", ({ job, separator }) => {
  const root = fixture();
  const path = ".github/workflows/release.yml";
  const workflow = readFileSync(join(root, path), "utf8");
  const jobBody = workflow.split(`\n  ${job}:\n`)[1].split(/\n  [A-Za-z0-9_-]+:\n/)[0];
  const gate = "      - outpost-validate\n";
  replace(root, path, jobBody, jobBody.replace(gate, `${gate}${separator}      - lint\n`));
  const result = check(root);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`${job} must depend only on outpost-validate`);
});

test.each([
  ...["linux-package", "windows-prepare", "sign", "windows-sign", "publish-release-assets"]
    .map((job) => ({ job, setting: "if: always()" })),
  { job: "test", setting: "continue-on-error: true" },
  { job: "windows-sign", setting: '"if": always()' },
  { job: "test", setting: "'continue-on-error': true" },
])("rejects $job with $setting bypassing release failures", ({ job, setting }) => {
  const root = fixture();
  const path = ".github/workflows/release.yml";
  replace(root, path, `\n  ${job}:\n`, `\n  ${job}:\n    ${setting}\n`);
  const result = check(root);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`${job} must use the default job success condition and failure handling`);
});

test.each([
  ...["install-deps", "lint", "test", "prepare", "sign"].map((job) => ({ file: "release.yml", job })),
  { file: "ci.yml", job: "macos-install-deps" },
  { file: "ci.yml", job: "test-macos" },
  { file: "ci.yml", job: "desktop-e2e-macos" },
  { file: "preview-build.yml", job: "preview" },
])("rejects self-hosted Mac compute in $file $job", ({ file, job }) => {
  const root = fixture();
  const path = `.github/workflows/${file}`;
  const source = readFileSync(join(root, path), "utf8");
  const body = source.split(`\n  ${job}:\n`)[1].split(/\n  [A-Za-z0-9_-]+:\n/)[0];
  const selfHosted = body.replace("runs-on: macos-26", "runs-on: [self-hosted, macOS, ARM64]");
  expect(selfHosted).not.toBe(body);
  replace(root, path, body, selfHosted);
  const result = check(root);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`${job} must run on macos-26`);
});

test("rejects a release dependency install that downloads the cache on a hit", () => {
  const root = fixture();
  replace(root, ".github/workflows/release.yml", '          lookup-only: "true"\n', "");
  const result = check(root);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("lookup-only");
});

test.each(["windows-sign", "publish-release-assets", "publish-release-notes"])(
  "rejects %s without explicit runtime-only Node setup",
  (job) => {
    const root = fixture();
    const path = ".github/workflows/release.yml";
    const workflow = readFileSync(join(root, path), "utf8");
    const body = workflow.split(`\n  ${job}:\n`)[1].split(/\n  [A-Za-z0-9_-]+:\n/)[0];
    const runtime = body.match(/      - name: Set up Node\.js runtime only\n[\s\S]*?(?=      - )/)[0];
    replace(root, path, body, body.replace(runtime, ""));
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${job} Set up Node.js runtime only must contain`);
  },
);

test.each(["windows-sign", "publish-release-assets", "publish-release-notes"])(
  "rejects %s enabling package-manager caching in runtime-only setup",
  (job) => {
    const root = fixture();
    const path = ".github/workflows/release.yml";
    const workflow = readFileSync(join(root, path), "utf8");
    const body = workflow.split(`\n  ${job}:\n`)[1].split(/\n  [A-Za-z0-9_-]+:\n/)[0];
    replace(root, path, body, body.replace("package-manager-cache: false", "package-manager-cache: true"));
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${job} Set up Node.js runtime only must contain "package-manager-cache: false"`);
  },
);

test("rejects a release test matrix that omits half the suite", () => {
  const root = fixture();
  replace(root, ".github/workflows/release.yml", "lane: [1, 2, 3, 4]", "lane: [1, 2]");
  const result = check(root);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("test must contain \"lane: [1, 2, 3, 4]\"");
});

test.each([
  ["release.yml", "test", 4, 40],
  ["ci.yml", "test-macos", 6, 60],
])("rejects an incorrect shard divisor in %s", (file, job, lanes, wrongLanes) => {
  const root = fixture();
  const shard = "--config vitest.macos-ci.mts --shard=${{ matrix.lane }}/";
  replace(root, `.github/workflows/${file}`, `${shard}${lanes} `, `${shard}${wrongLanes} `);
  const result = check(root);
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain(`${file} ${job} Test (unit) must contain`);
});

test.each([
  ["unit_macos_lanes || '[1, 2, 3, 4, 5, 6]'", "unit_macos_lanes || '[1, 2, 3, 4]'"],
  ["--config vitest.macos-ci.mts --shard=${{ matrix.lane }}/6", "--config vitest.macos-ci.mts --shard=${{ matrix.lane }}/4"],
])("rejects a truncated full macOS CI fallback at %s", (before, after) => {
  const root = fixture();
  replace(root, ".github/workflows/ci.yml", before, after);
  const result = check(root);
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain("ci.yml test-macos");
});

test("rejects a release test step that falls back to unbalanced shards", () => {
  const root = fixture();
  replace(root, ".github/workflows/release.yml", "--config vitest.macos-ci.mts", "--config vitest.workspace.mts");
  const result = check(root);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("release.yml test Test (unit) must contain");
});

// A valid actool setting on another step cannot satisfy either unit step.
test.each([
  ["Test (unit)", 'PWRAGENT_REQUIRE_ACTOOL: "1"', 'PWRAGENT_REQUIRE_ACTOOL: "0"'],
  ["Retry failed unit tests", 'PWRAGENT_REQUIRE_ACTOOL: "1"', 'PWRAGENT_REQUIRE_ACTOOL: "0"'],
  ["Test (unit)", "DEVELOPER_DIR: ${{ steps.xcode.outputs.developer-dir }}", "DEVELOPER_DIR: /wrong/xcode"],
  ["Retry failed unit tests", "DEVELOPER_DIR: ${{ steps.xcode.outputs.developer-dir }}", "DEVELOPER_DIR: /wrong/xcode"],
])("rejects release step %s with an incorrect %s setting", (stepName, required, changed) => {
  const root = fixture();
  const path = ".github/workflows/release.yml";
  const workflow = readFileSync(join(root, path), "utf8");
  const heading = `      - name: ${stepName}\n`;
  const step = workflow.split(heading)[1].split("\n      - ")[0];
  expect(step).toContain(required);
  replace(root, path, heading + step, heading + step.replace(required, changed));
  const result = check(root);
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain(`test ${stepName} must contain ${JSON.stringify(required)}`);
});

test.each([
  ["a stale protocol version", "@pwrdrvr/codex-app-server-protocol@0.133.0"],
  ["a package-wide protocol exception", "@pwrdrvr/codex-app-server-protocol"],
  ["an organization-wide exception", "@pwrdrvr/*"],
])("rejects %s in the release age exclusions", (_name, exception) => {
  const root = fixture();
  const desktop = JSON.parse(readFileSync(join(root, "apps/desktop/package.json"), "utf8"));
  const pin = `@pwrdrvr/codex-app-server-protocol@${desktop.dependencies["@pwrdrvr/codex-app-server-protocol"]}`;
  replace(root, "pnpm-workspace.yaml", `  - '${pin}'`, `  - '${exception}'`);
  const result = check(root);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`minimumReleaseAgeExclude must contain the exact desktop protocol pin ${pin}`);
});

test("rejects a desktop protocol upgrade without its version-scoped age exception", () => {
  const root = fixture();
  const path = join(root, "apps/desktop/package.json");
  const desktop = JSON.parse(readFileSync(path, "utf8"));
  desktop.dependencies["@pwrdrvr/codex-app-server-protocol"] = "0.999.0";
  writeFileSync(path, JSON.stringify(desktop));
  const result = check(root);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("exact desktop protocol pin @pwrdrvr/codex-app-server-protocol@0.999.0");
});

test.each([
  [
    "a lost format",
    "[\"deb\", \"rpm\", \"pacman\", \"tar.gz\"]",
    "[\"deb\", \"pacman\", \"tar.gz\"]",
    "must support DEB, RPM, pacman and tar.gz",
  ],
  [
    "a lost architecture",
    "[\"x64\", \"arm64\"]",
    "[\"x64\"]",
    "must support x64 and arm64",
  ],
  [
    "an incorrect builder architecture",
    "deb: \"amd64\"",
    "deb: \"x64\"",
    "format-specific architecture names",
  ],
  [
    "a broken stable download URL",
    "return `PwrAgent-linux-${arch}.${extension}`;",
    "return `PwrAgent-${arch}.${extension}`;",
    "stable alias",
  ],
])("rejects %s in the executable artifact helper", (_name, before, after, diagnostic) => {
  const root = fixture();
  replace(root, "apps/desktop/scripts/linux-release-artifacts.mjs", before, after);
  const result = check(root);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(diagnostic);
});

test("rejects a package omitted from publication even when debug retention still includes it", () => {
  const root = fixture();
  replace(root, ".github/workflows/release.yml", "            linux-dist/*.rpm\n", "");
  const result = check(root);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Create release and publish all platform assets must contain \"linux-dist/*.rpm\"");
});

test("still rejects a signing archive that loses the reusable Linux helper", () => {
  const root = fixture();
  const path = join(root, "scripts/release/signing-input-paths.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.windows = manifest.windows.filter((entry) => !entry.endsWith("/linux-release-artifacts.mjs"));
  writeFileSync(path, JSON.stringify(manifest));
  const result = check(root);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("release.mjs imports ./linux-release-artifacts.mjs, but signing input omits");
});

test("rejects short retention on the signed inputs needed to retry macOS assembly", () => {
  const root = fixture();
  replace(root, ".github/workflows/release.yml", "          retention-days: 90\n\n  assemble-macos:",
    "          retention-days: 7\n\n  assemble-macos:");
  const result = check(root);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Upload signed macOS target must contain "retention-days: 90"');
});

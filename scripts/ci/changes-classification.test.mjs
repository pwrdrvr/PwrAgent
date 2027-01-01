import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const workflow = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8");
const step = workflow.split("      - name: Classify changed files\n")[1].split("\n  install-deps:")[0];
const source = step.split("          script: |\n")[1].split("\n").map((line) => line.slice(12)).join("\n");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

const prBase = "3".repeat(40);
const prHead = "4".repeat(40);
const prMerge = "5".repeat(40);
function mergeGit(paths, parents = [prBase, prHead]) {
  return (_program, [command, ...args]) => {
    if (command === "show" && args.at(-1) === prMerge) {
      return Buffer.from(parents.join(" ") + "\n");
    }
    if (command === "diff" && args.includes("--no-renames")
      && args.slice(-3).join(" ") === `${prBase} ${prMerge} --`) {
      return Buffer.from([...new Set(paths)].map((path) => `${ordinaryEdit}\0${path}\0`).join(""));
    }
    throw new Error(`unexpected Git command: ${command} ${args.join(" ")}`);
  };
}

async function classify(files, {
  event = "pull_request", ref, reportedCount = files.length, lookupError, labels = [], labelError,
  before = "1111111111111111111111111111111111111111",
  after = "2222222222222222222222222222222222222222",
  compareError, forced, git = mergeGit(files.flatMap((file) => [file.filename, file.previous_filename].filter(Boolean))),
} = {}) {
  const outputs = {};
  let lookupCalls = 0;
  let summaryRaw = "";
  const summary = {
    addHeading() { return this; },
    addTable() { return this; },
    addRaw(text) { summaryRaw += text; return this; },
    async write() {},
  };
  const listFiles = () => {};
  const listLabelsOnIssue = () => {};
  const compareCommitsWithBasehead = async () => {
    if (compareError) throw compareError;
    return { data: { files } };
  };
  await new AsyncFunction("core", "context", "github", "require", source)(
    { setOutput: (name, value) => { outputs[name] = value; }, notice() {}, summary },
    { eventName: event, ref, sha: prMerge,
      payload: { pull_request: { changed_files: reportedCount, head: { sha: prHead } }, before, after, forced },
      repo: { owner: "fixture", repo: "fixture" }, issue: { number: 1 } },
    { rest: { pulls: { listFiles }, issues: { listLabelsOnIssue }, repos: { compareCommitsWithBasehead } }, paginate: async (method) => {
      lookupCalls++;
      if (method === listLabelsOnIssue) {
        if (labelError) throw labelError;
        return labels.map((name) => ({ name }));
      }
      if (method !== listFiles) throw new Error("unexpected lookup");
      if (lookupError) throw lookupError;
      return files;
    } },
    (name) => {
      expect(name).toBe("node:child_process");
      return { execFileSync: git };
    },
  );
  for (const name of [
    "ios", "code_impacting", "plan_tests", "docs_only", "full_platforms",
    "macos_native", "windows_native", "deps_changed", "e2e_needs_plan", "main_push",
    "a11y", "windows_e2e", "e2e_only", "relay_tests",
  ]) {
    expect(outputs[name], `${name} output`).toMatch(/^(true|false)$/);
  }
  return {
    ios: outputs.ios === "true",
    fullCi: outputs.code_impacting === "true",
    planTests: outputs.plan_tests === "true",
    fullPlatforms: outputs.full_platforms === "true",
    macosNative: outputs.macos_native === "true",
    windowsNative: outputs.windows_native === "true",
    relayTests: outputs.relay_tests === "true",
    depsChanged: outputs.deps_changed === "true",
    e2eNeedsPlan: outputs.e2e_needs_plan === "true",
    mainPush: outputs.main_push === "true",
    a11y: outputs.a11y === "true",
    windowsE2e: outputs.windows_e2e === "true",
    e2eOnly: outputs.e2e_only === "true",
    summaryRaw,
    lookupCalls,
  };
}

// The policy model assigns classes to fixture paths. Execute the workflow's
// actual script against every rename direction and every mixed-file pair.
const paths = [
  { path: "docs/operator.json", product: false },
  { path: "README.MD", product: false },
  { path: ".agents/skills/example/SKILL.md", product: false },
  { path: ".agents/skills/example/agents/openai.yaml", product: false },
  { path: ".agents/skills/example/scripts/tool.py", product: false },
  { path: ".agents/skills/example/tests/tool.test.mjs", product: false },
  { path: ".agents/skills-other/tool.py", product: true },
  { path: ".agents/scripts/tool.py", product: true },
  { path: "scripts/tool.test.mjs", product: true },
  { path: "apps/ios/Assets.xcassets/AppIcon.appiconset/Contents.json", product: false, ios: true },
  { path: "apps/ios/PwrAgent.xcodeproj/project.pbxproj", product: false, ios: true },
  { path: "apps/ios/Signing.xcconfig", product: false, ios: true },
  { path: "apps/ios/client.ts", product: false, ios: true },
  { path: "apps/ios/PwrAgent.swift", product: false, ios: true },
  { path: "apps/ios/Web/style.css", product: false, ios: true },
  { path: "scripts/connect-iphone.test.ts", product: false, ios: true },
  { path: "scripts/connect-iphone-images.test.ts", product: false, ios: true },
  { path: "scripts/connect-iphone-files.test.ts", product: false, ios: true },
  { path: "scripts/connect-iphone-saved.test.ts", product: false, ios: true },
  { path: "scripts/connect-ios-saved.property.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-saved.dst.property.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-screens.dst.property.test.mjs", product: false, ios: true },
  { path: "scripts/ios-saved.test.mjs", product: false, ios: true },
  { path: "scripts/ios-saved-fixture.mjs", product: false, ios: true },
  { path: "scripts/fixtures/ios-saved-main.swift", product: false, ios: true },
  { path: "scripts/connect-ios-images.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-files.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-settings.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-settings.dst.property.test.mjs", product: false, ios: true },
  { path: "scripts/connect-iphone-settings.test.ts", product: false, ios: true },
  { path: "scripts/connect-ios-carriers.property.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-recovery.dst.property.test.mjs", product: false, ios: true },
  { path: "scripts/ios-connect.test.mjs", product: false, ios: true },
  { path: "scripts/fixtures/ios-connect-main.swift", product: false, ios: true },
  { path: "scripts/fixtures/ios17-webkit.js", product: false, ios: true },
  { path: "scripts/connect-iphone-relay.test.ts", product: false, ios: true },
  { path: "scripts/connect-ios-draft-images.dst.property.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-inbox.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-inbox.property.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-inbox-detail.property.test.mjs", product: false, ios: true },
  { path: "scripts/ios-inbox-fixture.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-workflows.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-catalog.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-todo-card.property.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-gateway.dst.property.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-seams.dst.property.test.mjs", product: false, ios: true },
  { path: "scripts/ios-workflow-fixture.mjs", product: false, ios: true },
  { path: "scripts/ios-turn-fixture.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-voice.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-voice.dst.property.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-voice-ending.property.test.mjs", product: false, ios: true },
  { path: "scripts/connect-voice-line.dst.property.test.mjs", product: false, ios: true },
  { path: "scripts/ios-voice-fixture.mjs", product: false, ios: true },
  { path: "scripts/connect-ios.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios.property.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-launch.property.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-transcript.property.test.mjs", product: false, ios: true },
  { path: "scripts/connect-ios-times.property.test.mjs", product: false, ios: true },
  { path: "apps/ios/README.md", product: false },
  { path: "apps/ios/package.json", product: true, ios: true },
  { path: "apps/ios-other/AppIcon.png", product: true },
  { path: "apps/desktop/build/icon.icon/Assets/glyph.png", product: true, ios: true },
  { path: ".github/actions/select-xcode-for-actool/action.yml", product: true, ios: true },
  { path: ".github/workflows/ci.yml", product: true, ios: true },
  { path: "apps/desktop/src/main/index.ts", product: true },
  { path: "package.json", product: true },
];

it("matches the policy model for additions, modifications, deletions, renames and mixed changes", async () => {
  for (const current of paths) {
    for (const status of ["added", "modified", "removed"]) {
      expect(await classify([{ filename: current.path, status }]), `${status}: ${current.path}`)
        .toMatchObject({ fullCi: current.product, ios: !!current.ios });
    }
    for (const previous of paths) {
      const expected = { fullCi: current.product || previous.product, ios: !!(current.ios || previous.ios) };
      expect(await classify([{ filename: current.path, previous_filename: previous.path, status: "renamed" }]),
        `${previous.path} -> ${current.path}`).toMatchObject(expected);
      expect(await classify([{ filename: current.path }, { filename: previous.path }]),
        `${previous.path} + ${current.path}`).toMatchObject(expected);
    }
  }
});

it("fails closed for missing or incomplete provider data", async () => {
  const files = [{ filename: ".agents/skills/example/tool.py" }];
  expect((await classify([])).fullCi).toBe(true);
  expect((await classify(files, { reportedCount: 2 })).fullCi).toBe(true);
  expect((await classify(files, { lookupError: new Error("provider unavailable") })).fullCi).toBe(true);
  expect(await classify([{ filename: "apps/ios/client.ts", status: "renamed" }]))
    .toMatchObject({ fullPlatforms: true, ios: true });
});

it("always runs full CI for non-PR events without a changed-file lookup", async () => {
  for (const event of ["push", "schedule", "workflow_dispatch"]) {
    expect(await classify([], { event })).toEqual({
      ios: true, fullCi: true, planTests: false, fullPlatforms: true, macosNative: true, windowsNative: true,
      depsChanged: true, e2eNeedsPlan: false, mainPush: false, a11y: true, windowsE2e: true,
      e2eOnly: false, relayTests: true, summaryRaw: "", lookupCalls: 0,
    });
  }
});

it("plans main pushes with native platform scoping and keeps release pushes full", async () => {
  const mainPortable = await classify([{ filename: "apps/desktop/src/main/index.ts" }], { event: "push", ref: "refs/heads/main", forced: false });
  expect(mainPortable).toMatchObject({
    ios: false, planTests: true, fullCi: true, fullPlatforms: false, macosNative: true, windowsNative: true,
    depsChanged: false, e2eNeedsPlan: true, mainPush: true, a11y: true, windowsE2e: false,
  });
  const mainDeps = await classify([{ filename: "pnpm-lock.yaml" }], { event: "push", ref: "refs/heads/main" });
  expect(mainDeps.depsChanged).toBe(true);
  const mainCompareFailed = await classify([], { event: "push", ref: "refs/heads/main", compareError: new Error("rate limited") });
  expect(mainCompareFailed).toMatchObject({ ios: true, fullCi: true, depsChanged: true });
  const release = await classify([], { event: "push", ref: "refs/heads/releases/next" });
  expect(release).toMatchObject({ planTests: false, fullPlatforms: true, macosNative: true, windowsNative: true, a11y: true, windowsE2e: true });
});

// Main push skips require an independent check against the Git trees.
const releasePaths = ["CHANGELOG.md", "apps/desktop/package.json", "packages/pwragent/package.json"];
const oldBlob = "a".repeat(40);
const newBlob = "b".repeat(40);
const ordinaryEdit = `:100644 100644 ${oldBlob} ${newBlob} M`;
const manifest = (version, fields = {}) => JSON.stringify({ version, ...fields }, null, 2) + "\n";

function classifyReleasePush(paths, options = {}) {
  const {
    header = ordinaryEdit, beforeText = manifest("1.6.19"), afterText = manifest("1.6.20"),
    ref = "refs/heads/main", reportedPaths = paths, forced, gitError,
  } = options;
  const git = (_program, [command, ...args]) => {
    if (gitError) throw gitError;
    if (command === "fetch") return Buffer.alloc(0);
    if (command === "diff") {
      return Buffer.from(paths.map((path) => `${header}\0${path}\0`).join(""));
    }
    if (command === "cat-file") {
      expect(args).toEqual(["blob", args[1]]);
      expect([oldBlob, newBlob]).toContain(args[1]);
      return Buffer.from(args[1] === oldBlob ? beforeText : afterText);
    }
    throw new Error(`unexpected Git command: ${command}`);
  };
  return classify(reportedPaths.map((filename) => ({ filename, status: "modified" })), {
    event: "push", ref, forced, git,
  });
}

// The icon PR reuses an existing desktop asset without modifying it.
const iconPr = ["apps/ios/PwrAgent.xcodeproj/project.pbxproj", "apps/ios/README.md", "scripts/connect-iphone.test.ts"];
const iosOnly = {
  ios: true, fullCi: false, planTests: false, fullPlatforms: false, depsChanged: false, e2eNeedsPlan: false,
  macosNative: false, windowsNative: false, windowsE2e: false, a11y: false,
};

it("runs only iOS for the icon PR unless a shared input or a full-suite override requires more", async () => {
  const files = iconPr.map((filename) => ({ filename, status: "modified" }));
  expect(await classify(files)).toMatchObject({ ...iosOnly, summaryRaw: expect.stringContaining("iOS only") });
  expect(await classify([...files, { filename: "apps/desktop/build/icon.icon/icon.json" }]))
    .toMatchObject({ ios: true, fullCi: true, macosNative: true });
  for (const options of [{ labels: ["ci:full"] }, { reportedCount: 4 }, { lookupError: new Error("offline") }]) {
    expect(await classify(files, options)).toMatchObject({ ios: true, fullCi: true, fullPlatforms: true });
  }
});

it("rejects an iOS-only exemption when the tested merge disagrees with an equal-sized live PR", async () => {
  const files = iconPr.map((filename) => ({ filename }));
  for (const git of [
    mergeGit(["apps/desktop/src/main/index.ts", ...iconPr.slice(1)]),
    mergeGit(["apps/ios/client.ts", ...iconPr.slice(1)]),
    mergeGit(iconPr, [prBase]),
    mergeGit(iconPr, [prBase, prMerge]),
    () => { throw new Error("missing merge"); },
  ]) {
    expect(await classify(files, { git })).toMatchObject({ ios: true, fullCi: true, fullPlatforms: true });
  }
  expect(jobSection("changes")).toContain("fetch-depth: 2");
});

it("keeps explicit desktop checks and their planner enabled on iOS-only PRs", async () => {
  for (const labels of [["ci:a11y"], ["ci:windows-e2e"], ["ci:a11y", "ci:windows-e2e"], ["ci:windows-shutdown-diagnostics"]]) {
    expect(await classify(iconPr.map((filename) => ({ filename })), { labels }), labels.join("+")).toMatchObject({
      ios: true, fullCi: true, planTests: true, fullPlatforms: false, macosNative: false,
      a11y: labels.includes("ci:a11y"), windowsE2e: labels.includes("ci:windows-e2e"),
    });
  }
});

it("runs both job groups for every shared input to the actual Safari bundle on PRs and main", async () => {
  const { metafile } = await build({
    absWorkingDir: root, entryPoints: ["apps/ios/client.ts"], bundle: true, platform: "browser",
    target: "safari18", write: false, metafile: true,
  });
  const shared = Object.keys(metafile.inputs).filter((path) => path.startsWith("packages/"));
  expect(shared).toContain("packages/shared/src/contracts/pwf3.ts");
  for (const filename of shared) {
    const expected = { ios: true, fullCi: true };
    expect(await classify([{ filename }]), filename).toMatchObject(expected);
    expect(await classifyReleasePush([filename], { forced: false }), filename).toMatchObject(expected);
  }
});

it("runs the playback properties in the iPhone job for iOS-only changes", () => {
  expect(jobSection("ios")).toMatch(/run: pnpm exec vitest run .*scripts\/connect-ios-voice-ending\.property\.test\.mjs/u);
});

it("runs each Connect iOS suite in the iPhone job even when the workspace tests are skipped", async () => {
  const suites = readdirSync(resolve(root, "scripts"))
    .filter(name => name.startsWith("connect-ios") && name.endsWith(".test.mjs"))
    .map(name => "scripts/" + name);
  const command = jobSection("ios").split("pnpm exec vitest run")[1].split("\n      - name:")[0];
  const args = new Set(command.split(/\s+/));
  expect(suites).toContain("scripts/connect-ios.test.mjs");
  expect(suites.filter(path => !args.has(path))).toEqual([]);
  for (const filename of suites) {
    expect(await classify([{ filename }]), filename).toMatchObject({ ios: true });
    expect(await classifyReleasePush([filename], { forced: false }), filename).toMatchObject({ ios: true });
  }
});

it("keeps lint and typechecking in the required iPhone job when the workspace skips Lint", () => {
  const job = jobSection("ios");
  expect(job).toContain("if: needs.changes.outputs.code_impacting == 'false'");
  expect(job).toContain("node node_modules/typescript-native/bin/tsc --project apps/ios");
  for (const check of ["oxlint", "property-budget", "codex-storage"]) {
    expect(job).toContain(`pnpm lint:${check}`);
  }
});

it("requires a complete verified iOS-only diff before skipping product jobs on main", async () => {
  const push = (paths, options) => classifyReleasePush(paths, { forced: false, ...options });
  expect(await push(iconPr)).toMatchObject({ ...iosOnly, mainPush: true });
  for (const options of [{ forced: true }, { gitError: new Error("unavailable") },
    { ref: "refs/heads/releases/test" }, { reportedPaths: Array(300).fill(iconPr[0]) }]) {
    expect(await push(iconPr, options)).toMatchObject({ ios: true, fullCi: true });
  }
  const mixed = [...iconPr, "packages/shared/src/index.ts"];
  expect(await push(mixed)).toMatchObject({ ios: true, fullCi: true });
  expect(await push(mixed, { reportedPaths: iconPr })).toMatchObject({ ios: true, fullCi: true });
  expect(await push(["apps/desktop/src/main/index.ts"])).toMatchObject({ ios: false, fullCi: true });
});

it("skips product jobs for every nonempty combination of main release metadata edits", async () => {
  for (const mask of [1, 2, 3, 4, 5, 6, 7]) {
    const paths = releasePaths.filter((_path, index) => mask & (1 << index));
    expect(await classifyReleasePush(paths), paths.join(", ")).toMatchObject({
      fullCi: false, planTests: false, fullPlatforms: false, depsChanged: false,
      macosNative: false, windowsNative: false, mainPush: true, a11y: false,
    });
  }
  expect((await classifyReleasePush(releasePaths, {
    beforeText: manifest("1.7.0-alpha.0", { publishConfig: { tag: "next" } }),
    afterText: manifest("1.7.0-beta.0", { publishConfig: { tag: "next" } }),
  })).fullCi).toBe(false);
});

it("runs main product jobs if the release metadata proof finds another edit or is unavailable", async () => {
  const paths = releasePaths;
  const cases = [
    { afterText: manifest("1.6.20", { dependencies: { example: "2.0.0" } }) },
    { afterText: manifest("1.6.20", { scripts: { build: "new-command" } }) },
    { afterText: manifest("1.6.20", { publishConfig: { tag: "latest" } }) },
    { afterText: manifest("not a version") },
    { afterText: '{\n  "version": "1.6.20",\n' },
    { header: `:100644 100755 ${oldBlob} ${newBlob} M` },
    { forced: true },
    { gitError: new Error("base commit unavailable") },
  ];
  for (const options of cases) {
    expect(await classifyReleasePush(paths, options), JSON.stringify(options)).toMatchObject({
      fullCi: true, planTests: true, depsChanged: true, macosNative: true, windowsNative: true,
    });
  }
  const hiddenSource = [...paths, "apps/desktop/src/main/index.ts"];
  expect((await classifyReleasePush(hiddenSource)).fullCi).toBe(true);
  expect(await classifyReleasePush(hiddenSource, { reportedPaths: ["CHANGELOG.md"] })).toMatchObject({
    fullCi: true, depsChanged: true,
  });
  expect((await classifyReleasePush([], { reportedPaths: paths })).fullCi).toBe(true);
  expect((await classifyReleasePush(paths, { reportedPaths: Array(300).fill(paths[0]) })).fullCi).toBe(true);
});

it("runs full CI for release refs even when the only edits are release metadata", async () => {
  for (const ref of ["refs/heads/releases/1.6", "refs/tags/v1.6.20", "refs/tags/v1.6.21-beta.0"]) {
    expect(await classifyReleasePush(releasePaths, { ref })).toMatchObject({
      fullCi: true, fullPlatforms: true, macosNative: true, windowsNative: true,
    });
  }
});

// Policy model for platform-specific paths: macOS-only paths set `macos_native`
// without running Windows-only native suites, Windows-only paths set
// `windows_native` without running macOS suites, and shared native paths set
// both. `ci:full` and untrusted lookups still set `full_platforms`.
const platformPaths = [
  { path: "pnpm-lock.yaml", macos: true, windows: true },
  { path: "apps/desktop/e2e/get-started.spec.ts", macos: true, windows: true },
  { path: "apps/desktop/e2e/fixtures/detached-profile-instances.ts", macos: true, windows: true },
  { path: "apps/desktop/e2e/visual-regression.spec.ts", macos: true, windows: false },
  { path: "apps/desktop/e2e/visual-regression.spec.ts-snapshots/pending-approval-darwin.webp", macos: true, windows: false },
  { path: "apps/desktop/e2e/macos-window-activation.spec.ts", macos: true, windows: false },
  { path: "apps/desktop/e2e/windows-titlebar-hover.spec.ts", macos: false, windows: true },
  { path: "apps/desktop/e2e/electron-launcher-ownership.spec.ts", macos: false, windows: true },
  { path: "apps/desktop/native/dock-tile-plugin/main.m", macos: true, windows: false },
  { path: "apps/desktop/native/mcp-ipc-relay/src/lib.rs", macos: true, windows: true },
  { path: "apps/desktop/native/mcp-stdio-relay/Cargo.lock", macos: true, windows: false },
  { path: "apps/desktop/native/windows-job-launcher/main.c", macos: false, windows: true },
  { path: "apps/desktop/build/icon.icon/icon.json", macos: true, windows: false },
  { path: "scripts/ci/macos-e2e-run-lane.sh", macos: true, windows: false },
  { path: "apps/desktop/scripts/app-icon.test.mjs", macos: true, windows: false },
  { path: "apps/desktop/scripts/generate-macos-app-icon.swift", macos: true, windows: false },
  { path: "apps/desktop/scripts/build-dock-tile-plugin.mjs", macos: true, windows: false },
  { path: "apps/desktop/scripts/afterpack-sign-dock-tile-plugin.mjs", macos: true, windows: false },
  { path: "apps/desktop/scripts/macos-dryrun-signing.test.mjs", macos: true, windows: false },
  { path: "apps/desktop/scripts/assemble-mac-release.mjs", macos: true, windows: false },
  { path: "apps/desktop/scripts/windows-build.mjs", macos: false, windows: true },
  { path: "apps/desktop/scripts/release.mjs", macos: false, windows: false },
  { path: "apps/desktop/src/main/themed-dock-icon.swift-notes.ts", macos: false, windows: false },
  { path: "apps/desktop/native/dock-tile-plugin/README.md", macos: false, windows: false },
  { path: "packages/pnpm-lock.yaml", macos: false, windows: false },
  { path: "apps/desktop/e2e/thread-view.spec.ts", macos: false, windows: false },
  { path: "apps/desktop/src/main/index.ts", macos: false, windows: false },
  { path: "scripts/ci/flake-report.mjs", macos: false, windows: false },
  { path: ".github/workflows/ci.yml", macos: false, windows: false },
  { path: "docs/operator.md", macos: false, windows: false },
];
const isDoc = (path) => path.startsWith("docs/") || path.toLowerCase().endsWith(".md");

it("runs the Rust relay tests for changes on either side of a rename and full CI", async () => {
  const relay = "apps/desktop/native/mcp-stdio-relay/src/unix.rs";
  const unrelated = "apps/desktop/src/main/index.ts";
  expect((await classify([{ filename: relay }])).relayTests).toBe(true);
  expect((await classify([{ filename: unrelated, previous_filename: relay }])).relayTests).toBe(true);
  expect((await classify([{ filename: unrelated }])).relayTests).toBe(false);
  expect((await classify([{ filename: unrelated }], { labels: ["ci:full"] })).relayTests).toBe(true);
});

it("separates macOS-native and Windows-native path triggers accurately", async () => {
  for (const current of platformPaths) {
    for (const previous of [undefined, ...platformPaths]) {
      const file = { filename: current.path, ...(previous ? { previous_filename: previous.path } : {}) };
      const expectedMacos = current.macos || previous?.macos === true;
      const expectedWindows = current.windows || previous?.windows === true;
      const name = `${previous?.path ?? "(new)"} -> ${current.path}`;
      const single = await classify([file]);
      expect(single.macosNative, `macos ${name}`).toBe(expectedMacos);
      expect(single.windowsNative, `windows ${name}`).toBe(expectedWindows);
      expect(single.fullPlatforms, `fullPlatforms ${name}`).toBe(false);
      const mixed = await classify([file, { filename: "apps/desktop/src/main/index.ts" }]);
      expect(mixed.macosNative, `mixed macos ${name}`).toBe(expectedMacos);
      expect(mixed.windowsNative, `mixed windows ${name}`).toBe(expectedWindows);
    }
  }
});

it("runs the full cross-platform suite on PRs only with ci:full or when a lookup is untrustworthy", async () => {
  const labelSets = [[], ["ci:full"], ["ci:windows-package"], ["ci:full", "dependencies"], ["CI:FULL"], ["ci:full-ish"]];
  const fileSets = [
    [{ filename: "apps/desktop/src/main/index.ts" }],
    [{ filename: "docs/operator.md" }],
    [{ filename: "docs/operator.md" }, { filename: "package.json" }],
    [{ filename: "docs/operator.md" }, { filename: "pnpm-lock.yaml" }],
  ];
  for (const labels of labelSets) {
    const labelled = labels.includes("ci:full");
    for (const files of fileSets) {
      const product = files.some(({ filename }) => !isDoc(filename));
      const macos = files.some(({ filename }) => platformPaths.find((p) => p.path === filename)?.macos);
      for (const failure of ["none", "labels", "files", "count"]) {
        const result = await classify(files, {
          labels,
          labelError: failure === "labels" ? new Error("labels unavailable") : undefined,
          lookupError: failure === "files" ? new Error("files unavailable") : undefined,
          reportedCount: failure === "count" ? files.length + 1 : files.length,
        });
        const untrusted = failure !== "none";
        const name = `${labels.join("+") || "no labels"}, ${files.map((f) => f.filename).join("+")}, failure=${failure}`;
        expect(result.fullPlatforms, name).toBe(labelled || untrusted);
        expect(result.macosNative, name).toBe(labelled || untrusted || macos);
        expect(result.fullCi, name).toBe(product || labelled || untrusted);
        if (result.fullPlatforms) expect(result.fullCi, name).toBe(true);
      }
    }
  }
});

// Policy model for the accessibility audit: a PR runs `a11y.spec.ts` only with
// `ci:full` or `ci:a11y`, when it adds, edits, removes or renames that spec,
// or when a lookup the script cannot trust fails. Every other event runs it.
it("runs the accessibility audit on PRs only when labelled, when the spec changes, or with the full matrix", async () => {
  const spec = "apps/desktop/e2e/a11y.spec.ts";
  const labelSets = [[], ["ci:a11y"], ["ci:full"], ["ci:a11y", "dependencies"], ["CI:A11Y"], ["ci:a11y-ish"], ["ci:windows-package"]];
  const fileSets = [
    [{ filename: "apps/desktop/src/renderer/src/styles/app.css" }],
    [{ filename: spec }],
    [{ filename: spec, status: "removed" }],
    [{ filename: "apps/desktop/e2e/a11y-surfaces.spec.ts", previous_filename: spec, status: "renamed" }],
    [{ filename: spec, previous_filename: "apps/desktop/e2e/old-a11y.spec.ts", status: "renamed" }],
    [{ filename: "apps/desktop/e2e/thread-view.spec.ts" }, { filename: spec }],
    [{ filename: "apps/desktop/e2e/a11y.spec.ts-notes.md" }],
    [{ filename: "apps/desktop/e2e/fixtures/a11y.spec.ts" }],
    [{ filename: "pnpm-lock.yaml" }],
    [{ filename: "docs/operator.md" }],
  ];
  for (const labels of labelSets) {
    for (const files of fileSets) {
      const changesSpec = files.some((file) => file.filename === spec || file.previous_filename === spec);
      for (const failure of ["none", "labels", "files", "count"]) {
        const result = await classify(files, {
          labels,
          labelError: failure === "labels" ? new Error("labels unavailable") : undefined,
          lookupError: failure === "files" ? new Error("files unavailable") : undefined,
          reportedCount: failure === "count" ? files.length + 1 : files.length,
        });
        const name = `${labels.join("+") || "no labels"}, ${files.map((f) => f.filename).join("+")}, failure=${failure}`;
        const expected = labels.includes("ci:a11y") || labels.includes("ci:full") || changesSpec
          || failure !== "none" || result.fullPlatforms;
        expect(result.a11y, name).toBe(expected);
      }
    }
  }
});

it("runs full Windows Desktop E2E on PRs when ci:windows-e2e, ci:full, or an untrusted lookup triggers it", async () => {
  const labelSets = [[], ["ci:windows-e2e"], ["ci:full"], ["ci:windows-e2e", "dependencies"], ["CI:WINDOWS-E2E"], ["ci:windows-e2e-ish"], ["ci:a11y"]];
  const fileSets = [
    [{ filename: "apps/desktop/src/main/index.ts" }],
    [{ filename: "apps/desktop/e2e/thread-view.spec.ts" }],
    [{ filename: "pnpm-lock.yaml" }],
    [{ filename: "docs/operator.md" }],
  ];
  for (const labels of labelSets) {
    for (const files of fileSets) {
      for (const failure of ["none", "labels", "files", "count"]) {
        const result = await classify(files, {
          labels,
          labelError: failure === "labels" ? new Error("labels unavailable") : undefined,
          lookupError: failure === "files" ? new Error("files unavailable") : undefined,
          reportedCount: failure === "count" ? files.length + 1 : files.length,
        });
        const name = `${labels.join("+") || "no labels"}, ${files.map((f) => f.filename).join("+")}, failure=${failure}`;
        const expected = labels.includes("ci:windows-e2e") || labels.includes("ci:full")
          || failure !== "none" || result.fullPlatforms;
        expect(result.windowsE2e, name).toBe(expected);
      }
    }
  }
  const labeled = await classify([{ filename: "apps/desktop/src/main/index.ts" }], { labels: ["ci:windows-e2e"] });
  expect(labeled.summaryRaw).toContain("Windows Desktop E2E runs in full here");
  expect(labeled.summaryRaw).not.toContain("Windows-native E2E run on `main`");
  const unlabeled = await classify([{ filename: "apps/desktop/src/main/index.ts" }], { labels: [] });
  expect(unlabeled.summaryRaw).toContain("Windows-native E2E run on `main`");
  const planJob = jobSection("pr-test-impact-plan");
  expect(planJob).toContain("WINDOWS_E2E_REQUESTED: ${{ needs.changes.outputs.windows_e2e }}");
  expect(planJob).toContain("WINDOWS_DIAGNOSTICS: ${{ contains(github.event.pull_request.labels.*.name, 'ci:windows-shutdown-diagnostics') }}");
});

it("reads labels live rather than from the event payload", () => {
  expect(source).toContain("github.rest.issues.listLabelsOnIssue");
  expect(source).not.toMatch(/payload\.pull_request\.labels/);
});

const jobSection = (job) => workflow.split(`\n  ${job}:\n`)[1].split(/\n  [a-z][a-z0-9-]*:\n/)[0];

it("gates every cross-platform job on the classifier and nothing else on it", () => {
  const gated = ["windows-renderer-packages", "macos-install-deps", "test-macos", "desktop-e2e-macos", "windows-e2e"];
  const jobs = [...workflow.matchAll(/\n  ([a-z][a-z0-9-]*):\n/g)].map((match) => match[1])
    .filter((job) => job !== "changes");
  for (const job of jobs) {
    const condition = jobSection(job).match(/\n    if: (>-\n(?:      .*\n)+|.*\n)/)?.[1] ?? "";
    expect(condition.includes("needs.changes.outputs.full_platforms == 'true'"), job).toBe(gated.includes(job));
  }
  const windows = jobSection("windows-e2e");
  expect(windows).toContain("needs.pr-test-impact-plan.outputs.e2e_windows_lanes != '[]'");
  expect(windows).toContain("fromJSON(needs.pr-test-impact-plan.result == 'success' && needs.pr-test-impact-plan.outputs.e2e_windows_lanes");
  expect(windows).toContain("needs.pr-test-impact-plan.outputs.e2e_windows_mode == 'selected'");
});

// Run the actual required check. Workspace CI requires renderer layout and
// every selected unit lane. iOS adds its own independent requirement.
function testGate(env) {
  const gate = jobSection("test-result");
  const script = gate.split("        run: |\n")[1].split("\n").map((line) => line.slice(10)).join("\n");
  return spawnSync("bash", ["-c", script], {
    env: {
      PATH: process.env.PATH, GITHUB_STEP_SUMMARY: "/dev/null",
      LINUX_REPLAY: env.TEST_RESULT === "success" ? "success" : "skipped",
      RELAY_REQUIRED: "false", RELAY_RESULT: "skipped",
      FULL_PLATFORMS: "false", MACOS_NATIVE: "false",
      UNIT_MACOS_LANES: "[]", UNIT_WINDOWS_MAIN_LANES: "[]", UNIT_WINDOWS_RENDERER_LANES: "[]",
      MACOS_RESULT: "skipped", MACOS_REPLAY: "skipped",
      WINDOWS_MAIN: "skipped", WINDOWS_RENDERER: "skipped", WINDOWS_REPLAY: "skipped",
      ...env,
    }, encoding: "utf8",
  }).status === 0;
}

it("requires a successful native relay matrix when the classifier selects it", () => {
  const green = { IOS_REQUIRED: "false", WORKSPACE_REQUIRED: "true", TEST_RESULT: "success", LAYOUT_RESULT: "success" };
  for (const result of ["success", "failure", "cancelled", "skipped"]) {
    expect(testGate({ ...green, RELAY_REQUIRED: "true", RELAY_RESULT: result })).toBe(result === "success");
  }
  expect(testGate(green)).toBe(true);
});

it("blocks unresolved unit failures on every selected platform", () => {
  const green = { IOS_REQUIRED: "false", WORKSPACE_REQUIRED: "true", TEST_RESULT: "success", LAYOUT_RESULT: "success" };
  expect(testGate({ ...green, LINUX_REPLAY: "failure" })).toBe(false);
  expect(testGate({ ...green, MACOS_RESULT: "success", MACOS_REPLAY: "skipped" })).toBe(false);
  expect(testGate({ ...green, WINDOWS_MAIN: "success", WINDOWS_REPLAY: "failure" })).toBe(false);
  expect(testGate({ ...green, WINDOWS_RENDERER: "success", WINDOWS_REPLAY: "success" })).toBe(true);
  expect(testGate({ ...green, WINDOWS_MAIN: "failure", WINDOWS_RENDERER: "success", WINDOWS_REPLAY: "success" })).toBe(false);
});

it("rejects setup skips for selected lanes even when another Windows group passed", () => {
  const green = { IOS_REQUIRED: "false", WORKSPACE_REQUIRED: "true", TEST_RESULT: "success", LAYOUT_RESULT: "success" };
  const mainPassed = { WINDOWS_MAIN: "success", WINDOWS_REPLAY: "success" };
  expect(testGate({ ...green, FULL_PLATFORMS: "true" })).toBe(true);
  expect(testGate({ ...green, UNIT_MACOS_LANES: "[1]", UNIT_WINDOWS_RENDERER_LANES: "[2]" })).toBe(true);
  expect(testGate({ ...green, UNIT_WINDOWS_MAIN_LANES: "[1]" })).toBe(false);
  expect(testGate({ ...green, MACOS_NATIVE: "true", UNIT_MACOS_LANES: "[1]" })).toBe(false);
  expect(testGate({ ...green, FULL_PLATFORMS: "true", UNIT_MACOS_LANES: "[1]" })).toBe(false);
  expect(testGate({ ...green, ...mainPassed, FULL_PLATFORMS: "true", UNIT_WINDOWS_RENDERER_LANES: "[2]" })).toBe(false);
  // Without a successful plan, every enabled group falls back to the full matrix.
  expect(testGate({ ...green, UNIT_WINDOWS_MAIN_LANES: "" })).toBe(false);
});

it("instruments Linux PR replays and retains measurements even on failure", () => {
  const replay = readFileSync(resolve(root, ".github/workflows/unit-replay.yml"), "utf8");
  const steps = replay.split("\n      - name: ");
  const run = steps.find((step) => step.startsWith("Run unresolved unit tests"));
  const condition = "inputs.platform == 'linux' && github.event_name == 'pull_request'";
  expect(run).toContain("PWRAGENT_DEV_SQLITE_WRITE_METRICS: ${{ " + condition + " && '1' || '' }}");
  expect(run).toContain("PWRAGENT_DEV_SQLITE_WRITE_METRICS_FILE: ${{ " + condition);
  expect(run).toContain("{0}/.local/ci/sqlite-writes/replay.jsonl");
  const upload = steps.find((step) => step.includes("actions/upload-artifact@"));
  expect(upload).toContain("!cancelled() && " + condition);
  expect(upload).toContain("path: .local/ci/sqlite-writes/replay.jsonl");
  expect(upload).toContain("github.run_attempt");
});

it("requires the iPhone job for iOS-only and mixed changes even if the job skipped", () => {
  expect(jobSection("ios")).toContain("if: needs.changes.outputs.ios == 'true'");
  const gate = jobSection("test-result");
  expect(gate).toContain("needs.changes.outputs.code_impacting == 'true' || needs.changes.outputs.ios == 'true'");
  expect(gate).toContain("IOS_RESULT: ${{ needs.ios.result }}");
  for (const iosResult of ["success", "failure", "cancelled", "skipped"]) {
    for (const workspace of ["true", "false"]) {
      for (const result of ["skipped", "success", "failure"]) {
        const passed = testGate({
          IOS_REQUIRED: "true", IOS_RESULT: iosResult, WORKSPACE_REQUIRED: workspace,
          LAYOUT_RESULT: result, TEST_RESULT: result,
        });
        expect(passed).toBe(iosResult === "success" && (workspace === "false" || result === "success"));
      }
    }
  }
});

it("requires renderer layout even when the Test gate has no selected unit lanes", () => {
  const results = ["success", "failure", "cancelled", "skipped"];
  for (const layoutResult of results) {
    for (const testResult of results) {
      for (const lanes of [undefined, "", "[]", "[1]", "[1,2,3,4]"]) {
        const env = { IOS_REQUIRED: "false", IOS_RESULT: "skipped", WORKSPACE_REQUIRED: "true",
          LAYOUT_RESULT: layoutResult, TEST_RESULT: testResult };
        if (lanes !== undefined) env.UNIT_LINUX_LANES = lanes;
        const unitPassed = testResult === "success" || (lanes === "[]" && testResult === "skipped");
        expect(testGate(env), `layout=${layoutResult} test=${testResult} lanes=${lanes}`).toBe(layoutResult === "success" && unitPassed);
      }
    }
  }
});

// Oracle: the required `Desktop E2E` check passes only when Linux succeeded
// (via desktop-e2e when E2E_NEEDS_PLAN=false, or desktop-e2e-selected when
// E2E_NEEDS_PLAN=true unless E2E_LANES=[]); a11y succeeded or was not
// requested; and macOS succeeded or was legitimately skipped.
it("accepts a skipped lane in the Desktop E2E gate only when the classifier or the test plan skipped it", () => {
  const gate = jobSection("desktop-e2e-result");
  const script = gate.split("        run: |\n")[1].split("\n").map((line) => line.slice(10)).join("\n");
  const results = ["success", "failure", "cancelled", "skipped"];
  const cases = [];
  for (const e2eNeedsPlan of ["false", "true"]) {
    for (const linux of results) {
      for (const a11y of results) {
        for (const requested of ["true", "false"]) {
          for (const macos of results) {
            for (const [full, macosNative] of [["true", "true"], ["false", "true"], ["false", "false"]]) {
              for (const lanes of [undefined, "", "[]", "[1]"]) {
                for (const macosLanes of [undefined, "[]", "[1]"]) {
                  cases.push({ e2eNeedsPlan, linux, a11y, requested, macos, full, macosNative, lanes, macosLanes });
                }
              }
            }
          }
        }
      }
    }
  }
  const exits = script.match(/\bexit\b/g) ?? [];
  expect(exits, "the gate ends with its only exit").toHaveLength(1);
  expect(script.trimEnd().endsWith('exit "$status"')).toBe(true);
  const gateFunction = `gate() {\n${script.trimEnd().replace(/exit "\$status"$/, 'return "$status"')}\n}`;
  const runCase = ({ e2eNeedsPlan, linux, a11y, requested, macos, full, macosNative, lanes, macosLanes }, output) => [
    `export E2E_NEEDS_PLAN='${e2eNeedsPlan}'`,
    `export LINUX_E2E_RESULT='${e2eNeedsPlan === "false" ? linux : "skipped"}'`,
    `export LINUX_E2E_SELECTED_RESULT='${e2eNeedsPlan === "true" ? linux : "skipped"}'`,
    `export A11Y_RESULT='${a11y}' A11Y_REQUESTED='${requested}'`,
    `export MACOS_E2E_RESULT='${macos}' FULL_PLATFORMS='${full}' MACOS_NATIVE='${macosNative}'`,
    lanes === undefined ? "unset E2E_LANES" : `export E2E_LANES='${lanes}'`,
    macosLanes === undefined ? "unset MACOS_E2E_LANES" : `export MACOS_E2E_LANES='${macosLanes}'`,
    `code=0; gate < /dev/null${output} || code=$?`,
  ].join("\n");
  const runShell = (driver) => spawnSync("bash", ["-s"], {
    input: `${gateFunction}\n${driver}\n`,
    env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: "/dev/null" },
    encoding: "utf8",
  });
  // Feed the matrix to one loop instead of parsing thousands of expanded shell
  // programs. The real gate still runs once for every combination.
  const rows = cases.map(({ e2eNeedsPlan, linux, a11y, requested, macos, full, macosNative, lanes, macosLanes }, index) =>
    [index, e2eNeedsPlan, linux, a11y, requested, macos, full, macosNative, lanes ?? "UNSET", macosLanes ?? "UNSET"].join("|"));
  const run = runShell([
    "while IFS='|' read -r index E2E_NEEDS_PLAN linux A11Y_RESULT A11Y_REQUESTED MACOS_E2E_RESULT FULL_PLATFORMS MACOS_NATIVE lanes macosLanes; do",
    '  LINUX_E2E_RESULT=skipped; LINUX_E2E_SELECTED_RESULT=skipped',
    '  if [[ "$E2E_NEEDS_PLAN" == "false" ]]; then LINUX_E2E_RESULT="$linux"; else LINUX_E2E_SELECTED_RESULT="$linux"; fi',
    '  if [[ "$lanes" == UNSET ]]; then unset E2E_LANES; else E2E_LANES="$lanes"; fi',
    '  if [[ "$macosLanes" == UNSET ]]; then unset MACOS_E2E_LANES; else MACOS_E2E_LANES="$macosLanes"; fi',
    '  code=0; gate < /dev/null > /dev/null 2>&1 || code=$?',
    '  echo "$index $code"',
    "done <<'PWRAGENT_CASES'",
    ...rows,
    "PWRAGENT_CASES",
  ].join("\n"));
  expect(run.status, `${run.error ?? ""}${run.stderr}`).toBe(0);
  const statuses = new Map(run.stdout.trim().split("\n").map((line) => line.split(" ").map(Number)));
  expect(statuses.size, run.stdout.slice(-500)).toBe(cases.length);
  cases.forEach((testCase, index) => {
    const { e2eNeedsPlan, linux, a11y, requested, macos, full, macosNative, lanes, macosLanes } = testCase;
    const linuxPass = e2eNeedsPlan === "true"
      ? (linux === "success" || (lanes === "[]" && linux === "skipped"))
      : linux === "success";
    const macosPass = macos === "success"
      || (full === "false" && macosNative === "false" && macos === "skipped")
      || ((full === "true" || macosNative === "true") && macosLanes === "[]" && macos === "skipped");
    const pass = linuxPass
      && (a11y === "success" || (requested === "false" && a11y === "skipped"))
      && macosPass;
    const name = `plan=${e2eNeedsPlan} linux=${linux} a11y=${a11y} req=${requested} macos=${macos} full=${full} macNat=${macosNative} lanes=${lanes} macLanes=${macosLanes}`;
    const detail = (statuses.get(index) === 0) === pass ? "" : (() => {
      const single = runShell(runCase(testCase, " 2>&1"));
      return `: ${single.stdout}${single.stderr}`;
    })();
    expect(statuses.get(index) === 0, `${name}${detail}`).toBe(pass);
  });
});

it("gates the accessibility job, its required check and its flake slices on the same request", () => {
  const request = "((needs.pr-test-impact-plan.result == 'success' && needs.pr-test-impact-plan.outputs.e2e_a11y == 'true') || (needs.pr-test-impact-plan.result != 'success' && needs.changes.outputs.a11y == 'true'))";
  expect(jobSection("desktop-a11y")).toContain(`&& ${request} }}`);
  for (const job of ["desktop-e2e-result", "flake-report"]) {
    expect(jobSection(job)).toContain(`A11Y_REQUESTED: \${{ ${request} && 'true' || 'false' }}`);
  }
});

// Oracle: the flake report's not-run list must name exactly the slices whose
// jobs the `if:` conditions above skip, or a skipped platform is reported as
// missing (or a missing one is hidden). Run the step's actual shell.
it("tells the flake report exactly which gated platforms did not run", () => {
  const step = jobSection("flake-report").split("      - name: Consolidate reports\n")[1];
  const script = step.split("        run: |\n")[1].split("\n      - name:")[0]
    .split("\n").map((line) => line.slice(10)).join("\n")
    .replace(/FLAKE_NOT_RUN="\$not_run" node scripts\/ci\/write-flake-report\.mjs aggregate/, 'printf %s "$not_run"');
  expect(script).toContain('printf %s "$not_run"');
  for (const full of ["true", "false"]) {
    for (const macosNative of ["true", "false"]) {
      for (const windowsNative of ["true", "false"]) {
        for (const windowsE2e of ["true", "false"]) {
          for (const diagnostics of ["true", "false"]) {
            for (const a11y of ["true", "false"]) {
              for (const lanes of ["", "{}"]) {
                const run = spawnSync("bash", ["-c", script], {
                  env: {
                    PATH: process.env.PATH,
                    FULL_PLATFORMS: full,
                    MACOS_NATIVE: macosNative,
                    WINDOWS_NATIVE: windowsNative,
                    WINDOWS_E2E_REQUESTED: windowsE2e,
                    WINDOWS_DIAGNOSTICS: diagnostics,
                    A11Y_REQUESTED: a11y,
                    FLAKE_LANES: lanes, E2E_ONLY: "false",
                  },
                  encoding: "utf8",
                });
                expect(run.status, run.stderr).toBe(0);
                const ran = {
                  "unit-windows-renderer": full === "true" || Boolean(lanes),
                  "unit-macos": full === "true" || macosNative === "true" || Boolean(lanes),
                  "e2e-macos": full === "true" || macosNative === "true" || Boolean(lanes),
                  "e2e-windows": full === "true" || windowsNative === "true" || windowsE2e === "true" || diagnostics === "true" || Boolean(lanes),
                  "e2e-linux-a11y": a11y === "true",
                };
                const expected = Object.keys(ran).filter((pair) => !ran[pair]).sort();
                const name = `full=${full} macNat=${macosNative} winNat=${windowsNative} winE2e=${windowsE2e} diag=${diagnostics} a11y=${a11y} lanes=${lanes}`;
                expect(run.stdout, name).not.toMatch(/^,|,,|,$/);
                expect(run.stdout.split(",").filter(Boolean).sort(), name).toEqual(expected);
              }
            }
          }
        }
      }
    }
  }
});

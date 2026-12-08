import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPendingRequestApprovalContext,
  extractPendingRequestApprovalWarnings,
  readPendingRequestBlockedPath,
  readPendingRequestBypassSandbox,
  readPendingRequestDistinctReason,
  readPendingRequestNetworkTarget,
  SANDBOX_BYPASS_APPROVAL_WARNING,
  splitPendingRequestWarnings,
} from "@pwragent/shared/pending-request-response";
import { createAntigravityAutomationPolicyRule } from "../acp/antigravity-automation-policy";
import {
  buildSandboxedGitConfigTodo,
  readSandboxedGitConfigFailure,
  sandboxedGitConfigTodoKey,
  stageAntigravitySandboxGitConfig,
} from "../acp/antigravity-sandbox-git-config";
import { resolveAntigravitySandboxGitDirectories } from "../acp/antigravity-sandbox-git-dirs";
import { managedReviewEscalationDecline } from "../app-server/managed-review-approvals";
import { isInsideDirectory } from "../bundled-git";
import { resolvePwragentRoot } from "../profile";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function initMinimalGitDir(gitDir: string, headContent = "ref: refs/heads/main\n"): void {
  mkdirSync(path.join(gitDir, "objects"), { recursive: true });
  writeFileSync(path.join(gitDir, "HEAD"), headContent);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Antigravity sandbox Git directories matrix (#5039)", () => {
  it("returns empty list for empty or blank workspace roots without probing filesystem", async () => {
    const statSpy = vi.fn();
    const fsOps = {
      lstat: vi.fn(),
      readFile: vi.fn(),
      realpath: vi.fn(),
      stat: statSpy,
    } as never;

    expect(await resolveAntigravitySandboxGitDirectories([], { fsOps })).toEqual([]);
    expect(await resolveAntigravitySandboxGitDirectories(["", "   ", "\t"], { fsOps })).toEqual([]);
    expect(statSpy).not.toHaveBeenCalled();
  });

  it("validates HEAD formats (symbolic ref, SHA-1, SHA-256, CRLF) and rejects invalid/oversized HEAD or missing objects", async () => {
    const root = makeTempDir("pwragent-agy-dirs-head-");
    const validHeads = [
      "ref: refs/heads/main\n",
      "ref: refs/heads/feat/foo\r\n",
      `${"a".repeat(40)}\n`,
      `${"0123456789abcdef".repeat(4)}\r\n`,
    ];
    for (const [idx, head] of validHeads.entries()) {
      const repo = path.join(root, `valid-${idx}`);
      const sub = path.join(repo, "sub");
      mkdirSync(sub, { recursive: true });
      initMinimalGitDir(path.join(repo, ".git"), head);
      expect(await resolveAntigravitySandboxGitDirectories([sub]), `valid head #${idx}`).toEqual([
        path.join(repo, ".git"),
      ]);
    }

    const invalidHeads = [
      "",
      "not-a-head\n",
      "ref:\n",
      `${"a".repeat(39)}\n`,
      `${"a".repeat(41)}\n`,
      `${"A".repeat(40)}\n`,
      `${"a".repeat(65)}\n`,
      `ref: ${"a".repeat(520)}\n`, // > MAX_HEAD_BYTES (512)
    ];
    for (const [idx, head] of invalidHeads.entries()) {
      const repo = path.join(root, `invalid-${idx}`);
      const sub = path.join(repo, "sub");
      mkdirSync(sub, { recursive: true });
      initMinimalGitDir(path.join(repo, ".git"), head);
      expect(await resolveAntigravitySandboxGitDirectories([sub]), `invalid head #${idx}`).toEqual([]);
    }

    // Missing objects directory -> rejected even with valid HEAD.
    const noObjectsRepo = path.join(root, "no-objects");
    const noObjectsSub = path.join(noObjectsRepo, "sub");
    mkdirSync(path.join(noObjectsRepo, ".git"), { recursive: true });
    mkdirSync(noObjectsSub, { recursive: true });
    writeFileSync(path.join(noObjectsRepo, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect(await resolveAntigravitySandboxGitDirectories([noObjectsSub])).toEqual([]);
  });

  it("resolves linked worktrees, separate admin+common dirs, standalone gitfiles, and rejects malformed pointers", async () => {
    const root = makeTempDir("pwragent-agy-dirs-worktree-");

    // 1) Standard worktree where admin dir sits INSIDE common dir -> returns [realCommon] only.
    const mainGit = path.join(root, "main", ".git");
    const wtAdminInside = path.join(mainGit, "worktrees", "wt1");
    const wt1 = path.join(root, "wt1");
    initMinimalGitDir(mainGit);
    mkdirSync(wtAdminInside, { recursive: true });
    writeFileSync(path.join(wtAdminInside, "HEAD"), "ref: refs/heads/feat\n");
    writeFileSync(path.join(wtAdminInside, "commondir"), "../..\n");
    mkdirSync(wt1, { recursive: true });
    writeFileSync(path.join(wt1, ".git"), `gitdir: ${path.relative(wt1, wtAdminInside)}\n`);
    expect(await resolveAntigravitySandboxGitDirectories([wt1])).toEqual([mainGit]);

    // 2) External admin dir OUTSIDE common dir -> returns BOTH [realCommon, realAdmin].
    const externalAdmin = path.join(root, "external-admin");
    const wtExternal = path.join(root, "wt-external");
    mkdirSync(externalAdmin, { recursive: true });
    writeFileSync(path.join(externalAdmin, "HEAD"), `${"b".repeat(40)}\n`);
    writeFileSync(path.join(externalAdmin, "commondir"), `${path.relative(externalAdmin, mainGit)}\n`);
    mkdirSync(wtExternal, { recursive: true });
    writeFileSync(path.join(wtExternal, ".git"), `gitdir: ${externalAdmin}\n`);
    expect(await resolveAntigravitySandboxGitDirectories([wtExternal])).toEqual([mainGit, externalAdmin]);

    // 3) Standalone gitfile without commondir (e.g., submodule admin dir) -> valid iff has objects + HEAD.
    const subModuleAdmin = path.join(root, "modules", "submod");
    const subModWork = path.join(root, "submod-work");
    initMinimalGitDir(subModuleAdmin);
    mkdirSync(subModWork, { recursive: true });
    writeFileSync(path.join(subModWork, ".git"), `gitdir: ${subModuleAdmin}\n`);
    expect(await resolveAntigravitySandboxGitDirectories([subModWork])).toEqual([subModuleAdmin]);

    // Standalone gitfile pointing to admin dir without objects -> rejected.
    const adminNoObjects = path.join(root, "modules", "no-obj");
    const subModBad = path.join(root, "submod-bad");
    mkdirSync(adminNoObjects, { recursive: true });
    writeFileSync(path.join(adminNoObjects, "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(subModBad, { recursive: true });
    writeFileSync(path.join(subModBad, ".git"), `gitdir: ${adminNoObjects}\n`);
    expect(await resolveAntigravitySandboxGitDirectories([subModBad])).toEqual([]);

    // 4) Malformed gitfiles: empty, missing prefix, mid-line prefix, NUL byte, oversized >4096,
    // dangling target, target-is-file, admin dir with invalid HEAD, and exact 4096-byte boundary.
    const adminInvalidHead = path.join(root, "admin-invalid-head");
    mkdirSync(adminInvalidHead, { recursive: true });
    writeFileSync(path.join(adminInvalidHead, "HEAD"), "broken\n");

    const badGitfiles: Array<{ name: string; content: string }> = [
      { name: "empty", content: "" },
      { name: "no-prefix", content: mainGit },
      { name: "mid-line-prefix", content: `foo gitdir: ${mainGit}\n` },
      { name: "nul-byte", content: `gitdir: ${mainGit}\0evil\n` },
      { name: "oversized", content: `gitdir: ${"a".repeat(4090)}\n` }, // 4099 > 4096
      { name: "missing-target", content: `gitdir: ${path.join(root, "does-not-exist")}\n` },
      { name: "target-is-file", content: `gitdir: ${path.join(wt1, ".git")}\n` },
      { name: "invalid-admin-head", content: `gitdir: ${adminInvalidHead}\n` },
    ];
    for (const tc of badGitfiles) {
      const dir = path.join(root, `bad-${tc.name}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, ".git"), tc.content);
      expect(await resolveAntigravitySandboxGitDirectories([dir]), tc.name).toEqual([]);
    }

    // Valid gitdir without space after colon (`gitdir:<path>`) and commondir with surrounding spaces.
    const spacedCommonAdmin = path.join(mainGit, "worktrees", "wt-spaced");
    const wtSpaced = path.join(root, "wt-spaced");
    mkdirSync(spacedCommonAdmin, { recursive: true });
    writeFileSync(path.join(spacedCommonAdmin, "HEAD"), "ref: refs/heads/spaced\n");
    writeFileSync(path.join(spacedCommonAdmin, "commondir"), "  ../..  \r\n");
    mkdirSync(wtSpaced, { recursive: true });
    writeFileSync(path.join(wtSpaced, ".git"), `gitdir:${spacedCommonAdmin}\r\n`);
    expect(await resolveAntigravitySandboxGitDirectories([wtSpaced])).toEqual([mainGit]);

    // Directory completely outside any git repo returns [].
    const nonGitDir = path.join(root, "plain-non-git");
    mkdirSync(nonGitDir, { recursive: true });
    expect(await resolveAntigravitySandboxGitDirectories([nonGitDir])).toEqual([]);

    // Bad commondir pointer cases (blank, NUL byte, non-existent, invalid common dir).
    for (const [label, commonVal] of [
      ["blank", "   \n"],
      ["nul", "../..\0bad\n"],
      ["missing", "./missing-common\n"],
      ["not-a-git-dir", `${path.join(root, "wt1")}\n`],
    ] as const) {
      const admin = path.join(root, `bad-common-admin-${label}`);
      const work = path.join(root, `bad-common-work-${label}`);
      mkdirSync(admin, { recursive: true });
      writeFileSync(path.join(admin, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(path.join(admin, "commondir"), commonVal);
      mkdirSync(work, { recursive: true });
      writeFileSync(path.join(work, ".git"), `gitdir: ${admin}\n`);
      expect(await resolveAntigravitySandboxGitDirectories([work]), `bad commondir ${label}`).toEqual([]);
    }

    // Symlinked .git dir (valid vs dangling).
    const realTargetGit = path.join(root, "real-linked-git");
    initMinimalGitDir(realTargetGit);
    const symlinkRepo = path.join(root, "symlink-repo");
    const symlinkRepoSub = path.join(symlinkRepo, "nested");
    mkdirSync(symlinkRepoSub, { recursive: true });
    symlinkSync(realTargetGit, path.join(symlinkRepo, ".git"));
    expect(await resolveAntigravitySandboxGitDirectories([symlinkRepoSub])).toEqual([realTargetGit]);

    const danglingRepo = path.join(root, "dangling-repo");
    mkdirSync(danglingRepo, { recursive: true });
    symlinkSync(path.join(root, "nonexistent-git"), path.join(danglingRepo, ".git"));
    expect(await resolveAntigravitySandboxGitDirectories([danglingRepo])).toEqual([]);

    // Deduplication and shared ancestor cache across sibling subdirs and symlinked roots.
    const sibA = path.join(wt1, "a");
    const sibB = path.join(wt1, "b");
    const linkToWt1 = path.join(root, "wt1-link");
    mkdirSync(sibA, { recursive: true });
    mkdirSync(sibB, { recursive: true });
    symlinkSync(wt1, linkToWt1);
    expect(await resolveAntigravitySandboxGitDirectories([sibA, sibB, linkToWt1])).toEqual([mainGit]);
  });
});

describe("Antigravity sandbox Git config staging & failure matrix (#5039, #4981, #4854)", () => {
  it.skipIf(process.platform === "win32")(
    "covers every staging trigger, syntax form, cycle, depth cap, asset dedup, and short-circuit",
    async () => {
      const toPosix = (value: string) => value.replaceAll("\\", "/");
      const toEscapedConfig = (value: string) => value.replaceAll("\\", "\\\\");
    const root = makeTempDir("pwragent-agy-cfg-matrix-");
    const tempRoot = path.join(root, "tmp");
    const home = path.join(root, "home");
    const emptyXdg = path.join(root, "empty-xdg");
    mkdirSync(tempRoot, { recursive: true });
    mkdirSync(home, { recursive: true });

    // 1) Short-circuits: disabled GIT_CONFIG_GLOBAL, missing explicit global, no config files, plain ~/.gitconfig.
    expect(await stageAntigravitySandboxGitConfig({ HOME: home, GIT_CONFIG_GLOBAL: "" }, { tempRoot })).toBeUndefined();
    expect(await stageAntigravitySandboxGitConfig({ HOME: home, GIT_CONFIG_GLOBAL: "/dev/null" }, { tempRoot })).toBeUndefined();
    expect(await stageAntigravitySandboxGitConfig({ HOME: home, GIT_CONFIG_GLOBAL: path.join(home, "missing") }, { tempRoot })).toBeUndefined();
    expect(await stageAntigravitySandboxGitConfig({ HOME: home, XDG_CONFIG_HOME: emptyXdg }, { tempRoot })).toBeUndefined();

    writeFileSync(path.join(home, ".gitignore_global"), "*.log\n");
    writeFileSync(
      path.join(home, ".gitconfig"),
      [
        "# comment",
        "; semicolon comment",
        "[user]",
        "\tname = Plain User",
        "\tflagOnly",
        "[core]",
        "\texcludesFile = ~/.gitignore_global",
        "",
      ].join("\n"),
    );
    expect(await stageAntigravitySandboxGitConfig({ HOME: home, XDG_CONFIG_HOME: emptyXdg }, { tempRoot })).toBeUndefined();

    // 2) Explicit GIT_CONFIG_GLOBAL outside tempRoot is staged even when plain; symlink inside tempRoot is staged.
    const externalExplicit = path.join(home, "custom.gitconfig");
    writeFileSync(externalExplicit, "[user]\n\tname = External\n");
    const stagedExternal = await stageAntigravitySandboxGitConfig(
      { HOME: home, GIT_CONFIG_GLOBAL: externalExplicit },
      { tempRoot },
    );
    expect(stagedExternal).toBeDefined();
    tempDirs.push(stagedExternal!.directory);
    expect(isInsideDirectory(tempRoot, stagedExternal!.configPath)).toBe(true);
    expect(readFileSync(stagedExternal!.configPath, "utf8")).toContain("name = External");

    const linkedInTemp = path.join(tempRoot, "linked.gitconfig");
    symlinkSync(externalExplicit, linkedInTemp);
    const stagedLinked = await stageAntigravitySandboxGitConfig(
      { HOME: home, GIT_CONFIG_GLOBAL: linkedInTemp },
      { tempRoot },
    );
    expect(stagedLinked).toBeDefined();
    tempDirs.push(stagedLinked!.directory);

    // 3) Symlinked ~/.gitignore_global triggers staging.
    const symlinkHome = path.join(root, "home-symlink-excludes");
    mkdirSync(symlinkHome, { recursive: true });
    symlinkSync(path.join(home, ".gitignore_global"), path.join(symlinkHome, ".gitignore_global"));
    writeFileSync(path.join(symlinkHome, ".gitconfig"), "[core]\n\texcludesFile = ~/.gitignore_global\n");
    const stagedSymExcludes = await stageAntigravitySandboxGitConfig(
      { HOME: symlinkHome, XDG_CONFIG_HOME: emptyXdg },
      { tempRoot },
    );
    expect(stagedSymExcludes).toBeDefined();
    tempDirs.push(stagedSymExcludes!.directory);
    expect(readFileSync(stagedSymExcludes!.configPath, "utf8")).toContain("asset-0");

    // 4) Staging triggered solely by relative [ includeIf "gitdir:./work/" ] (with whitespace inside brackets
    // and trailing backslash on last line).
    const relOnlyHome = path.join(root, "home-rel-only");
    mkdirSync(relOnlyHome, { recursive: true });
    writeFileSync(
      path.join(relOnlyHome, ".gitconfig"),
      '[ includeIf "gitdir:./work/" ]\tval = trailing\\',
    );
    const stagedRelOnly = await stageAntigravitySandboxGitConfig(
      { HOME: relOnlyHome, XDG_CONFIG_HOME: emptyXdg },
      { tempRoot },
    );
    expect(stagedRelOnly).toBeDefined();
    tempDirs.push(stagedRelOnly!.directory);
    expect(readFileSync(stagedRelOnly!.configPath, "utf8")).toContain(
      `[includeIf "gitdir:${toPosix(relOnlyHome)}/work/"]`,
    );

    // 5) Complex syntax: line continuations, escapes, deprecated [includeIf.sub], core.attributesFile,
    // commit.template, missing asset, cyclic includes (A -> B -> A), duplicate includes/assets, and depth > 10.
    const complexHome = path.join(root, "home-complex");
    mkdirSync(complexHome, { recursive: true });
    writeFileSync(path.join(complexHome, "attrs"), "*.bin binary\n");
    writeFileSync(path.join(complexHome, "template.txt"), "feat: ");
    writeFileSync(
      path.join(complexHome, "cycle-a.gitconfig"),
      '[include]\n\tpath = ./cycle-b.gitconfig\n[custom]\n\tfromA = yes\n',
    );
    writeFileSync(
      path.join(complexHome, "cycle-b.gitconfig"),
      '[include]\n\tpath = ./cycle-a.gitconfig\n[custom]\n\tfromB = yes\n',
    );

    // Chain of 12 includes to hit MAX_INCLUDE_DEPTH (10).
    for (let depth = 0; depth < 12; depth += 1) {
      const next = depth < 11 ? `[include]\n\tpath = ./chain-${depth + 1}.gitconfig\n` : "";
      writeFileSync(path.join(complexHome, `chain-${depth}.gitconfig`), `${next}[depth]\n\td${depth} = 1\n`);
    }

    writeFileSync(
      path.join(complexHome, ".gitconfig"),
      [
        "[core]",
        "\tattributesFile = ~/attrs",
        "\texcludesFile = ~/missing-excludes",
        "[commit]",
        "\ttemplate = ~/template.txt",
        "[include]",
        "\tpath = ./cycle-a.gitconfig",
        "\tpath = ./cycle-a.gitconfig", // duplicate -> hits stagedConfigs cache
        "\tpath = ./chain-0.gitconfig",
        '[includeIf "gitdir/i:./work/"]',
        "\tpath = \\",
        "\t\t./cycle-b.gitconfig # trailing comment",
        '[includeIf.gitdir:./legacy/]',
        "\tpath = ~/missing.gitconfig",
        '[section "with \\"quote\\" and \\\\slash"]',
        '\tval = "hello \\n\\t\\b world"',
        "",
      ].join("\n"),
    );

    const stagedComplex = await stageAntigravitySandboxGitConfig(
      { HOME: complexHome, XDG_CONFIG_HOME: emptyXdg },
      { tempRoot },
    );
    expect(stagedComplex).toBeDefined();
    tempDirs.push(stagedComplex!.directory);

    const rootText = readFileSync(stagedComplex!.configPath, "utf8");
    // Rewritten gitdir/i:./work/ and deprecated includeIf.gitdir:./legacy/ both resolve to complexHome.
    expect(rootText).toContain(`[includeIf "gitdir/i:${toPosix(complexHome)}/work/"]`);
    expect(rootText).toContain(`[includeIf "gitdir:${toPosix(complexHome)}/legacy/"]`);
    // Missing asset & missing include point inside stageDir, never leaking complexHome.
    expect(rootText).toContain(toEscapedConfig(path.join(stagedComplex!.directory, "missing-asset")));
    expect(rootText).toContain(toEscapedConfig(path.join(stagedComplex!.directory, "missing.gitconfig")));
    expect(rootText).toContain("asset-0");
    expect(rootText).toContain("asset-1");
    // Cyclic include-0 -> include-1 -> include-0 points back to staged file, never complexHome.
    const include0 = readFileSync(path.join(stagedComplex!.directory, "include-0.gitconfig"), "utf8");
    const include1 = readFileSync(path.join(stagedComplex!.directory, "include-1.gitconfig"), "utf8");
    expect(include0).toContain(toEscapedConfig(path.join(stagedComplex!.directory, "include-1.gitconfig")));
    expect(include1).toContain(toEscapedConfig(path.join(stagedComplex!.directory, "include-0.gitconfig")));
    expect(include1).not.toContain(complexHome);
    expect(include1).not.toContain(toEscapedConfig(complexHome));
    // Depth cap terminates at missing.gitconfig inside stageDir.
    const deepInclude = readFileSync(path.join(stagedComplex!.directory, "include-10.gitconfig"), "utf8");
    expect(deepInclude).toContain(toEscapedConfig(path.join(stagedComplex!.directory, "missing.gitconfig")));
    },
  );

  it("enforces exact boundary rules on readSandboxedGitConfigFailure and todo builder", () => {
    const exact300 = `/${"a".repeat(299)}`;
    const over300 = `/${"a".repeat(300)}`;
    expect(exact300.length).toBe(300);
    expect(over300.length).toBe(301);

    expect(readSandboxedGitConfigFailure(`fatal: unable to access '${exact300}': Operation not permitted`)).toBe(exact300);
    expect(readSandboxedGitConfigFailure(`fatal: unable to access '${over300}': Operation not permitted`)).toBeUndefined();

    for (const ignored of [
      "",
      undefined,
      "fatal: unable to access '': Operation not permitted",
      "fatal: unable to access 'http://github.com/a/b': Operation not permitted",
      "fatal: unable to access 'git+https://github.com/a/b': Operation not permitted",
      `fatal: unable to access '${path.join(resolvePwragentRoot(), "state", "x")}': Operation not permitted`,
      "fatal: unable to access '/tmp/other/git/gitconfig-0123456789abcdef': Operation not permitted",
      "fatal: unable to access '/Users/me/.gitconfig-work': Permission denied",
    ]) {
      expect(readSandboxedGitConfigFailure(ignored), String(ignored)).toBeUndefined();
    }

    // 15-hex or non-hex suffix is NOT a generated system config, so it is reported.
    const nonGenerated = "/tmp/other/git/gitconfig-0123456789abcde";
    expect(readSandboxedGitConfigFailure(`fatal: unable to access '${nonGenerated}': Operation not permitted`)).toBe(nonGenerated);

    const todo = buildSandboxedGitConfigTodo("/Users/me/.gitconfig-work");
    expect(sandboxedGitConfigTodoKey("/Users/me/.gitconfig-work")).toBe(
      "antigravity-sandbox-git-config:/Users/me/.gitconfig-work",
    );
    expect(todo.key).toBe("antigravity-sandbox-git-config:/Users/me/.gitconfig-work");
    expect(todo.title).toContain("Antigravity's sandbox");
    expect(todo.detail).toContain("/Users/me/.gitconfig-work");
    expect(todo.items).toHaveLength(3);
  });
});

describe("Managed review & pending-request approval scoping matrix (#4854, #5039)", () => {
  it("declines every escalation method and passes through non-escalation methods in managedReviewEscalationDecline", () => {
    const cases: Array<[string, Record<string, unknown> | undefined]> = [
      ["item/commandExecution/requestApproval", { decision: "decline" }],
      ["item/fileChange/requestApproval", { decision: "decline" }],
      ["item/permissions/requestApproval", { permissions: {}, scope: "turn" }],
      ["item/tool/requestUserInput", undefined],
      ["mcpServer/elicitation/request", undefined],
      ["item/tool/call", undefined],
      ["unknown/method", undefined],
    ];
    for (const [method, expected] of cases) {
      expect(managedReviewEscalationDecline({ method: method as never }), method).toEqual(expected);
    }

    const policyRule = createAntigravityAutomationPolicyRule();
    expect(policyRule({} as never)).toEqual({
      decision: "allow",
      ruleId: "antigravity-supported-harness",
      reason: "Google permits supported invocation of the unmodified Antigravity harness.",
    });
  });

  it("detects sandbox bypass across every container location, flag alias, and sandboxPermissions spelling", () => {
    const flagKeys = [
      "bypassSandbox",
      "BypassSandbox",
      "bypass_sandbox",
      "dangerouslyDisableSandbox",
      "dangerously_disable_sandbox",
      "withEscalatedPermissions",
      "with_escalated_permissions",
    ] as const;

    const wrapInContainer = (container: "root" | "arguments" | "rawInput" | "_meta", inner: Record<string, unknown>) =>
      container === "root" ? inner : { [container]: inner };

    for (const container of ["root", "arguments", "rawInput", "_meta"] as const) {
      for (const flag of flagKeys) {
        expect(
          readPendingRequestBypassSandbox(wrapInContainer(container, { [flag]: true })),
          `${container}.${flag}=true`,
        ).toBe(true);
        expect(
          readPendingRequestBypassSandbox(wrapInContainer(container, { [flag]: "true" })),
          `${container}.${flag}="true"`,
        ).toBe(true);
        expect(
          readPendingRequestBypassSandbox(wrapInContainer(container, { [flag]: false })),
          `${container}.${flag}=false`,
        ).toBe(false);
        expect(
          readPendingRequestBypassSandbox(wrapInContainer(container, { [flag]: "false" })),
          `${container}.${flag}="false"`,
        ).toBe(false);
      }

      for (const permKey of ["sandboxPermissions", "sandbox_permissions"] as const) {
        expect(readPendingRequestBypassSandbox(wrapInContainer(container, { [permKey]: "require_escalated" }))).toBe(true);
        expect(readPendingRequestBypassSandbox(wrapInContainer(container, { [permKey]: "REQUIRE_ESCALATED" }))).toBe(true);
        expect(readPendingRequestBypassSandbox(wrapInContainer(container, { [permKey]: "workspace_write" }))).toBe(false);
      }
    }

    expect(readPendingRequestBypassSandbox({})).toBe(false);
  });

  it("never leaks MCP URL-mode elicitation auth URLs as networkTarget and synthesizes sandbox bypass warnings", () => {
    // Normal networkApprovalContext resolution: url > protocol://host > host > params.url.
    expect(readPendingRequestNetworkTarget({
      networkApprovalContext: { url: "https://api.example.com/v1", host: "ignored" },
    })).toBe("https://api.example.com/v1");
    expect(readPendingRequestNetworkTarget({
      network_approval_context: { protocol: "https", host: "registry.npmjs.org" },
    })).toBe("https://registry.npmjs.org");
    expect(readPendingRequestNetworkTarget({
      networkApprovalContext: { host: "github.com" },
    })).toBe("github.com");
    expect(readPendingRequestNetworkTarget({ url: "https://example.org" })).toBe("https://example.org");

    // Fail-closed suppression for MCP URL-mode elicitation auth URLs.
    for (const elicitationParams of [
      { mode: "url", url: "https://oauth.secret.example/token?code=123" },
      { elicitationId: "el-1", url: "https://oauth.secret.example/token?code=123" },
      { elicitation_id: "el-2", url: "https://oauth.secret.example/token?code=123" },
    ]) {
      expect(readPendingRequestNetworkTarget(elicitationParams)).toBeUndefined();
    }

    // buildPendingRequestApprovalContext also suppresses networkTarget for mcpServer/elicitation/request.
    expect(buildPendingRequestApprovalContext({
      method: "mcpServer/elicitation/request",
      params: { threadId: "t1", url: "https://oauth.secret.example/token" },
    } as never)).toBeUndefined();

    // blockedPath + bypassSandbox + networkTarget surfaced cleanly for command approval.
    expect(readPendingRequestBlockedPath({ blocked_path: "/Users/me/.gitconfig-work" })).toBe("/Users/me/.gitconfig-work");
    const cmdContext = buildPendingRequestApprovalContext(
      {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "t1",
          blockedPath: "/repo/outside.txt",
          bypassSandbox: true,
          networkApprovalContext: { protocol: "https", host: "api.github.com" },
        },
      } as never,
      { directoryPaths: ["/repo"] },
    );
    expect(cmdContext).toEqual({
      blockedPath: "/repo/outside.txt",
      displayBlockedPath: "outside.txt",
      bypassSandbox: true,
      networkTarget: "https://api.github.com",
    });

    // Warning extraction & deduplication: synthesizes SANDBOX_BYPASS_APPROVAL_WARNING iff no warning mentions sandbox.
    expect(splitPendingRequestWarnings("Lead body\n\nSecurity warning: Risky command\n\nMore detail")).toEqual({
      body: "Lead body\n\nMore detail",
      warnings: ["Risky command"],
    });
    expect(extractPendingRequestApprovalWarnings({ bypassSandbox: true })).toEqual([
      SANDBOX_BYPASS_APPROVAL_WARNING,
    ]);
    expect(extractPendingRequestApprovalWarnings({
      bypassSandbox: true,
      prompt: "Run git\n\nSecurity warning: This command runs outside the sandbox.",
    })).toEqual(["This command runs outside the sandbox."]);

    // Distinct reason strips boilerplate lead-ins and warnings, preserving genuine operator reason.
    expect(readPendingRequestDistinctReason({ prompt: "Approve this action?" })).toBeUndefined();
    expect(readPendingRequestDistinctReason(
      { prompt: "Antigravity wants to run command: git status\n\nNeeds git status to verify clean tree." },
      "git status",
    )).toBe("Needs git status to verify clean tree.");
    expect(readPendingRequestDistinctReason(
      { prompt: "Claude requests permission to use bash." },
      "ls",
    )).toBeUndefined();
  });
});

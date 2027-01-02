import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CodexEnvironmentOption, NavigationLaunchpadDraft } from "@pwragent/shared/contracts/navigation";
import {
  listCodexEnvironmentOptions,
  parseCodexEnvironmentToml,
  resolveCodexEnvironmentSelector,
  withCodexEnvironmentOptions,
} from "../app-server/codex-environment-config";

describe("codex environment config", () => {
  it("returns empty options for a missing directory and propagates TOML errors", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-env-discovery-errors-"));
    const environmentsDir = path.join(root, ".codex", "environments");
    try {
      await expect(listCodexEnvironmentOptions(root)).resolves.toEqual([]);
      await mkdir(environmentsDir, { recursive: true });
      await writeFile(path.join(environmentsDir, "broken.toml"), "invalid toml\n");
      await expect(listCodexEnvironmentOptions(root)).rejects.toThrow("Invalid Codex environment TOML");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["darwin", "linux", "win32"] as const)("selects the checked-in environment for %s", async (platform) => {
    const [option] = await listCodexEnvironmentOptions(path.resolve(import.meta.dirname, "../../../../.."), platform);
    expect(option.actions).toHaveLength(7);
    expect(new Set(option.actions.map((action) => action.id)).size).toBe(7);
    expect(option.actions[0].id).toBe("work");
    if (platform === "win32") {
      expect(option.shell).toBe("powershell");
      expect(option.setupScript).toContain(". ./scripts/windows-environment.ps1 -InstallNode");
      expect(option.setupScript).toContain("& $pnpmCommand install");
      expect(option.cleanupScript).toContain("Remove-Item -LiteralPath node_modules");
      expect(option.actions.every((action) => action.shell === "powershell")).toBe(true);
      expect(option.actions.every((action) => action.command.includes(". ./scripts/windows-environment.ps1"))).toBe(true);
      expect(option.actions[0].command).toContain('$env:PWRAGENT_PROFILE = "work"');
    } else {
      expect(option.shell).toBeUndefined();
      expect(option.setupScript).toBe("PWRAGENT_INSTALL_NODE=1\n. ./scripts/posix-environment.sh\npnpm install");
      expect(option.cleanupScript).toBe("rm -rf node_modules");
      expect(option.actions.every((action) => action.command.startsWith(". ./scripts/posix-environment.sh\n"))).toBe(true);
      expect(option.actions[0].command).toContain("PWRAGENT_PROFILE=work pnpm dev");
    }
  });

  it("resolves overrides independently of table order, including empty overrides and shared actions", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-platform-env-"));
    try {
      await mkdir(path.join(root, ".codex/environments"), { recursive: true });
      await writeFile(path.join(root, ".codex/environments/environment.toml"), `
[setup.win32]
script = ""
[setup.linux]
script = "linux setup"
[setup]
script = "default setup"
[cleanup.win32]
script = "Windows cleanup"
[cleanup]
script = "default cleanup"
[[actions]]
name = "Shared"
command = "node --version"
[[actions]]
name = "Run"
platform = "darwin"
command = "mac run"
[[actions]]
name = "Run"
platform = "win32"
command = "Windows run"
`);
      const [win] = await listCodexEnvironmentOptions(root, "win32");
      expect(win.setupScript).toBeUndefined();
      expect(win.cleanupScript).toBe("Windows cleanup");
      expect(win.actions.map((action) => action.id)).toEqual(["shared", "run"]);
      const [mac] = await listCodexEnvironmentOptions(root, "darwin");
      expect(mac.setupScript).toBe("default setup");
      expect(mac.cleanupScript).toBe("default cleanup");
      expect(mac.actions.map((action) => action.command)).toEqual(["node --version", "mac run"]);
      const [linux] = await listCodexEnvironmentOptions(root, "linux");
      expect(linux.setupScript).toBe("linux setup");
      expect(linux.actions.map((action) => action.id)).toEqual(["shared"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("parses setup scripts and action commands", () => {
    const parsed = parseCodexEnvironmentToml(`
version = 1
name = "PwrAgnt"

[setup]
script = '''
set -euo pipefail
pnpm install
'''

[cleanup]
script = "rm -rf node_modules"

[[actions]]
name = "Start dev"
icon = "run"
command = "pnpm dev"
`);

    expect(parsed.name).toBe("PwrAgnt");
    expect(parsed.setup?.script).toContain("pnpm install");
    expect(parsed.cleanup?.script).toBe("rm -rf node_modules");
    expect(parsed.actions).toEqual([
      {
        name: "Start dev",
        icon: "run",
        command: "pnpm dev",
      },
    ]);
  });

  it("lists .codex/environments toml files as launchpad options", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-codex-env-"));
    const environmentsDir = path.join(root, ".codex", "environments");
    await mkdir(environmentsDir, { recursive: true });
    await writeFile(
      path.join(environmentsDir, "environment.toml"),
      `
version = 1
name = "Repo Environment"

[setup]
script = "pnpm install"

[[actions]]
name = "Start dev"
command = "pnpm dev"
`,
      "utf8",
    );

    await writeFile(
      path.join(environmentsDir, "notes.txt"),
      "ignore me",
      "utf8",
    );

    const options = await listCodexEnvironmentOptions(root);
    expect(options).toMatchObject([
      {
        id: "environment",
        name: "Repo Environment",
        setupScript: "pnpm install",
        actions: [
          {
            id: "start-dev",
            name: "Start dev",
            command: "pnpm dev",
          },
        ],
      },
    ]);
  });

  it("dedupes action ids when action names collide", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-codex-env-"));
    const environmentsDir = path.join(root, ".codex", "environments");
    await mkdir(environmentsDir, { recursive: true });
    await writeFile(
      path.join(environmentsDir, "environment.toml"),
      `
version = 1
name = "Repo Environment"

[[actions]]
name = "Start dev"
command = "pnpm dev"

[[actions]]
name = "Start Dev"
command = "pnpm dev:alt"
`,
      "utf8",
    );

    const options = await listCodexEnvironmentOptions(root);
    expect(options[0]?.actions).toMatchObject([
      {
        id: "start-dev",
        command: "pnpm dev",
      },
      {
        id: "start-dev-2",
        command: "pnpm dev:alt",
      },
    ]);
  });

  it("hydrates environment options for ACP launchpads", () => {
    const launchpad: NavigationLaunchpadDraft = {
      directoryKey: "directory:/repo",
      directoryKind: "directory",
      directoryLabel: "repo",
      directoryPath: "/repo",
      backend: "acp:kimi",
      executionMode: "default",
      codexEnvironmentId: "environment",
      codexEnvironmentActionId: "start-dev",
      prompt: "",
      workMode: "local",
      createdAt: 1,
      updatedAt: 1,
    };

    expect(
      withCodexEnvironmentOptions(launchpad, [
        {
          id: "environment",
          name: "Repo Environment",
          sourcePath: "/repo/.codex/environments/environment.toml",
          setupScript: "pnpm install",
          actions: [
            {
              id: "start-dev",
              name: "Start dev",
              command: "pnpm dev",
            },
          ],
        },
      ]),
    ).toMatchObject({
      backend: "acp:kimi",
      codexEnvironmentActionId: "start-dev",
      codexEnvironmentId: "environment",
      codexEnvironmentOptions: [
        {
          id: "environment",
          name: "Repo Environment",
        },
      ],
    });
  });
});

describe("resolveCodexEnvironmentSelector", () => {
  const option = (id: string, name: string): CodexEnvironmentOption => ({
    id,
    name,
    sourcePath: `/repo/.codex/environments/${id}.toml`,
    actions: [],
  });
  const options = [
    option("pwragent", "PwrAgent"),
    option("docs", "Docs Site"),
    option("docs-2", "docs site"),
  ];

  it("matches an exact id before a name", () => {
    expect(resolveCodexEnvironmentSelector(" pwragent ", options)).toEqual({
      kind: "found",
      environment: options[0],
    });
  });

  it("matches an id or a name without regard to case", () => {
    expect(resolveCodexEnvironmentSelector("PWRAGENT", options)).toMatchObject({
      kind: "found",
      environment: { id: "pwragent" },
    });
    expect(resolveCodexEnvironmentSelector("pwrAgent", [option("env", "PwrAgent")]))
      .toMatchObject({ kind: "found", environment: { id: "env" } });
  });

  it("refuses a name that more than one environment uses", () => {
    const resolution = resolveCodexEnvironmentSelector("Docs Site", options);
    expect(resolution).toEqual({
      kind: "missing",
      message:
        'Environment "Docs Site" matches more than one environment: Docs Site (docs), docs site (docs-2). Pass an id.',
    });
  });

  it("lists the available environments when nothing matches", () => {
    expect(resolveCodexEnvironmentSelector("Nope", options, "repo")).toEqual({
      kind: "missing",
      message:
        'Environment "Nope" is not defined in repo. Available environments: PwrAgent (pwragent), Docs Site (docs), docs site (docs-2). Pass environment="none" to start without one.',
    });
    expect(resolveCodexEnvironmentSelector("Nope", [], "repo")).toEqual({
      kind: "missing",
      message:
        'Environment "Nope" is not defined in repo. The project has no .codex/environments/*.toml files. Pass environment="none" to start without one.',
    });
  });
});

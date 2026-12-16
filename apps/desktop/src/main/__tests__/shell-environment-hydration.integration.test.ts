import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { isBlockedCapturedShellEnvironmentKey } from "@pwragent/owner-core/agent-setup-variables";
import { mergeCodexShellEnvironmentPolicyConfig } from "@pwragent/owner-core/codex-app-server/client";
import { AcpBackendAdapter, type AcpBackendAdapterOptions } from "../app-server/acp-backend-adapter";
import { applyLocalCodexEnvironmentSelection } from "../app-server/codex-environment-runtime";
import { prependBundledToolsToPath } from "../bundled-tools";
import { createClaudeEnvFile } from "../claude/claude-env-file";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { AcpSessionStore } from "../storage/acp-session-store";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const describePosix = process.platform === "win32" ? describe.skip : describe;

describePosix("real setup script capture regression", () => {
  it("strips parent pnpm-dev pollution and blocks loader/harness keys from captured setup env", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-env-hygiene-"));
    const toolPath = path.join(root, "node-bin");
    try {
      const runtime = await applyLocalCodexEnvironmentSelection({
        cwd: root,
        env: {
          HOME: root,
          PATH: "/usr/bin:/bin",
          SHELL: "/bin/sh",
          NODE_ENV: "development",
          NODE_ENV_ELECTRON_VITE: "development",
          npm_execpath: "/fake/pnpm.cjs",
          npm_package_json: "/fake/apps/desktop/package.json",
          npm_lifecycle_event: "dev",
          npm_lifecycle_script: "electron-vite dev",
          npm_package_name: "@pwragent/desktop",
          npm_config_user_agent: "pnpm/12.13.0",
          npm_config_node_gyp: "/fake/node-gyp",
        },
        selection: {
          environment: {
            id: "env",
            name: "Env",
            sourcePath: path.join(root, "environment.toml"),
            setupScript: [
              `export PATH=${JSON.stringify(toolPath)}:$PATH`,
              "export NVM_DIR=/fixture/nvm",
              "export FNM_MULTISHELL_PATH=/fixture/fnm",
              "export __MISE_DIFF=eAFrWVjGtDg",
              "export NODE_OPTIONS=--require=/tmp/evil.js",
              "export NODE_EXTRA_CA_CERTS=/tmp/evil.pem",
              "export DYLD_INSERT_LIBRARIES=./missing.dylib",
              "export LD_PRELOAD=./missing.so",
              "export LD_AUDIT=./missing-audit.so",
              "export BASH_ENV=/tmp/evil.sh",
              "export CLAUDE_CONFIG_DIR=/tmp/evil-claude",
              "export CODEX_HOME=/tmp/evil-codex",
            ].join("\n"),
            actions: [],
          },
          executionTarget: "local",
          runSetup: true,
        },
      });

      expect(runtime?.shellEnvironment, runtime?.setupOutput).toMatchObject({
        NVM_DIR: "/fixture/nvm",
        FNM_MULTISHELL_PATH: "/fixture/fnm",
        __MISE_DIFF: "eAFrWVjGtDg",
      });
      expect(runtime?.shellEnvironment?.PATH).toContain(toolPath);
      for (const blocked of [
        "NODE_ENV",
        "NODE_ENV_ELECTRON_VITE",
        "npm_execpath",
        "npm_package_json",
        "npm_lifecycle_event",
        "npm_lifecycle_script",
        "npm_package_name",
        "npm_config_user_agent",
        "npm_config_node_gyp",
        "NODE_OPTIONS",
        "NODE_EXTRA_CA_CERTS",
        "DYLD_INSERT_LIBRARIES",
        "LD_PRELOAD",
        "LD_AUDIT",
        "BASH_ENV",
        "CLAUDE_CONFIG_DIR",
        "CODEX_HOME",
      ]) {
        expect(runtime?.shellEnvironment).not.toHaveProperty(blocked);
      }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("cached setup environment hygiene", () => {
  it("drops keys blocked after the hydration cache entry was written", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-env-cache-hygiene-"));
    try {
      const runtime = await applyLocalCodexEnvironmentSelection({
        cwd: root,
        env: { PATH: "/usr/bin:/bin" },
        hydrationStore: {
          get: () => ({
            key: "cache-key",
            environmentId: "env",
            setupScriptHash: "hash",
            updatedAt: 1000,
            shellEnvironment: {
              PATH: "/fixture/node/bin:/usr/bin",
              NVM_DIR: "/fixture/nvm",
              NODE_ENV: "development",
              NODE_OPTIONS: "--require=/tmp/evil.js",
              npm_lifecycle_event: "dev",
              npm_config_registry: "https://registry.example.test/",
              CODEX_HOME: "/tmp/evil-codex",
            },
          }),
          set: () => {
            throw new Error("unexpected cache write");
          },
        },
        selection: {
          environment: {
            id: "env",
            name: "Env",
            sourcePath: path.join(root, "environment.toml"),
            setupScript: "export NVM_DIR=/fixture/nvm",
            actions: [],
          },
          executionTarget: "local",
          runSetup: false,
        },
      });

      expect(runtime?.shellEnvironment).toEqual({
        PATH: "/fixture/node/bin:/usr/bin",
        NVM_DIR: "/fixture/nvm",
        npm_config_registry: "https://registry.example.test/",
      });

      const blockedOnlyRuntime = await applyLocalCodexEnvironmentSelection({
        cwd: root,
        env: { PATH: "/usr/bin:/bin" },
        hydrationStore: {
          get: () => ({
            key: "cache-key",
            environmentId: "env",
            setupScriptHash: "hash",
            updatedAt: 1000,
            shellEnvironment: {
              NODE_ENV: "development",
              NODE_OPTIONS: "--require=/tmp/evil.js",
              npm_lifecycle_event: "dev",
              CODEX_HOME: "/tmp/evil-codex",
            },
          }),
          set: () => {
            throw new Error("unexpected cache write");
          },
        },
        selection: {
          environment: {
            id: "env",
            name: "Env",
            sourcePath: path.join(root, "environment.toml"),
            setupScript: "export NVM_DIR=/fixture/nvm",
            actions: [],
          },
          executionTarget: "local",
          runSetup: false,
        },
      });
      expect(blockedOnlyRuntime?.shellEnvironment).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("Codex shell policy merge with real prependBundledToolsToPath", () => {
  it("never synthesizes a bundled-tools-only PATH when shellEnvironment is empty, blocked-only, or lacks PATH", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-codex-bundled-"));
    const bundledToolsDir = path.join(root, "bundled-tools");
    const desktopBuildShellEnv = (env: NodeJS.ProcessEnv, directory?: string): NodeJS.ProcessEnv =>
      prependBundledToolsToPath(
        buildPwrAgentChildProcessEnv(env),
        directory ? { directory } : {},
      );

    try {
      await mkdir(bundledToolsDir, { recursive: true });
      const rgPath = path.join(bundledToolsDir, process.platform === "win32" ? "rg.exe" : "rg");
      await writeFile(rgPath, "#!/bin/sh\nexit 0\n");
      if (process.platform !== "win32") {
        await chmod(rgPath, 0o755);
      }

      const emptyOrBlockedCandidates: Array<Record<string, string>> = [
        {},
        {
          NODE_ENV: "development",
          ELECTRON_RENDERER_URL: "http://localhost:5175",
          ELECTRON_RUN_AS_NODE: "1",
          NODE_OPTIONS: "--require=/tmp/evil.js",
          CODEX_HOME: "/tmp/evil-codex",
          GITHUB_TOKEN: "ghp_secret",
        },
      ];
      for (const shellEnvironment of emptyOrBlockedCandidates) {
        const merged = mergeCodexShellEnvironmentPolicyConfig(
          undefined,
          {
            environmentId: "env",
            environmentName: "Env",
            executionTarget: "local",
            shellEnvironment,
          },
          bundledToolsDir,
          desktopBuildShellEnv,
        ) as Record<string, unknown> | undefined;
        expect(merged).toBeUndefined();
      }

      const nonPathMerged = mergeCodexShellEnvironmentPolicyConfig(
        undefined,
        {
          environmentId: "env",
          environmentName: "Env",
          executionTarget: "local",
          shellEnvironment: {
            VIRTUAL_ENV: "/fixture/venv",
            NODE_ENV: "development",
          },
        },
        bundledToolsDir,
        desktopBuildShellEnv,
      ) as Record<string, unknown>;
      expect(nonPathMerged.allow_login_shell).toBe(false);
      expect(nonPathMerged["shell_environment_policy.set.VIRTUAL_ENV"]).toBe("/fixture/venv");
      expect(nonPathMerged["shell_environment_policy.set.PATH"]).toBeUndefined();

      const withPathMerged = mergeCodexShellEnvironmentPolicyConfig(
        undefined,
        {
          environmentId: "env",
          environmentName: "Env",
          executionTarget: "local",
          shellEnvironment: {
            PATH: "/fixture/node/bin:/usr/bin",
            NVM_DIR: "/fixture/nvm",
            ELECTRON_RUN_AS_NODE: "1",
            GITHUB_TOKEN: "ghp_secret",
            CLAUDE_CONFIG_DIR: "/tmp/evil-claude",
          },
        },
        bundledToolsDir,
        desktopBuildShellEnv,
      ) as Record<string, unknown>;
      expect(withPathMerged.allow_login_shell).toBe(false);
      expect(withPathMerged["shell_environment_policy.set.PATH"]).toBe(
        `${bundledToolsDir}${path.delimiter}/fixture/node/bin:/usr/bin`,
      );
      expect(withPathMerged["shell_environment_policy.set.NVM_DIR"]).toBe("/fixture/nvm");
      expect(withPathMerged["shell_environment_policy.set.ELECTRON_RUN_AS_NODE"]).toBeUndefined();
      expect(withPathMerged["shell_environment_policy.set.GITHUB_TOKEN"]).toBeUndefined();
      expect(withPathMerged["shell_environment_policy.set.CLAUDE_CONFIG_DIR"]).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describePosix("Claude CLAUDE_ENV_FILE real shell oracle", () => {
  it("clears oh-my-zsh lazy nvm wrappers, overrides Homebrew PATH, and round-trips special characters verbatim", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-claude-env-oracle-"));
    const fakeBrewBin = path.join(root, "brew-bin");
    const hydratedBin = path.join(root, "hydrated-bin");
    const inheritedEnvFile = path.join(root, "user-env.sh");
    let envFile: ReturnType<typeof createClaudeEnvFile>;

    try {
      await mkdir(fakeBrewBin, { recursive: true });
      await mkdir(hydratedBin, { recursive: true });
      await writeFile(path.join(fakeBrewBin, "node"), "#!/bin/sh\necho WRONG_BREW_NODE\n");
      await writeFile(path.join(hydratedBin, "node"), "#!/bin/sh\necho HYDRATED_NODE_24\n");
      await chmod(path.join(fakeBrewBin, "node"), 0o755);
      await chmod(path.join(hydratedBin, "node"), 0o755);
      await writeFile(
        inheritedEnvFile,
        `export USER_CUSTOM_VAR='from-user'\nexport PATH='${fakeBrewBin}:/usr/bin:/bin'\n`,
      );

      const trickyValue = `a 'single' "double" $HOME \`echo pwn\` $(echo pwn) ; line1\nline2`;
      envFile = createClaudeEnvFile(
        {
          PATH: `${hydratedBin}:/usr/bin:/bin`,
          NVM_BIN: hydratedBin,
          TRICKY_VAL: trickyValue,
        },
        { inheritedEnvFile, tempRoot: root },
      );
      expect(envFile).toBeDefined();
      expect(statSync(envFile!.filePath).mode & 0o777).toBe(0o600);

      const shell = existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/bash";
      const probeScript = [
        'node() { echo "WRONG_LAZY_SHIM"; }',
        'pnpm() { echo "WRONG_LAZY_SHIM"; }',
        `export PATH=${JSON.stringify(`${fakeBrewBin}:/usr/bin:/bin`)}`,
        `. ${JSON.stringify(envFile!.filePath)}`,
        'printf "NODE_OUT=%s\\n" "$(node)"',
        'printf "USER_VAR=%s\\n" "$USER_CUSTOM_VAR"',
        'printf "NVM_BIN=%s\\n" "$NVM_BIN"',
        'printf "TRICKY_BEGIN\\n%s\\nTRICKY_END\\n" "$TRICKY_VAL"',
      ].join("\n");

      const output = execFileSync(shell, ["-c", probeScript], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin" },
      });

      expect(output).toContain("NODE_OUT=HYDRATED_NODE_24\n");
      expect(output).toContain("USER_VAR=from-user\n");
      expect(output).toContain(`NVM_BIN=${hydratedBin}\n`);
      expect(output).toContain(`TRICKY_BEGIN\n${trickyValue}\nTRICKY_END\n`);

      const createdPath = envFile!.filePath;
      envFile!.cleanup();
      envFile!.cleanup();
      expect(existsSync(createdPath)).toBe(false);
    } finally {
      envFile?.cleanup();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describePosix("Claude CLAUDE_ENV_FILE vault rows real shell oracle", () => {
  // Claude Code's scrub keeps GITHUB_TOKEN and names it does not read as
  // credentials. Promise: after a command's shell sources the file, no
  // variable keeps a Settings vault value, while the operator's own env file
  // and the thread's environment still set what they set.
  it("unsets every vault row before the operator's and the thread's values", async () => {
    const NAMES = ["GITHUB_TOKEN", "ROUTER_BEARER", "MY_GATEWAY_TOKEN", "GATEWAY_ROUTE"];
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-claude-env-vault-"));
    try {
      await fc.assert(fc.asyncProperty(
        fc.subarray(NAMES, { minLength: 1 }),
        fc.subarray(NAMES),
        fc.subarray(NAMES),
        async (vault, thread, operator) => {
          const inherited = path.join(root, "user-env.sh");
          await writeFile(inherited, operator.map((name) => `export ${name}='operator-${name}'\n`).join(""));
          const shellEnvironment = thread.length
            ? Object.fromEntries([["PATH", "/usr/bin:/bin"], ...thread.map((name) => [name, `thread-${name}`])])
            : undefined;
          const envFile = createClaudeEnvFile(shellEnvironment, { inheritedEnvFile: inherited, unsetNames: vault, tempRoot: root });
          expect(envFile).toBeDefined();
          try {
            const output = execFileSync("/bin/sh", ["-c", '. "$1"; env', "sh", envFile!.filePath], {
              encoding: "utf8",
              env: { PATH: "/usr/bin:/bin", ...Object.fromEntries(vault.map((name) => [name, "vault-value"])) },
            });
            expect(output).not.toContain("vault-value");
            for (const name of NAMES) {
              const exported = thread.includes(name) && !isBlockedCapturedShellEnvironmentKey(name);
              const expected = exported ? `thread-${name}` : operator.includes(name) ? `operator-${name}` : undefined;
              const line = output.split("\n").find((entry) => entry.startsWith(`${name}=`));
              expect({ vault, thread, operator, name, line })
                .toEqual({ vault, thread, operator, name, line: expected === undefined ? undefined : `${name}=${expected}` });
            }
          } finally {
            envFile!.cleanup();
          }
        },
      ), {
        // One real shell per run. The examples pin the names Claude Code's
        // scrub keeps, alone and set again by the operator and the thread.
        numRuns: 5,
        examples: [
          [["GITHUB_TOKEN", "ROUTER_BEARER"], [], []],
          [["GITHUB_TOKEN", "GATEWAY_ROUTE"], ["GATEWAY_ROUTE", "GITHUB_TOKEN"], ["GITHUB_TOKEN", "GATEWAY_ROUTE"]],
        ],
      });
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describePosix("ACP AcpBackendAdapter terminal/create hydrated baseEnv", () => {
  it("wires hydrated shellEnvironment through AcpBackendAdapter.createDefaultClient while stripping parent dev/Electron and blocked vars", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-acp-adapter-term-env-"));
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const transports: FakeAcpAgentTransport[] = [];
    const hydratedBin = path.join(root, "hydrated-node-bin");
    const backendId = "acp:gemini" as const;
    let adapter: AcpBackendAdapter | undefined;

    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("NODE_ENV_ELECTRON_VITE", "development");
    vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
    vi.stubEnv("ELECTRON_RENDERER_URL", "http://localhost:5175");
    vi.stubEnv("npm_lifecycle_event", "dev");
    vi.stubEnv("npm_config_registry", "https://polluted.example/");
    vi.stubEnv("PWRAGENT_MCP_TOKEN", "secret-mcp-token");

    try {
      await mkdir(hydratedBin, { recursive: true });
      type DiscoveredAcpAgent = Awaited<ReturnType<AcpBackendAdapterOptions["discoverLocalAcpAgents"]>>[number];
      const agent: DiscoveredAcpAgent = {
        backendId,
        registryId: "gemini",
        name: "Gemini CLI",
        distributionKind: "local",
        distributionSource: "gemini",
        installStatus: "installed",
        authStatus: "not-required",
        verificationStatus: "not-applicable",
        allowlistRuleId: "local-gemini-cli",
        installedAt: 1000,
        updatedAt: 1000,
        launchDescriptor: {
          backendId,
          registryId: "gemini",
          distributionKind: "local",
          command: "gemini",
          args: ["--experimental-acp"],
          env: {},
        },
      };
      store.upsertSession({
        backendId,
        sessionId: "acp-hydrated-session-1",
        status: "idle",
        cwd: root,
        title: "Hydrated ACP session",
        createdAt: 1000,
        updatedAt: 1000,
        executionMode: "full-access",
      });

      adapter = new AcpBackendAdapter({
        acpAgentStore: null,
        acpSessionStore: store,
        captureStores: [],
        createAcpTransport: () => {
          const transport = new FakeAcpAgentTransport();
          transports.push(transport);
          return transport;
        },
        discoverLocalAcpAgents: async () => [agent],
        emit: async () => {},
        handleServerRequest: async () => ({ decision: "accept" }),
      });

      await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("startup"));
      await adapter.prepareSessionEnvironment(backendId, "acp-hydrated-session-1", {
        PATH: `${hydratedBin}:/usr/bin:/bin`,
        NVM_DIR: "/fixture/nvm",
        NODE_OPTIONS: "--require=/tmp/evil.js",
        GITHUB_TOKEN: "ghp_secret",
      });

      const transport = transports.at(-1);
      expect(transport).toBeDefined();
      const created = (await transport!.emitRequest("terminal/create", {
        sessionId: "acp-hydrated-session-1",
        command: "/bin/sh",
        args: [
          "-c",
          [
            'printf "PATH=%s\\nNVM_DIR=%s\\nNODE_ENV=%s\\nNODE_ENV_EV=%s\\nERAN=%s\\nERU=%s\\nNPM_LC=%s\\nNPM_REG=%s\\nNODE_OPT=%s\\nGH_TOK=%s\\nMCP=%s\\n"',
            '"$PATH"',
            '"${NVM_DIR:-}"',
            '"${NODE_ENV:-}"',
            '"${NODE_ENV_ELECTRON_VITE:-}"',
            '"${ELECTRON_RUN_AS_NODE:-}"',
            '"${ELECTRON_RENDERER_URL:-}"',
            '"${npm_lifecycle_event:-}"',
            '"${npm_config_registry:-}"',
            '"${NODE_OPTIONS:-}"',
            '"${GITHUB_TOKEN:-}"',
            '"${PWRAGENT_MCP_TOKEN:-}"',
          ].join(" "),
        ],
        cwd: root,
      })) as { terminalId: string };

      await transport!.emitRequest("terminal/wait_for_exit", {
        sessionId: "acp-hydrated-session-1",
        terminalId: created.terminalId,
      });
      const out = (await transport!.emitRequest("terminal/output", {
        sessionId: "acp-hydrated-session-1",
        terminalId: created.terminalId,
      })) as { output: string };

      const fields = Object.fromEntries(
        out.output
          .trim()
          .split("\n")
          .map((line) => {
            const idx = line.indexOf("=");
            return [line.slice(0, idx), line.slice(idx + 1)];
          }),
      );
      const pathEntries = (fields.PATH ?? "").split(":");
      expect(pathEntries).toContain(hydratedBin);
      expect(pathEntries).toContain("/opt/homebrew/bin");
      expect(fields.NVM_DIR).toBe("/fixture/nvm");
      expect(fields.NODE_ENV).toBe("");
      expect(fields.NODE_ENV_EV).toBe("");
      expect(fields.ERAN).toBe("");
      expect(fields.ERU).toBe("");
      expect(fields.NPM_LC).toBe("");
      expect(fields.NPM_REG).toBe("");
      expect(fields.NODE_OPT).toBe("");
      expect(fields.GH_TOK).toBe("");
      expect(fields.MCP).toBe("");
    } finally {
      vi.unstubAllEnvs();
      await adapter?.close();
      db.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

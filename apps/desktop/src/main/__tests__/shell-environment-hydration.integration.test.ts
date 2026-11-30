import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyLocalCodexEnvironmentSelection } from "../app-server/codex-environment-runtime";
import { createClaudeEnvFile } from "../claude/claude-env-file";
import { AcpAgentClient } from "../acp/acp-client";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { AcpSessionStore } from "../storage/acp-session-store";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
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
          ...process.env,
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
              "export DYLD_INSERT_LIBRARIES=/tmp/evil.dylib",
              "export LD_PRELOAD=/tmp/evil.so",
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

      expect(runtime?.shellEnvironment).toMatchObject({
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

describePosix("ACP AcpAgentClient terminal/create hydrated baseEnv", () => {
  it("passes terminalBaseEnv to client-hosted terminal/create commands while stripping PwrAgent private vars", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-acp-term-env-"));
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const transport = new FakeAcpAgentTransport();
    const hydratedBin = path.join(root, "hydrated-node-bin");
    let client: AcpAgentClient | undefined;

    try {
      await mkdir(hydratedBin, { recursive: true });
      client = new AcpAgentClient({
        backendId: "acp:antigravity",
        agentDisplayName: "Antigravity",
        transport,
        store,
        antigravityFullAccess: true,
        terminalBaseEnv: buildPwrAgentChildProcessEnv(
          {
            PATH: "/usr/bin:/bin",
            ELECTRON_RENDERER_URL: "http://localhost:5175",
            PWRAGENT_MCP_TOKEN: "secret-mcp-token",
          },
          {
            PATH: `${hydratedBin}:/usr/bin:/bin`,
            NVM_DIR: "/fixture/nvm",
          },
        ),
      });
      await client.initialize();
      const started = await client.startSession({
        cwd: root,
        executionMode: "full-access",
      });

      const created = (await transport.emitRequest("terminal/create", {
        sessionId: started.sessionId,
        command: "/bin/sh",
        args: [
          "-c",
          'printf "PATH=%s|NVM_DIR=%s|ERU=%s|MCP=%s" "$PATH" "$NVM_DIR" "${ELECTRON_RENDERER_URL:-}" "${PWRAGENT_MCP_TOKEN:-}"',
        ],
        cwd: root,
      })) as { terminalId: string };

      await transport.emitRequest("terminal/wait_for_exit", {
        sessionId: started.sessionId,
        terminalId: created.terminalId,
      });
      const out = (await transport.emitRequest("terminal/output", {
        sessionId: started.sessionId,
        terminalId: created.terminalId,
      })) as { output: string };

      expect(out.output).toBe(`PATH=${hydratedBin}:/usr/bin:/bin|NVM_DIR=/fixture/nvm|ERU=|MCP=`);
    } finally {
      await client?.dispose();
      db.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

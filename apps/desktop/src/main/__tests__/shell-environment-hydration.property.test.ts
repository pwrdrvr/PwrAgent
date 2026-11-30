import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { setupVariablesForAgent } from "@pwragent/owner-core/agent-setup-variables";
import { mergeCodexShellEnvironmentPolicyConfig } from "@pwragent/owner-core/codex-app-server/client";
import {
  isBlockedCapturedShellEnvironmentKey,
  sanitizeLocalEnvironmentCommandEnv,
  shouldPersistCapturedShellEnvironmentKey,
} from "../app-server/codex-environment-runtime";
import {
  buildClaudeEnvFileScript,
  CLAUDE_LAZY_SHIM_FUNCTIONS,
  createClaudeEnvFile,
} from "../claude/claude-env-file";

const safeSuffixArb = fc.stringMatching(/^[A-Z0-9_]{1,12}$/);
const safeEnvValueArb = fc
  .string({ maxLength: 40 })
  .filter((value) => !value.includes("\0") && !value.includes("://"));

function randomCase(value: string, mask: number): string {
  return [...value]
    .map((char, index) => ((mask >> (index % 16)) & 1 ? char.toLowerCase() : char.toUpperCase()))
    .join("");
}

describe("shell environment capture hygiene and hard-denylist", () => {
  it("never persists blocked loader, harness, dev-runner, or secret keys regardless of casing", () => {
    const blockedKeyArb = fc.oneof(
      fc.constantFrom(
        "BASH_ENV",
        "BASHOPTS",
        "ENV",
        "IFS",
        "INIT_CWD",
        "NODE_ENV",
        "NODE_ENV_ELECTRON_VITE",
        "NODE_EXTRA_CA_CERTS",
        "NODE_OPTIONS",
        "NPM_COMMAND",
        "NPM_CONFIG_NODE_GYP",
        "NPM_CONFIG_USER_AGENT",
        "NPM_EXECPATH",
        "NPM_NODE_EXECPATH",
        "PROMPT_COMMAND",
        "SHELLOPTS",
        "ZDOTDIR",
      ),
      fc
        .tuple(
          fc.constantFrom(
            "DYLD_",
            "LD_",
            "CODEX_",
            "CLAUDE_",
            "ANTHROPIC_",
            "OPENAI_",
            "XAI_",
            "GROK_",
            "GEMINI_",
            "PWRAGENT_",
            "ELECTRON_",
            "NPM_LIFECYCLE_",
            "NPM_PACKAGE_",
          ),
          safeSuffixArb,
        )
        .map(([prefix, suffix]) => `${prefix}${suffix}`),
      fc
        .tuple(
          fc.constantFrom("NVM_", "NODE_", "PNPM_", "MISE_"),
          fc.constantFrom("TOKEN", "SECRET", "PASSWORD", "PASSWD", "AUTH", "CREDENTIAL", "COOKIE", "KEY"),
          safeSuffixArb,
        )
        .map(([prefix, secretWord, suffix]) => `${prefix}${secretWord}_${suffix}`),
    );

    fc.assert(
      fc.property(blockedKeyArb, fc.integer({ min: 0, max: 65_535 }), safeEnvValueArb, (rawKey, caseMask, value) => {
        const key = randomCase(rawKey, caseMask);
        expect(isBlockedCapturedShellEnvironmentKey(key)).toBe(true);
        expect(shouldPersistCapturedShellEnvironmentKey(key, value)).toBe(false);
      }),
      { numRuns: 50 },
    );
  });

  it("persists safe toolchain variables including FNM_ and __MISE_DIFF", () => {
    const safeToolchainKeyArb = fc.oneof(
      fc.constantFrom(
        "PATH",
        "MANPATH",
        "INFOPATH",
        "__MISE_DIFF",
        "JAVA_HOME",
        "GOROOT",
        "GOPATH",
        "CARGO_HOME",
        "VIRTUAL_ENV",
        "CONDA_PREFIX",
      ),
      fc
        .tuple(
          fc.constantFrom("NVM_", "FNM_", "PNPM_", "MISE_", "PYENV_", "RBENV_", "BUN_", "DENO_"),
          fc.constantFrom("DIR", "BIN", "HOME", "VERSION", "MULTISHELL_PATH", "ROOT", "SHIM"),
        )
        .map(([prefix, suffix]) => `${prefix}${suffix}`),
    );

    fc.assert(
      fc.property(safeToolchainKeyArb, safeEnvValueArb, (key, value) => {
        expect(shouldPersistCapturedShellEnvironmentKey(key, value)).toBe(true);
      }),
      { numRuns: 50 },
    );
  });

  it("strips parent Electron, dev-runner, npm lifecycle, and terminal vars before running setup", () => {
    const pollutedKeyArb = fc.oneof(
      fc.constantFrom(
        "ELECTRON_RUN_AS_NODE",
        "ELECTRON_RENDERER_URL",
        "VITE_DEV_SERVER_URL",
        "MAIN_VITE_FOO",
        "NODE_ENV",
        "NODE_ENV_ELECTRON_VITE",
        "INIT_CWD",
        "npm_execpath",
        "npm_node_execpath",
        "npm_command",
        "npm_lifecycle_event",
        "npm_lifecycle_script",
        "npm_package_json",
        "npm_package_name",
        "npm_config_user_agent",
        "npm_config_node_gyp",
        "COLORTERM",
        "TERM_PROGRAM",
      ),
      safeSuffixArb.map((suffix) => `npm_package_${suffix.toLowerCase()}`),
      safeSuffixArb.map((suffix) => `npm_config_${suffix.toLowerCase()}`),
    );

    fc.assert(
      fc.property(
        fc.uniqueArray(pollutedKeyArb, { minLength: 1, maxLength: 8 }),
        safeEnvValueArb,
        (keys, pathValue) => {
          const input: NodeJS.ProcessEnv = { PATH: pathValue };
          for (const key of keys) {
            input[key] = "polluted";
          }
          const sanitized = sanitizeLocalEnvironmentCommandEnv(input);
          for (const key of keys) {
            expect(sanitized[key]).toBeUndefined();
          }
          expect(sanitized.TERM).toBe("dumb");
          expect(sanitized.NO_COLOR).toBe("1");
          expect(sanitized.PATH).toBe(pathValue);
        },
      ),
      { numRuns: 50 },
    );
  });
});

describe("Codex hydrated-thread shell policy isolation", () => {
  it("disables login shells and shell snapshots iff a local hydrated environment supplies valid vars", () => {
    const validKeyArb = fc.constantFrom("PATH", "NVM_DIR", "NVM_BIN", "JAVA_HOME", "VIRTUAL_ENV", "__MISE_DIFF");
    const blockedKeyArb = fc.constantFrom(
      "ELECTRON_RENDERER_URL",
      "ELECTRON_RUN_AS_NODE",
      "NODE_ENV",
      "NODE_ENV_ELECTRON_VITE",
      "NODE_OPTIONS",
      "DYLD_INSERT_LIBRARIES",
      "LD_PRELOAD",
      "BASH_ENV",
      "CODEX_HOME",
      "CLAUDE_CONFIG_DIR",
      "ANTHROPIC_API_KEY",
      "GITHUB_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "npm_lifecycle_event",
      "npm_package_json",
    );

    fc.assert(
      fc.property(
        fc.dictionary(validKeyArb, safeEnvValueArb, { minKeys: 1, maxKeys: 4 }),
        fc.dictionary(blockedKeyArb, safeEnvValueArb, { minKeys: 0, maxKeys: 3 }),
        (validEnv, blockedEnv) => {
          const merged = mergeCodexShellEnvironmentPolicyConfig(
            undefined,
            {
              environmentId: "env",
              environmentName: "Env",
              executionTarget: "local",
              shellEnvironment: { ...validEnv, ...blockedEnv },
            },
          ) as Record<string, unknown> | undefined;

          expect(merged?.allow_login_shell).toBe(false);
          expect(merged?.["features.shell_snapshot"]).toBe(false);
          for (const [key, value] of Object.entries(validEnv)) {
            expect(merged?.[`shell_environment_policy.set.${key}`]).toBe(value);
          }
          for (const key of Object.keys(blockedEnv)) {
            expect(merged?.[`shell_environment_policy.set.${key}`]).toBeUndefined();
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("filters blocked keys in setupVariablesForAgent and returns undefined when only blocked keys remain", () => {
    const blockedOnly = setupVariablesForAgent(
      {
        environmentId: "env",
        environmentName: "Env",
        executionTarget: "local",
        shellEnvironment: {
          NODE_ENV: "development",
          NODE_OPTIONS: "--require=/evil.js",
          CLAUDE_CODE_OAUTH_TOKEN: "secret",
          ELECTRON_RUN_AS_NODE: "1",
        },
      },
      true,
    );
    expect(blockedOnly).toBeUndefined();

    const mixed = setupVariablesForAgent(
      {
        environmentId: "env",
        environmentName: "Env",
        executionTarget: "local",
        shellEnvironment: {
          PATH: "/fixture/node/bin:/usr/bin",
          NVM_DIR: "/fixture/nvm",
          NODE_ENV: "development",
          GITHUB_TOKEN: "ghp_secret",
          CLAUDE_CONFIG_DIR: "/evil",
        },
      },
      true,
    );
    expect(mixed).toEqual({
      PATH: "/fixture/node/bin:/usr/bin",
      NVM_DIR: "/fixture/nvm",
    });
  });

  it("never invokes buildShellEnvironment when shellEnvironment is empty, blocked-only, or lacks PATH", () => {
    const buildShellEnvironment = (
      env: NodeJS.ProcessEnv,
      dir?: string,
    ): NodeJS.ProcessEnv => ({
      ...env,
      PATH: env.PATH ? `${dir ?? "/bundled"}:${env.PATH}` : (dir ?? "/bundled"),
    });

    const emptyOrBlockedCandidates: Array<Record<string, string>> = [
      {},
      {
        NODE_ENV: "development",
        ELECTRON_RENDERER_URL: "http://localhost:5175",
        ELECTRON_RUN_AS_NODE: "1",
        NODE_OPTIONS: "--require=/evil.js",
        GITHUB_TOKEN: "ghp_secret",
        CODEX_HOME: "/evil",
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
        "/bundled/rg",
        buildShellEnvironment,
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
      "/bundled/rg",
      buildShellEnvironment,
    ) as Record<string, unknown>;
    expect(nonPathMerged.allow_login_shell).toBe(false);
    expect(nonPathMerged["shell_environment_policy.set.VIRTUAL_ENV"]).toBe("/fixture/venv");
    expect(nonPathMerged["shell_environment_policy.set.PATH"]).toBeUndefined();
    expect(nonPathMerged["shell_environment_policy.set.NODE_ENV"]).toBeUndefined();
  });

  it("leaves allow_login_shell and shell_snapshot untouched when no hydrated vars apply", () => {
    const nonHydratedRuntimes: Array<Parameters<typeof mergeCodexShellEnvironmentPolicyConfig>[1]> = [
      undefined,
      { environmentId: "env", environmentName: "Env", executionTarget: "remote", shellEnvironment: { PATH: "/a" } },
      { environmentId: "env", environmentName: "Env", executionTarget: "local", shellEnvironment: {} },
      {
        environmentId: "env",
        environmentName: "Env",
        executionTarget: "local",
        shellEnvironment: { ELECTRON_RENDERER_URL: "http://localhost:5175", NODE_ENV: "development" },
      },
    ];

    for (const runtime of nonHydratedRuntimes) {
      const merged = mergeCodexShellEnvironmentPolicyConfig(undefined, runtime) as
        | Record<string, unknown>
        | undefined;
      expect(merged?.allow_login_shell).toBeUndefined();
      expect(merged?.["features.shell_snapshot"]).toBeUndefined();
    }
  });

  it("merges shell_snapshot: false into an existing features object without emitting a duplicate dotted key", () => {
    const merged = mergeCodexShellEnvironmentPolicyConfig(
      {
        features: { code_mode: true, shell_snapshot: true },
        "features.shell_snapshot": true,
      },
      {
        environmentId: "env",
        environmentName: "Env",
        executionTarget: "local",
        shellEnvironment: { PATH: "/fixture/node/bin:/usr/bin" },
      },
    ) as Record<string, unknown>;

    expect(merged.allow_login_shell).toBe(false);
    expect(merged.features).toEqual({ code_mode: true, shell_snapshot: false });
    expect(merged["features.shell_snapshot"]).toBeUndefined();
    expect(merged["shell_environment_policy.set.PATH"]).toBe("/fixture/node/bin:/usr/bin");
  });
});

describe("Claude CLAUDE_ENV_FILE builder", () => {
  it("builds deterministic scripts that clear lazy shims, exclude blocked keys, and never self-source CLAUDE_ENV_FILE", () => {
    const envNameArb = fc
      .stringMatching(/^[A-Z][A-Z0-9_]{0,12}$/)
      .filter((key) => key !== "CLAUDE_ENV_FILE" && !isBlockedCapturedShellEnvironmentKey(key));
    const arbitraryShellValueArb = fc
      .string({ maxLength: 60 })
      .filter((value) => !value.includes("\0"));

    fc.assert(
      fc.property(
        fc.dictionary(envNameArb, arbitraryShellValueArb, { minKeys: 1, maxKeys: 6 }),
        (vars) => {
          const script = buildClaudeEnvFileScript({
            ...vars,
            CLAUDE_ENV_FILE: "/should/not/self-export",
            NODE_ENV: "development",
            NODE_OPTIONS: "--require=/evil.js",
            npm_lifecycle_event: "dev",
            DYLD_INSERT_LIBRARIES: "/evil.dylib",
            LD_PRELOAD: "/evil.so",
            BASH_ENV: "/evil.sh",
            ELECTRON_RENDERER_URL: "http://localhost:5175",
            CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
            ANTHROPIC_API_KEY: "api-secret",
            ANTHROPIC_AUTH_TOKEN: "auth-secret",
            CLAUDE_CONFIG_DIR: "/evil-claude",
          });
          expect(script).toBeDefined();
          for (const blocked of [
            "CLAUDE_ENV_FILE",
            "NODE_ENV",
            "NODE_OPTIONS",
            "npm_lifecycle_event",
            "DYLD_INSERT_LIBRARIES",
            "LD_PRELOAD",
            "BASH_ENV",
            "ELECTRON_RENDERER_URL",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "CLAUDE_CONFIG_DIR",
          ]) {
            expect(script).not.toContain(`export ${blocked}=`);
          }
          for (const shim of CLAUDE_LAZY_SHIM_FUNCTIONS) {
            expect(script).toContain(shim);
          }
          for (const key of Object.keys(vars)) {
            expect(script).toContain(`export ${key}=`);
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("returns undefined when shellEnvironment contains only blocked keys", () => {
    expect(
      buildClaudeEnvFileScript({
        NODE_ENV: "development",
        NODE_OPTIONS: "--require=/evil.js",
        CLAUDE_CODE_OAUTH_TOKEN: "secret",
        ANTHROPIC_API_KEY: "secret",
        ELECTRON_RENDERER_URL: "http://localhost:5175",
      }),
    ).toBeUndefined();
  });

  it("returns undefined on Windows", () => {
    expect(
      createClaudeEnvFile({ PATH: "C:\\node" }, { platform: "win32" }),
    ).toBeUndefined();
  });
});

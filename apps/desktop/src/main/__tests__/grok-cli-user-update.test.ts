import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { AcpAgentUpdateStatus } from "@pwragent/shared/contracts/backend";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import {
  externalGrokTarget,
  planGrokCliUpdate,
  runGrokCliUserUpdate,
  type GrokCliUpdateInvocationPlan,
} from "../acp/grok-cli-user-update";

const segment = fc.stringMatching(/^[a-z][a-z0-9._-]{0,11}$/u);
// Install homes, minus paths the package-manager rules would claim.
const homeArb = fc.array(segment, { minLength: 1, maxLength: 4 })
  .map((parts) => `/${parts.join("/")}`)
  .filter((home) => !/\/nix\/store(?:\/|$)|\/mise\/installs(?:\/|$)/u.test(home));
const versionArb = fc
  .tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 9 }), fc.integer({ min: 0, max: 120 }))
  .map((parts) => parts.join("."));

function plan(params: { command: string; realCommand?: string; downloads?: readonly string[] }) {
  const downloads = new Set(params.downloads ?? []);
  return planGrokCliUpdate({
    command: params.command,
    realCommand: params.realCommand ?? params.command,
    platform: "darwin",
    env: { GROK_HOME: "/somewhere/else" },
    pathExists: async (candidate) => downloads.has(candidate),
  });
}

describe("planGrokCliUpdate", () => {
  it.each(["0.1.151", "0.1.151-alpha.2", "0.1.151-RC.1"])("reads version %s from the active download", async (version) => {
    const result = await plan({
      command: "/opt/grok/bin/grok",
      realCommand: `/opt/grok/downloads/grok-${version}-macos-aarch64`,
    });
    expect(result.installedVersion).toBe(version);
  });

  it("pins GROK_HOME to the install script's own home, whatever the inherited one says", async () => {
    await fc.assert(fc.asyncProperty(homeArb, versionArb, fc.boolean(), async (home, version, viaBin) => {
      const real = `${home}/downloads/grok-${version}-macos-aarch64`;
      const result = await plan({
        command: viaBin ? `${home}/bin/grok` : real,
        realCommand: real,
      });
      expect(result.installedVersion).toBe(version);
      expect(result.canRunUpdate).toBe(true);
      expect(result.invocation?.file).toBe(viaBin ? `${home}/bin/grok` : real);
      expect(result.invocation?.args).toEqual(["update"]);
      expect(result.invocation?.env.GROK_HOME).toBe(home);
      // An npx parent's user agent would steer the script install to npm.
      expect(Object.hasOwn(result.invocation?.env ?? {}, "npm_config_user_agent")).toBe(true);
      expect(result.invocation?.env.npm_config_user_agent).toBeUndefined();
    }));
  });

  it("treats a bare bin/grok as a script install only beside a downloads folder", async () => {
    await fc.assert(fc.asyncProperty(homeArb, fc.boolean(), async (home, hasDownloads) => {
      const result = await plan({
        command: `${home}/bin/grok`,
        downloads: hasDownloads ? [`${home}/downloads`] : [],
      });
      expect(result.canRunUpdate).toBe(true);
      expect(result.invocation?.env.GROK_HOME).toBe(hasDownloads ? home : undefined);
    }));
  });

  it("never runs grok update over an install a package manager owns", async () => {
    const owned = fc.oneof(
      fc.tuple(homeArb, versionArb).map(([prefix, version]) => ({
        real: `${prefix}/Caskroom/grok-cli/${version}/grok`,
        manager: "homebrew" as const,
        upgradeCommand: "brew upgrade --cask grok-cli",
      })),
      fc.tuple(homeArb, versionArb).map(([prefix, version]) => ({
        real: `${prefix}/mise/installs/grok/${version}/bin/grok`,
        manager: "mise" as const,
        upgradeCommand: "mise upgrade grok",
      })),
      fc.tuple(segment, versionArb).map(([hash, version]) => ({
        real: `/nix/store/${hash}-grok-${version}/bin/grok`,
        manager: "nix" as const,
        upgradeCommand: undefined,
      })),
    );
    await fc.assert(fc.asyncProperty(owned, homeArb, async (install, home) => {
      // Even beside a downloads folder, the manager's ownership wins.
      const result = await plan({
        command: `${home}/bin/grok`,
        realCommand: install.real,
        downloads: [`${home}/downloads`],
      });
      expect(result).toEqual({
        canRunUpdate: false,
        manager: install.manager,
        ...(install.upgradeCommand ? { upgradeCommand: install.upgradeCommand } : {}),
      });
    }));
  });

  it.each([
    {
      name: "a Homebrew formula keg",
      command: "/opt/homebrew/bin/grok",
      realCommand: "/opt/homebrew/Cellar/grok/1.0.89/bin/grok",
      expected: { canRunUpdate: false, manager: "homebrew", upgradeCommand: "brew upgrade grok" },
    },
    {
      name: "a mise backend install, which has no plain tool name",
      command: "/home/op/.local/share/mise/installs/npm-xai-official-grok/1.0.89/bin/grok",
      realCommand: "/home/op/.local/share/mise/installs/npm-xai-official-grok/1.0.89/bin/grok",
      expected: { canRunUpdate: false, manager: "mise", upgradeCommand: "mise upgrade" },
    },
    {
      name: "a bare command name, which PATH would resolve",
      command: "grok",
      realCommand: "grok",
      expected: { canRunUpdate: false },
    },
  ])("leaves $name alone", async ({ command, realCommand, expected }) => {
    await expect(plan({ command, realCommand })).resolves.toEqual(expected);
  });

  // A Scoop shim is a launcher executable, so its real path is the shim.
  it.each([
    "C:\\Users\\op\\scoop\\apps\\grok\\current\\grok.exe",
    "C:\\Users\\op\\scoop\\shims\\grok.exe",
  ])("leaves a Scoop app to Scoop when its real path is %s", async (realCommand) => {
    await expect(planGrokCliUpdate({
      command: "C:\\Users\\op\\scoop\\shims\\grok.exe",
      realCommand,
      platform: "win32",
      env: {},
      pathExists: async () => false,
    })).resolves.toEqual({ canRunUpdate: false, manager: "scoop", upgradeCommand: "scoop update grok" });
  });

  it("keeps grok update for an npm global inside a Homebrew formula keg", async () => {
    const result = await plan({
      command: "/opt/homebrew/bin/grok",
      realCommand: "/opt/homebrew/Cellar/node/25.1.0/lib/node_modules/@xai-official/grok/bin/grok",
    });
    expect(result.canRunUpdate).toBe(true);
    expect(result.invocation?.env.GROK_HOME).toBeUndefined();
    expect(result.invocation?.env.npm_config_allow_scripts).toBe("@xai-official/grok");
  });

  it("wraps a Windows npm shim in cmd.exe", async () => {
    const result = await planGrokCliUpdate({
      command: "C:\\Users\\op\\AppData\\Roaming\\npm\\grok.cmd",
      realCommand: "C:\\Users\\op\\AppData\\Roaming\\npm\\grok.cmd",
      platform: "win32",
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      pathExists: async () => false,
    });
    expect(result.invocation).toMatchObject({
      file: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "\"\"C:\\Users\\op\\AppData\\Roaming\\npm\\grok.cmd\" update\""],
      windowsVerbatimArguments: true,
    });
  });
});

function record(overrides: Partial<AcpInstalledAgentRecord> = {}): AcpInstalledAgentRecord {
  return {
    backendId: "acp:grok",
    registryId: "grok",
    name: "Grok",
    installStatus: "installed",
    version: "1.0.89",
    activeCommand: "/home/op/.grok/bin/grok",
    ...overrides,
  } as AcpInstalledAgentRecord;
}

describe("externalGrokTarget", () => {
  it("names only an installed vendor Grok, never a PwrAgent build", () => {
    expect(externalGrokTarget(record())?.command).toBe("/home/op/.grok/bin/grok");
    expect(externalGrokTarget(record({ installStatus: "not-installed" }))).toBeUndefined();
    expect(externalGrokTarget(record({
      activeCommand: undefined,
      launchDescriptor: {
        backendId: "acp:grok",
        registryId: "grok",
        distributionKind: "local",
        command: "/opt/grok",
        args: [],
        env: { GROK_INSTALLER: "pwragent" },
      },
    }))).toBeUndefined();
    expect(externalGrokTarget(undefined)).toBeUndefined();
  });
});

describe("runGrokCliUserUpdate", () => {
  const target = { record: record(), command: "/home/op/.grok/bin/grok" };
  const runnable: GrokCliUpdateInvocationPlan = {
    canRunUpdate: true,
    upgradeCommand: "grok update",
    invocation: { file: target.command, args: ["update"], env: {} },
  };
  const status = (currentVersion: string, latestVersion: string): AcpAgentUpdateStatus => ({
    status: currentVersion === latestVersion ? "up-to-date" : "available",
    checkedAt: 1,
    currentVersion,
    latestVersion,
  });

  it("succeeds only when the installer exits cleanly and Grok's own check moved", async () => {
    await fc.assert(fc.asyncProperty(
      fc.option(fc.integer({ min: 1, max: 255 }), { nil: undefined }),
      fc.boolean(),
      fc.boolean(),
      async (failedExit, timedOut, moved) => {
        const run = vi.fn(async () => ({
          exitCode: failedExit ?? 0,
          signal: null,
          outputTail: "Downloading...\nerror: network unreachable\n",
          timedOut,
        }));
        const check = vi.fn(async () => moved ? status("1.0.96", "1.0.96") : status("1.0.89", "1.0.96"));
        const result = await runGrokCliUserUpdate({ target, plan: runnable, env: {}, run, check });
        const shouldSucceed = failedExit === undefined && !timedOut && moved;
        expect(result.ok).toBe(shouldSucceed);
        if (result.ok) expect(result.version).toBe("1.0.96");
        if (failedExit !== undefined || timedOut) {
          expect(check).not.toHaveBeenCalled();
          expect(!result.ok && result.message).toContain("error: network unreachable");
        }
      },
    ));
  });

  it("ignores a status recorded for another command when judging the run", async () => {
    const result = await runGrokCliUserUpdate({
      target: {
        command: target.command,
        record: record({
          version: "1.0.89",
          updateCommand: "/usr/local/bin/grok",
          update: status("1.0.80", "1.0.96"),
        }),
      },
      plan: runnable,
      env: {},
      run: async () => ({ exitCode: 0, signal: null, outputTail: "", timedOut: false }),
      check: async () => status("1.0.89", "1.0.96"),
    });
    expect(result).toEqual({ ok: false, message: "grok update finished, but Grok is still 1.0.89." });
  });

  it("never runs anything for a plan PwrAgent cannot run", async () => {
    const run = vi.fn();
    const result = await runGrokCliUserUpdate({
      target,
      plan: { canRunUpdate: false, manager: "homebrew", upgradeCommand: "brew upgrade --cask grok" },
      env: {},
      run,
    });
    expect(run).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: false,
      message: "PwrAgent does not update this Grok install. Run brew upgrade --cask grok instead.",
    });
  });
});

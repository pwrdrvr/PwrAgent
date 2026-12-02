import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AcpAgentUpdateStatus } from "@pwragent/shared/contracts/backend";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import { planGrokCliUpdate, runGrokCliUserUpdate } from "../acp/grok-cli-user-update";

const RUNS = Number(process.env.MBT_RUNS ?? 25);

/*
 * Oracle for the planner: who owns the file PwrAgent launches. `grok update`
 * replaces only installs it made itself (the x.ai script) or an npm global it
 * reinstalls through npm. Anything a package manager owns must stay with that
 * manager, or `grok update` drops a second copy beside it and the launched
 * command never moves.
 */
type Layout =
  | { kind: "script-bin"; home: string; version: string }
  | { kind: "script-direct"; home: string; version: string }
  | { kind: "npm-keg"; prefix: string }
  | { kind: "cask"; prefix: string; cask: string; version: string }
  | { kind: "formula"; prefix: string; version: string }
  | { kind: "mise-install"; data: string; version: string }
  | { kind: "mise-shim"; data: string; miseBinary: string }
  | { kind: "nix-profile"; home: string; hash: string };

type Install = {
  command: string;
  realCommand: string;
  directories: string[];
  owner: "grok" | "npm" | "homebrew" | "mise" | "nix";
  grokHome?: string;
};

function install(layout: Layout): Install {
  switch (layout.kind) {
    case "script-bin":
      return {
        command: `${layout.home}/bin/grok`,
        realCommand: `${layout.home}/downloads/grok-${layout.version}-macos-aarch64`,
        directories: [`${layout.home}/downloads`],
        owner: "grok",
        grokHome: layout.home,
      };
    case "script-direct":
      return {
        command: `${layout.home}/downloads/grok-${layout.version}-macos-aarch64`,
        realCommand: `${layout.home}/downloads/grok-${layout.version}-macos-aarch64`,
        directories: [`${layout.home}/downloads`],
        owner: "grok",
        grokHome: layout.home,
      };
    case "npm-keg":
      return {
        command: `${layout.prefix}/bin/grok`,
        realCommand: `${layout.prefix}/Cellar/node/25.1.0/lib/node_modules/@xai-official/grok/bin/grok`,
        directories: [],
        owner: "npm",
      };
    case "cask":
      return {
        command: `${layout.prefix}/bin/grok`,
        realCommand: `${layout.prefix}/Caskroom/${layout.cask}/${layout.version}/grok`,
        directories: [],
        owner: "homebrew",
      };
    case "formula":
      return {
        command: `${layout.prefix}/bin/grok`,
        realCommand: `${layout.prefix}/Cellar/grok/${layout.version}/bin/grok`,
        directories: [],
        owner: "homebrew",
      };
    case "mise-install":
      return {
        command: `${layout.data}/mise/installs/grok/${layout.version}/bin/grok`,
        realCommand: `${layout.data}/mise/installs/grok/${layout.version}/bin/grok`,
        directories: [],
        owner: "mise",
      };
    case "mise-shim":
      // mise shims are symlinks to the mise binary, which picks the tool.
      return {
        command: `${layout.data}/mise/shims/grok`,
        realCommand: layout.miseBinary,
        directories: [],
        owner: "mise",
      };
    case "nix-profile":
      return {
        command: `${layout.home}/.nix-profile/bin/grok`,
        realCommand: `/nix/store/${layout.hash}-grok/bin/grok`,
        directories: [],
        owner: "nix",
      };
  }
}

const segment = fc.stringMatching(/^[a-z][a-z0-9_-]{0,7}$/u)
  .filter((name) => !["nix", "mise", "bin", "downloads", "shims", "installs"].includes(name));
const dir = fc.array(segment, { minLength: 1, maxLength: 3 }).map((parts) => `/${parts.join("/")}`);
const version = fc.tuple(fc.nat(2), fc.nat(9), fc.nat(120)).map((parts) => parts.join("."));
const layout: fc.Arbitrary<Layout> = fc.oneof(
  fc.record({ kind: fc.constant("script-bin" as const), home: dir, version }),
  fc.record({ kind: fc.constant("script-direct" as const), home: dir, version }),
  fc.record({ kind: fc.constant("npm-keg" as const), prefix: dir }),
  fc.record({ kind: fc.constant("cask" as const), prefix: dir, cask: segment, version }),
  fc.record({ kind: fc.constant("formula" as const), prefix: dir, version }),
  fc.record({ kind: fc.constant("mise-install" as const), data: dir, version }),
  fc.record({
    kind: fc.constant("mise-shim" as const),
    data: dir,
    miseBinary: fc.constantFrom(
      "/opt/homebrew/Cellar/mise/2026.11.0/bin/mise",
      "/home/op/.local/bin/mise",
    ),
  }),
  fc.record({ kind: fc.constant("nix-profile" as const), home: dir, hash: segment }),
);

async function planFor(scenario: { layout: Layout; inheritedGrokHome?: string }) {
  const resolved = install(scenario.layout);
  const directories = new Set(resolved.directories);
  const plan = await planGrokCliUpdate({
    command: resolved.command,
    realCommand: resolved.realCommand,
    platform: "darwin",
    env: scenario.inheritedGrokHome ? { GROK_HOME: scenario.inheritedGrokHome } : {},
    pathExists: async (candidate) => directories.has(candidate),
  });
  return { resolved, plan };
}

async function checkPlan(scenario: { layout: Layout; inheritedGrokHome?: string }) {
  const { resolved, plan } = await planFor(scenario);
  const runnable = resolved.owner === "grok" || resolved.owner === "npm";
  expect({
    owner: resolved.owner,
    canRunUpdate: plan.canRunUpdate,
    manager: plan.manager,
    grokHome: plan.invocation?.env.GROK_HOME,
  }).toEqual({
    owner: resolved.owner,
    canRunUpdate: runnable,
    manager: runnable ? undefined : resolved.owner,
    // Only a script install pins its home; an npm global must not inherit one.
    grokHome: runnable ? resolved.grokHome : undefined,
  });
}

describe("planGrokCliUpdate install ownership model", () => {
  // Caught: a mise shim resolves to the mise binary, not to an `installs`
  // path, so it was planned as runnable and `grok update` would have put a
  // second Grok under ~/.grok while mise kept launching the old one.
  it("leaves a mise shim to mise", () => checkPlan({
    layout: { kind: "mise-shim", data: "/home/op/.local/share", miseBinary: "/home/op/.local/bin/mise" },
  }));

  it("runs grok update only for installs Grok or npm own", async () => {
    await fc.assert(fc.asyncProperty(
      fc.record({ layout, inheritedGrokHome: fc.option(dir, { nil: undefined }) }),
      checkPlan,
    ), { numRuns: RUNS });
  });
});

/*
 * Oracle for a run: report success only when the update is confirmed, by
 * Grok's own check saying it is current or by a version newer than the one
 * the offer was made against. Anything else must return the failure, or the
 * toast announces an update that did not happen.
 */
type RunScenario = {
  recordVersion?: string;
  offeredFrom?: string;
  /** The stored status was written for another command (an earlier Grok). */
  offerForOtherCommand?: boolean;
  exitCode: number | null;
  timedOut: boolean;
  check:
    | { status: "failed" }
    | { status: "up-to-date"; currentVersion: string }
    | { status: "available"; currentVersion: string; latestVersion: string };
};

// Grok's alpha channel publishes prerelease versions such as 0.1.151-alpha.2.
const RUN_VERSIONS = ["1.0.89", "1.0.93", "1.0.96", "1.0.97-alpha.2", "1.0.97"] as const;
const runVersion = fc.constantFrom(...RUN_VERSIONS);
// Release order, written out so the oracle does not share the code's parser.
const releaseRank = (version: string) => RUN_VERSIONS.indexOf(version as (typeof RUN_VERSIONS)[number]);
// The toast hides an offer whose version differs from the recorded one, so a
// recorded version, when there is one, is the version the offer was made for.
// A status left over from another command carries no such promise.
const runScenario: fc.Arbitrary<RunScenario> = fc.record({
  offeredFrom: fc.option(runVersion, { nil: undefined }),
  offerForOtherCommand: fc.boolean(),
  recorded: fc.boolean(),
  otherRecord: fc.option(runVersion, { nil: undefined }),
  exitCode: fc.constantFrom(0, 0, 1, null),
  timedOut: fc.boolean(),
  check: fc.oneof(
    fc.constant({ status: "failed" as const }),
    fc.record({ status: fc.constant("up-to-date" as const), currentVersion: runVersion }),
    fc.record({
      status: fc.constant("available" as const),
      currentVersion: runVersion,
      latestVersion: fc.constant("1.0.97"),
    }),
  ),
}, { requiredKeys: ["offerForOtherCommand", "recorded", "exitCode", "timedOut", "check"] }).map(
  ({ recorded, otherRecord, ...rest }): RunScenario => {
    const recordVersion = rest.offeredFrom && !rest.offerForOtherCommand
      ? (recorded ? rest.offeredFrom : undefined)
      : otherRecord;
    return { ...rest, ...(recordVersion ? { recordVersion } : {}) };
  },
);

async function checkRun(scenario: RunScenario) {
  const record = {
    backendId: "acp:grok",
    registryId: "grok",
    installStatus: "installed",
    ...(scenario.recordVersion ? { version: scenario.recordVersion } : {}),
    ...(scenario.offeredFrom
      ? {
          update: {
            status: "available",
            checkedAt: 1,
            currentVersion: scenario.offeredFrom,
            latestVersion: "1.0.97",
          },
          updateCommand: scenario.offerForOtherCommand ? "/usr/local/bin/grok" : "/home/op/.grok/bin/grok",
        }
      : {}),
  } as Partial<AcpInstalledAgentRecord> as AcpInstalledAgentRecord;
  const result = await runGrokCliUserUpdate({
    target: { record, command: "/home/op/.grok/bin/grok" },
    plan: {
      canRunUpdate: true,
      invocation: { file: "/home/op/.grok/bin/grok", args: ["update"], env: {} },
    },
    env: {},
    run: async () => ({
      exitCode: scenario.exitCode,
      signal: scenario.exitCode === null ? "SIGKILL" : null,
      outputTail: "",
      timedOut: scenario.timedOut,
    }),
    check: async () => (scenario.check.status === "failed"
      ? { status: "failed", checkedAt: 2, currentVersion: "unknown", error: "boom" }
      : { checkedAt: 2, ...scenario.check }) as AcpAgentUpdateStatus,
  });
  // Another command's status describes another binary; only this command's
  // offer, or the recorded version, says where the run started.
  const before = (scenario.offerForOtherCommand ? undefined : scenario.offeredFrom) ?? scenario.recordVersion;
  const installerOk = scenario.exitCode === 0 && !scenario.timedOut;
  // Grok's check says it is current, or it now reports a later release.
  const confirmed = scenario.check.status === "up-to-date"
    || (scenario.check.status === "available"
      && before !== undefined
      && releaseRank(scenario.check.currentVersion) > releaseRank(before));
  expect({ scenario, ok: result.ok }).toEqual({ scenario, ok: installerOk && confirmed });
}

describe("runGrokCliUserUpdate outcome oracle", () => {
  // Caught: with no recorded version, a run that left Grok behind still
  // compared `undefined` to the checked version and reported success.
  it("does not report success when the version before the run is unknown and Grok is still behind", () => checkRun({
    exitCode: 0,
    timedOut: false,
    check: { status: "available", currentVersion: "1.0.89", latestVersion: "1.0.97" },
  }));

  it("accepts an alpha-channel version without throwing", () => checkRun({
    recordVersion: "1.0.96",
    offeredFrom: "1.0.96",
    exitCode: 0,
    timedOut: false,
    check: { status: "available", currentVersion: "1.0.97-alpha.2", latestVersion: "1.0.97" },
  }));

  // Caught in CI (seed 737348215): the offer was made against 1.0.96 and the
  // check then reported 1.0.89. The oracle called that an update; it is a
  // different, older Grok answering, and must not read "updated to 1.0.89".
  it("does not call a lower version an update", () => checkRun({
    offeredFrom: "1.0.96",
    offerForOtherCommand: false,
    exitCode: 0,
    timedOut: false,
    check: { status: "available", currentVersion: "1.0.89", latestVersion: "1.0.97" },
  }));

  it("counts a release as newer than its own prerelease", () => checkRun({
    offeredFrom: "1.0.97-alpha.2",
    offerForOtherCommand: false,
    exitCode: 0,
    timedOut: false,
    check: { status: "available", currentVersion: "1.0.97", latestVersion: "1.0.98" },
  }));

  it("succeeds only for a clean exit that Grok's own check confirms", async () => {
    await fc.assert(fc.asyncProperty(runScenario, checkRun), { numRuns: RUNS });
  });
});

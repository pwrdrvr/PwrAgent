import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { defaultFactoryDeliveryLoopConfig } from "@pwragent/shared/factory-delivery-loop";
import { resolveFactoryProjectAutomation, type FactoryProjectWorkflowAssignment } from "@pwragent/shared/factory-workflow";
import { handleFactoryProjectSetup, type FactoryProjectSetupPorts } from "../../factory/factory-agent-tools-service";
import { factoryModelPlan, operatorProjectSetup, type FactorySetupOwnerPorts } from "../../factory/factory-project-setup";
import { DesktopConfigStore } from "../../settings/config-store/desktop-config-store";
import { factoryDecisionBinding } from "../../settings/factory-project-automation";
import { DurableConfigSnapshotStore } from "../../storage/durable-config-snapshot-store";
import type { StateDb } from "../../state/state-db";
import { runOwnedTextCommand } from "../../owned-text-command";

const checks = new Map([
  ["test", ["check.cjs"]], ["lint", ["--check", "count.cjs"]], ["typecheck", ["--check", "check.cjs"]],
  ["lint:boundaries", ["--check", "count.cjs"]], ["build", ["build.cjs"]],
]);

// Vitest deliberately excludes personal package-manager shims. Execute the same
// five fixture scripts directly with the suite's Node and the real process owner.
export async function runJourneyCheck(cwd: string, command: string[], signal?: AbortSignal) {
  const args = checks.get(command[0]!);
  if (!args || command.length !== 1) throw new Error("Unexpected verify command");
  const output = await runOwnedTextCommand({
    jobName: "Factory fixture", launch: { command: process.execPath, args, env: {} },
    cwd, signal, timeout: 10_000, maxBuffer: 64 * 1024,
  });
  return { exitCode: 0, ...output };
}

// No global Git settings, external hosts, operator keys, or provider settings.
// `directory` holds the changed files. "tests" gives a pull request low-risk paths.
export function journeyRepository(root: string, topics: string[], directory = "") {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const key = join(root, "fixture-key");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
  const signers = join(root, "signers");
  writeFileSync(signers, "factory@example.invalid " + readFileSync(key + ".pub", "utf8"));
  const project = join(root, "orchard");
  const remote = join(root, "fixture.git");
  git(root, "init", "--template=", "-b", "main", project);
  git(root, "init", "--template=", "--bare", "-b", "main", remote);
  for (const [name, value] of Object.entries({
    "user.name": "Factory", "user.email": "factory@example.invalid", "user.signingkey": key,
    "gpg.format": "ssh", "gpg.ssh.program": "ssh-keygen", "gpg.ssh.allowedSignersFile": signers, "commit.gpgsign": "true",
    "core.hooksPath": join(root, "empty-hooks"),
  })) git(project, "config", "--local", name, value);
  const commit = (cwd: string, title: string) => {
    git(cwd, "add", ".");
    git(cwd, "commit", "-S", "-m", title);
    return git(cwd, "rev-parse", "HEAD");
  };
  const scripts = Object.fromEntries([...checks].map(([name, args]) => [name, "node " + args.join(" ")]));
  writeFileSync(join(project, "package.json"), JSON.stringify({ private: true, scripts }));
  writeFileSync(join(project, "build.cjs"), "require('./count.cjs')\n");
  writeFileSync(join(project, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nimporters:\n  .: {}\n");
  if (directory) {
    mkdirSync(join(project, directory));
    for (const name of ["check.cjs", "count.cjs"]) {
      writeFileSync(join(project, name), `module.exports = require("./${directory}/${name}")\n`);
    }
  }
  writeFileSync(join(project, directory, "check.cjs"), [
    "const count = require('./count.cjs')",
    "const assert = require('node:assert/strict')",
    "assert.equal(count(0, 3), 0, 'empty stock')",
    "assert.equal(count(4, 3), 2, 'partial box')",
  ].join("\n"));
  const correct = "module.exports = (n, size = 3) => Math.ceil(n / size)\n";
  writeFileSync(join(project, directory, "count.cjs"), "module.exports = (n, size) => Math.ceil(n / size)\n");
  const base = commit(project, "Count boxes");
  git(project, "remote", "add", "origin", remote);
  git(project, "push", "origin", "main");
  git(project, "remote", "set-head", "origin", "main");
  const branches = topics.map((threadId, index) => {
    const worktreePath = join(root, threadId);
    git(project, "worktree", "add", "-b", threadId, worktreePath);
    const save = (code: string, title: string) => {
      writeFileSync(join(worktreePath, directory, "count.cjs"), code);
      return commit(worktreePath, title);
    };
    const check = () => execFileSync(process.execPath, ["check.cjs"], { cwd: worktreePath, stdio: "pipe" });
    // Keep a real change after both seeded defects are repaired. An empty diff
    // would correctly block Verify and could never produce a ready PR.
    // Give each branch its own default-size case. Identical trees, messages
    // and timestamps can otherwise yield the same signed commit on both refs.
    const boxes = index + 1;
    writeFileSync(join(worktreePath, directory, "check.cjs"), `\nassert.equal(count(${3 * boxes}), ${boxes}, 'default size')\n`, { flag: "a" });
    const head = save("module.exports = (n, size = 3) => n === 0 ? 1 : Math.floor(n / size)\n", "Default to three items per box");
    return { threadId, worktreePath, head, save, check, correct };
  });
  return { root, projectKey: "directory:" + project, branches, base, remote, git };
}

export function journeySetup(root: string, projectKey: string, base: string, topics: string[], db: StateDb, toml?: string) {
  const configPath = join(root, "config.toml");
  writeFileSync(configPath, toml ?? [
    "[[factory.projects]]", "project_key = " + JSON.stringify(projectKey), 'autopilot_mode = "semi_auto"',
    "tracked = true", "daily_spend_usd = 10", "standing_merge_authority = false", "",
  ].join("\n"));
  const open = (database: StateDb) => new DesktopConfigStore({
    configPath, storage: new DurableConfigSnapshotStore(database),
  });
  let settings = open(db);
  const state = { complete: true, authorized: true, accountId: "test-account" };
  const refs = topics.map(threadId => buildThreadUrl({ backend: "codex", threadId }));
  // Settings with their own provider account use it. Otherwise the plan binds a fixed one.
  const decision = () => factoryDecisionBinding(false, settings.read("models"), settings.read("apiKeys").keys);
  const owner: FactorySetupOwnerPorts = {
    readRegisteredPolicy: async () => parseFactoryPolicy(undefined, {
      ref: "refs/remotes/origin/main", commitOid: base, found: false,
    }, settings.read("factory").projectPolicies?.[projectKey]),
    environment: async () => ({
      owner: { instanceId: "local", label: "Fixture" },
      ownership: { complete: state.complete, warnings: state.complete ? [] : ["Incomplete peer inventory"] },
      localOnly: false, localThreadRefs: refs, config: settings.read("factory"),
      modelPlan: models => factoryModelPlan(models, [{
        kind: "codex", available: true, account: { accountId: state.accountId, planType: "pro" },
        launchpadOptions: { models: [{ id: "gpt-6.1-terra", reasoningEfforts: ["medium"] }] },
      }], decision() ?? { model: "jev-1.14", accountRevision: "test-account-v1" }),
      decisionRevision: model => {
        const bound = decision();
        return bound?.model === model ? bound?.accountRevision : undefined;
      },
    }),
    saveAssignment: async (key, assignment, expectedFactoryRevision, operatorTracking, decisionRevision) => {
      const result = await settings.write({ factory: { projectWorkflow: { projectKey: key, assignment } } },
        ["factory"], { expectedFactoryRevision, operatorTracking, expectedDecisionRevision: decisionRevision });
      return result.values.factory.workflowLibrary!;
    },
  };
  const library = () => settings.read("factory").workflowLibrary ?? { workflows: [], snippets: [], assignments: {} };
  const agent: FactoryProjectSetupPorts = {
    ...owner, authorizedAgent: async () => state.authorized,
    readLibrary: library, listSkills: async () => [], readLoopConfig: () => undefined,
    enroll: async ({ projectKey: key }) => defaultFactoryDeliveryLoopConfig(key),
    linearDiscovery: () => "missing",
    githubStatus: () => ({ enabled: true, hasGithubOrigin: true, repository: "sample/orchard", ready: true }),
  };
  const read = () => operatorProjectSetup(owner, { projectKey });
  return {
    state, read, library, refs, owner, settings: () => settings, decision,
    dispose: () => settings.dispose(),
    reopen: (database: StateDb) => { settings = open(database); },
    agentRead: () => handleFactoryProjectSetup(agent, {
      operation: "read_factory_project_setup", context: {}, args: { projectKey },
    }),
    assign: (openPrAuthority: "ask" | "auto_ready") => handleFactoryProjectSetup(agent, {
      operation: "configure_factory_project_workflow", context: {},
      args: { projectKey, action: "assign_workflow", workflowId: "pr-late", openPrAuthority },
    }),
    async enable(turnMaxUsd: number, mergeAuthority: "auto_low" | "observe" = "auto_low") {
      const current = await read();
      const assignment: FactoryProjectWorkflowAssignment = {
        ...current.assignment, openPrAuthority: "auto_ready",
        automation: { ...resolveFactoryProjectAutomation(), mode: "live", spendUsd: 10, jevMaxUsd: 0.02, turnMaxUsd,
          repairAuthority: "auto_push", mergeAuthority,
          models: { investigation: "gpt-6.1-terra", review: "gpt-6.1-terra", repair: "gpt-6.1-terra", decision: "jev-1.14" } },
      };
      const request = { projectKey, expectedRevision: current.revision, assignment, tracked: true, reattestCosts: true };
      const preview = await operatorProjectSetup(owner, { ...request, action: "preview" });
      return operatorProjectSetup(owner, { ...request, expectedPlanDigest: preview.plan.digest, action: "save" });
    },
  };
}

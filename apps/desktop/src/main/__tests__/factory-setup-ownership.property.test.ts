import { setupOwner } from "./helpers/factory-setup";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { defaultFactoryDeliveryLoopConfig } from "@pwragent/shared/factory-delivery-loop";
import { handleFactoryProjectSetup, type FactoryProjectSetupPorts } from "../factory/factory-agent-tools-service";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const projectKey = "directory:/fixture";
const context = { caller: { backend: "codex", threadId: "worker" } } as const;
function fixture() {
  const library = { workflows: [], snippets: [], assignments: {} };
  const saveAssignment = vi.fn(async () => library);
  const ports: FactoryProjectSetupPorts = {
    ...setupOwner(),
    readRegisteredPolicy: async () => parseFactoryPolicy(undefined, {
      ref: "refs/remotes/origin/main", commitOid: "a".repeat(40), found: false,
    }),
    readLibrary: () => library, saveAssignment, listSkills: async () => [],
    readLoopConfig: () => undefined, linearDiscovery: () => "missing",
    enroll: async () => defaultFactoryDeliveryLoopConfig(projectKey),
  };
  return { ports, saveAssignment };
}

const read = { operation: "read_factory_project_setup", context, args: { projectKey } } as const;
const write = {
  operation: "configure_factory_project_workflow", context,
  args: { projectKey, action: "assign_workflow", workflowId: "pr-late" },
} as const;

it.each([false, true])("inspects local settings independently of delivery ownership (complete=%s)", async (complete) => {
  const { ports } = fixture();
  const library = { workflows: [], snippets: [], assignments: { [projectKey]: { workflowId: "pr-late" } } };
  const env = await setupOwner(() => library).environment(projectKey);
  const warnings = complete ? [] : ["Factory thread ownership inventory from Harold-MBP-M5-Max / dev is incomplete."];
  const localPolicy = { autopilotMode: "semi_auto" as const, dailySpendUsd: 20 };
  ports.environment = async () => ({
    ...env, ownership: { complete, warnings }, config: { ...env.config, projectPolicies: { [projectKey]: localPolicy } },
  });
  ports.readLibrary = () => library;
  ports.readLoopConfig = () => ({ ...defaultFactoryDeliveryLoopConfig(projectKey), worktreePoolSize: 2 });
  const slots = [{ path: "/fixture/slot", state: "idle" as const, bytes: 123 }];
  ports.inspectWorktreePool = async () => ({ slots });
  const command = vi.fn(async () => { throw new Error("Unexpected delivery command"); });
  ports.worktreePool = command;
  ports.adoptCurrentThread = command;
  expect(await handleFactoryProjectSetup(ports, read)).toMatchObject({
    ok: true, data: {
      projectKey, status: complete ? "complete" : "partial", tracked: true, ownership: { complete, warnings },
      setupRoute: { canConfigure: complete }, policy: { status: "missing" }, projectSkills: [],
      localPolicy, assignment: { workflowId: "pr-late" }, workflow: { workflowId: "pr-late" },
      deliveryLoop: { worktreePoolSize: 2, worktreePool: { slots } },
    },
  });
  if (!complete) {
    for (const args of [
      { projectKey, action: "adopt_current_thread" as const, issueKeys: ["AST-25"] },
      { projectKey, action: "purge_worktree_pool" as const },
    ]) {
      expect(await handleFactoryProjectSetup(ports, { ...write, args })).toMatchObject({
        ok: false, error: { code: "policy_blocked" },
      });
    }
  }
  expect(command).not.toHaveBeenCalled();
});

it.each([[], [0], [undefined], [0, undefined, 123]].map((measurements) => ({ measurements })))(
  "retains the slot inventory when pool measurements are incomplete ($measurements)", async ({ measurements }) => {
    const { ports } = fixture();
    const slots = measurements.map((bytes, index) => ({ path: `/fixture/${index}`, state: "idle" as const, bytes }));
    ports.inspectWorktreePool = async () => ({ slots });
    const partial = slots.some((slot) => slot.bytes === undefined);
    expect(await handleFactoryProjectSetup(ports, read)).toMatchObject({
      ok: true, data: {
        status: partial ? "partial" : "complete", ownership: { complete: true },
        deliveryLoop: {
          worktreePool: { slots },
          ...(partial ? { worktreePoolWarning: expect.stringMatching(/unavailable/i) } : {}),
        },
      },
    });
  },
);

it("reports unavailable pool measurements separately from verified ownership", async () => {
  const { ports } = fixture();
  ports.inspectWorktreePool = async () => { throw new Error("Unavailable"); };
  expect(await handleFactoryProjectSetup(ports, read)).toMatchObject({
    ok: true, data: {
      status: "partial", ownership: { complete: true }, policy: { status: "missing" },
      deliveryLoop: { worktreePoolWarning: expect.stringMatching(/unavailable/i) },
    },
  });
});

it("a thread without verified ownership cannot write an assignment", async () => {
  const { ports, saveAssignment } = fixture();
  ports.environment = async () => ({ ...await setupOwner().environment(projectKey), ownership: { complete: false, warnings: ["No peer response"] } });
  expect(await handleFactoryProjectSetup(ports, write)).toMatchObject({ ok: false });
  expect(saveAssignment).not.toHaveBeenCalled();
});

it("full access alone exposes the operator route without assignment authority", async () => {
  const { ports, saveAssignment } = fixture();
  ports.authorizedAgent = async () => false;
  expect(await handleFactoryProjectSetup(ports, read)).toMatchObject({
    ok: true, data: { setupRoute: { canConfigure: false, guidance: expect.stringMatching(/Factory.*Agent/) } },
  });
  expect(await handleFactoryProjectSetup(ports, write)).toMatchObject({ ok: false, error: { code: "policy_blocked" } });
  expect(saveAssignment).not.toHaveBeenCalled();
});

it("interleaving inspection and assignment never substitutes a good observation for a failing one", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.boolean(), async (scheduler, complete, authorized) => {
    const { ports, saveAssignment } = fixture();
    const registered = ports.readRegisteredPolicy;
    const observed = setupOwner();
    const run = (op: typeof read | typeof write, available: boolean) => handleFactoryProjectSetup({
      ...ports,
      readRegisteredPolicy: (key) => scheduler.schedule(registered(key), "policy"),
      environment: (key) => scheduler.schedule(observed.environment(key).then((env) => ({
        ...env, ownership: { complete: available, warnings: available ? [] : ["peer offline"] },
      })), "peer"),
      listSkills: () => scheduler.schedule(Promise.resolve([]), "skills"),
      authorizedAgent: () => scheduler.schedule(Promise.resolve(authorized), "actor"),
      saveAssignment: () => scheduler.schedule(saveAssignment(), "write"),
    }, op);
    let done = false;
    const tasks = Promise.all([run(read, !complete), run(write, complete)]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const [view, saved] = await tasks;
    expect(view).toMatchObject({ ok: true, data: { ownership: { complete: !complete } } });
    expect(saved.ok).toBe(complete && authorized);
    expect(saveAssignment).toHaveBeenCalledTimes(complete && authorized ? 1 : 0);
  }), { numRuns: dstRunCount(10) });
});

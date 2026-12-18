import { setupOwner } from "./helpers/factory-setup";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { defaultFactoryDeliveryLoopConfig } from "@pwragent/shared/factory-delivery-loop";
import { handleFactoryProjectSetup, type FactoryProjectSetupPorts } from "../factory/factory-agent-tools-service";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const projectKey = "directory:/fixture";
const context = { caller: { backend: "codex", threadId: "worker" } } as const;
function fixture(message: string) {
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
    worktreePool: async () => { throw new Error(message); },
  };
  return { ports, saveAssignment };
}

const read = { operation: "read_factory_project_setup", context, args: { projectKey } } as const;
const write = {
  operation: "configure_factory_project_workflow", context,
  args: { projectKey, action: "assign_workflow", workflowId: "pr-late" },
} as const;

it.each(["Missing peer reply", "Factory thread ownership inventory from dev is incomplete.", "Oversized peer reply"])(
  "keeps local setup readable when pool inspection fails with %s", async (message) => {
    const { ports } = fixture(message);
    expect(await handleFactoryProjectSetup(ports, read)).toMatchObject({
      ok: true, data: { projectKey, ownership: { complete: false }, policy: { status: "missing" }, projectSkills: [] },
    });
  },
);

it("a thread without verified ownership cannot write an assignment", async () => {
  const { ports, saveAssignment } = fixture("No peer response");
  ports.environment = async () => ({ ...await setupOwner().environment(projectKey), ownership: { complete: false, warnings: ["No peer response"] } });
  expect(await handleFactoryProjectSetup(ports, write)).toMatchObject({ ok: false });
  expect(saveAssignment).not.toHaveBeenCalled();
});

it("full access alone exposes the operator route without assignment authority", async () => {
  const { ports, saveAssignment } = fixture("offline");
  ports.authorizedAgent = async () => false;
  expect(await handleFactoryProjectSetup(ports, read)).toMatchObject({
    ok: true, data: { setupRoute: { canConfigure: false, guidance: expect.stringMatching(/Factory.*Agent/) } },
  });
  expect(await handleFactoryProjectSetup(ports, write)).toMatchObject({ ok: false, error: { code: "policy_blocked" } });
  expect(saveAssignment).not.toHaveBeenCalled();
});

it("interleaving inspection and assignment never substitutes a good observation for a failing one", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.boolean(), async (scheduler, complete, authorized) => {
    const { ports, saveAssignment } = fixture("partial");
    delete ports.worktreePool;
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

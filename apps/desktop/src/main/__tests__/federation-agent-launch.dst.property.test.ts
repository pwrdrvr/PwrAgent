import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { MaterializeDirectoryLaunchpadOptions, MaterializeDirectoryLaunchpadRequest } from "@pwragent/shared/contracts/agent";
import fc from "fast-check";
import path from "node:path";
import { expect, it } from "vitest";
import { createFederationAgentToolsHandler } from "../federation/federation-agent-tools-service";
import { launchOperation, type PhoneStart } from "../federation/connect-start-admission";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

function placement(peerCount: number, step: (label: string) => Promise<void> = async () => {}) {
  const work = { peers: 0, projects: 0, configs: 0, uploads: 0, launches: 0 };
  const state = { fullAccess: true, active: true, title: "Parent", actor: "first" };
  const admissions: { allowed: boolean; request: MaterializeDirectoryLaunchpadRequest }[] = [];
  const peers = Array.from({ length: peerCount }, (_, index) => ({
    get id() {
      work.peers++;
      return index === peerCount - 1 ? "pwr_owner" : "pwr_" + index;
    },
    status: "connected", label: "Owner", capabilities: ["thread_navigation"],
  }));
  const directory = { key: "dir:/repo", kind: "directory", label: "Repo", path: "/repo", threadKeys: [], needsAttentionCount: 0 };
  const runtime = {
    health: async () => {
      await step("health");
      return { instanceId: "pwr_viewer", peers };
    },
    requireThreadFileRoute: () => {},
    remoteNavigationQueryPage: async () => {
      work.projects++;
      await step("projects");
      return { protocol: 2, complete: true, directories: [directory] };
    },
    remoteNavigationLaunchpadConfig: async () => {
      work.configs++;
      await step("config");
      return { protocol: 2, directoryKey: directory.key, defaults: {
        backend: "codex", executionMode: "full-access", workMode: "worktree",
      } };
    },
    remoteBackend: () => ({
      materializeDirectoryLaunchpad: async (request: MaterializeDirectoryLaunchpadRequest, options?: MaterializeDirectoryLaunchpadOptions) => {
        await step("upload");
        await options?.beforeDispatch?.();
        work.launches++;
        admissions.push({ allowed: state.active && state.fullAccess, request });
        await step("receipt");
        return { backend: "codex", threadId: "child-" + request.operationId, executionMode: "full-access", workMode: "worktree" };
      },
    }),
    mountCreatedThreadOnTurnViewers: async () => [],
  };
  const handler = createFederationAgentToolsHandler({
    runtime: () => runtime as never,
    resolveMessageOrigin: ({ backend, threadId }) => ({
      kind: "agent", sourceThread: { backend, threadId, title: state.title },
      causalMessagingSource: { ownerId: "profile", requestId: state.actor },
    }),
    resolveCallerExecutionMode: async () => {
      await step("access");
      return state.fullAccess ? "full-access" : "default";
    },
    placementDenial: async () => {
      await step("placement");
      return state.active ? null : "Turn ended";
    },
    prepareRemoteAgentFiles: async () => {
      work.uploads++;
      await step("files");
      return [];
    },
  });
  const launch = (callId = "call", input = "go", instanceId = "pwr_owner") => handler({
    context: { backend: "codex", threadId: "parent", turnId: "turn", callId },
    operation: "create_instance_thread",
    args: { instanceId, projectKey: directory.key, input,
      attachments: [{ sourcePath: path.resolve("example.txt") }] },
  });
  return { state, work, admissions, launch, handler };
}

it("shares a pending launch only within the same phone grant", async () => {
  const model = placement(1);
  const context = { backend: "codex" as const, threadId: "phone", turnId: "turn", callId: "id" };
  const destination = "pwr_owner";
  const checked: string[] = [];
  const start = (token: string) => {
    const phoneStart: PhoneStart = {
      ref: { operation: launchOperation(context)!, gateway: "gateway", device: "phone", source: "viewer", destination, token },
      mode: "default",
      check: () => { checked.push(token); },
      admit: async () => {},
    };
    return model.handler({ operation: "create_instance_thread", context,
      args: { instanceId: destination, projectKey: "dir:/repo", executionMode: "default" },
    }, { phoneStart });
  };
  const [first, overlapping] = await Promise.all([start("first"), start("second")]);
  expect(first.ok).toBe(true);
  expect(overlapping.ok).toBe(false);
  expect(checked).not.toContain("second");
});

it("allows a renamed caller to recover a lost reply but still binds the causal actor", async () => {
  let lost = true;
  const model = placement(1, async label => {
    if (label === "receipt" && lost) {
      lost = false;
      throw Object.assign(new Error("Lost reply"), { uncertain: true });
    }
  });
  expect(await model.launch()).toMatchObject({ error: { code: "outcome_unknown" } });
  model.state.title = "Generated title";
  expect(await model.launch()).toMatchObject({ ok: true });
  expect(model.admissions[1].request.operationId).toBe(model.admissions[0].request.operationId);
  model.state.actor = "second";
  expect(await model.launch()).toMatchObject({ error: { code: "invalid_arguments" } });
});

it.each(["fullAccess", "active"] as const)("rechecks %s after file staging and upload", async field => {
  for (const boundary of ["files", "upload"]) {
    let revoke = true;
    const model = placement(1, async label => {
      if (revoke && label === boundary) model.state[field] = false;
    });
    expect(await model.launch()).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(model.admissions).toHaveLength(0);
    revoke = false;
    model.state[field] = true;
    expect(await model.launch("call", "corrected")).toMatchObject({ ok: true });
  }
});

it("binds one operation to one prompt and owner across concurrent and later deliveries", async () => {
  const model = placement(16);
  const conflict = { ok: false, error: { code: "invalid_arguments" } };
  const [first, retry, changed, moved] = await Promise.all([
    model.launch(), model.launch(), model.launch("call", "different"), model.launch("call", "go", "pwr_1"),
  ]);
  expect(first.ok).toBe(true);
  expect(retry).toEqual(first);
  expect(changed).toMatchObject(conflict);
  expect(moved).toMatchObject(conflict);
  expect(await model.launch("call", "different")).toMatchObject(conflict);
  expect(await model.launch("call", "go", "pwr_1")).toMatchObject(conflict);
  expect(model.work).toMatchObject({ projects: 1, uploads: 1, launches: 1 });
  expect(await model.launch()).toEqual(first);
  expect((await model.launch("other")).ok).toBe(true);
  const ids = model.admissions.map(row => row.request.operationId);
  expect(ids[0]).toBe(ids[1]);
  expect(ids[0]).not.toBe(ids[2]);
  expect(model.work).toMatchObject({ projects: 3, configs: 3, uploads: 3, launches: 3 });
  expect(model.work.peers).toBeLessThanOrEqual(3 * (16 + 2));
});

it("rechecks access and retains call identity after 512 intervening launches", async () => {
  let lost = true;
  const model = placement(1, async label => {
    if (label === "receipt" && lost) {
      lost = false;
      throw Object.assign(new Error("Lost reply"), { uncertain: true });
    }
  });
  expect(await model.launch()).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
  for (let i = 0; i < 512; i++) expect((await model.launch("other-" + i)).ok).toBe(true);
  expect(await model.launch("call", "different")).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
  model.state.active = false;
  expect(await model.launch()).toMatchObject({ ok: false, error: { code: "forbidden" } });
  model.state.active = true;
  expect(await model.launch()).toMatchObject({ ok: true });
  const original = model.admissions[0].request.operationId;
  expect(original).toBeTruthy();
  expect(model.admissions.at(-1)?.request.operationId).toBe(original);
});

it("reports an owner scope denial as forbidden regardless of the refusal text", async () => {
  const model = placement(1, async label => {
    if (label === "receipt") throw Object.assign(new Error("Owner refused"), { code: E.ERR_SCOPE_DENIED });
  });
  expect(await model.launch()).toMatchObject({ ok: false, error: { code: "forbidden" } });
});

it("admits at most one authorized launch per burst under reordered placement, file and access checks", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 8 }), fc.integer({ min: 0, max: 9 }),
    async (scheduler, copies, revokeAfter) => {
      const step = (label: string) => scheduler.schedule(Promise.resolve(), label);
      const model = placement(4, step);
      const revoke = async () => {
        for (let i = 0; i < revokeAfter; i++) await step("advance");
        model.state.fullAccess = false;
      };
      let done = false;
      const pending = Promise.all([revoke(), ...Array.from({ length: copies }, () => model.launch())])
        .finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done);
      const [, ...results] = await pending;
      expect(model.work.projects).toBe(1);
      expect(model.work.uploads).toBeLessThanOrEqual(1);
      expect(model.admissions.length).toBeLessThanOrEqual(1);
      expect(model.admissions.every(row => row.allowed)).toBe(true);
      for (const result of results) expect(result.ok).toBe(model.admissions.length === 1);
    }), { numRuns: dstRunCount(24) });
});

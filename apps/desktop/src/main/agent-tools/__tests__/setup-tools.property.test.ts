import { expect, it, vi } from "vitest";
import type { FactorySetupPlan, SetupDiscovery, SetupProposal, SetupProposalRequester } from "@pwragent/shared/setup-proposal";
import { setupTools, type SetupProposalBridge } from "../pwragent-setup-tools";

const caller = { backend: "codex", threadId: "origin", turnId: "turn" } as const;
const context = { ...caller, transport: "mcp", callId: "call" } as const;
const projectKey = "directory:/repo";
const proposalId = "659f31a8-3971-4ce7-9b3f-bfdb11a6ab4a";
const linked = (path: string) => ({ id: path, label: path, path, kind: "worktree" as const, worktreePath: path + "-work" });

const emptyPlan: FactorySetupPlan = {
  projectKey, instanceId: "fixture", revision: "1", head: "abc", changes: [], requiredGrants: [], prerequisites: [],
};
const proposal = (plan: FactorySetupPlan, status: SetupProposal["status"] = "pending"): SetupProposal => ({
  id: proposalId, version: 1, origin: { backend: "codex", threadId: "origin" }, agent: null, plan, status,
  createdAt: 0, expiresAt: 1, approvedGrants: [],
});

function fixture(paths: string[]) {
  const requester = {
    discover: vi.fn<SetupProposalRequester["discover"]>(async () => ({ agent: null, plan: emptyPlan })),
    request: vi.fn<SetupProposalRequester["request"]>(async () => proposal(emptyPlan)),
    status: vi.fn<SetupProposalRequester["status"]>(async () => proposal(emptyPlan)),
  };
  const bridge: SetupProposalBridge = { requester, readThread: () => ({ linkedDirectories: paths.map(linked) }) };
  const tools = setupTools(bridge);
  return { requester, tools };
}

it("forwards only the operation's own inputs, with no operator, role or caller overrides", async () => {
  const { tools, requester } = fixture(["/repo"]);
  expect(setupTools()).toEqual([]);
  expect(tools.map(tool => tool.name)).toEqual(["setup_discover", "setup_request", "setup_status"]);
  for (const tool of tools) {
    const status = tool.name === "setup_status";
    const input = status ? { proposalId } : { projectKey };
    expect(tool.scriptAvailable).toBe(false);
    expect(Object.keys(tool.inputSchema.properties as object)).toEqual(status ? ["proposalId", "version"] : ["projectKey", "preferences"]);
    expect(tool.inputSchema.additionalProperties).toBe(false);
    for (const key of [
      "caller", "origin", "threadId", "turnId", "backend", "instanceId", "role", "agent", "executionMode",
      "grants", "approvedGrants", "action", "approve", "version", "plan", "__proto__",
      "spending", "dailyUsd", "decisionMaxUsd", "approvedSpending", "decisionCalls", status ? "projectKey" : "proposalId",
    ]) {
      expect(await tool.dispatch({ ...input, [key]: "forged" }, context), key).toMatchObject({ ok: false });
    }
    for (const value of ["", " ", null, 1, false, {}, [], "x", " " + projectKey, proposalId + " "]) {
      expect(await tool.dispatch({ [status ? "proposalId" : "projectKey"]: value }, context)).toMatchObject({ ok: false });
    }
    if (tool.name !== "setup_discover") expect(await tool.dispatch({}, context)).toMatchObject({ ok: false });
    expect(await tool.dispatch(input, { ...context, source: "script" })).toMatchObject({ ok: false });
    expect(await tool.dispatch(input, { ...context, turnId: undefined })).toMatchObject({ ok: false });
  }
  for (const method of Object.values(requester)) expect(method).not.toHaveBeenCalled();
});

it("uses only unique linked checkout identities and exact selections at dispatch", async () => {
  const limit = "/" + "a".repeat(501);
  for (const [paths, selection, expected] of [
    [[], undefined, undefined],
    [["/trailing-space "], undefined, undefined],
    [["/repo"], undefined, projectKey],
    [["/repo", "/repo"], undefined, projectKey],
    [["/repo", "/other"], undefined, undefined],
    [["/other", "/repo"], projectKey, projectKey],
    [["/repo"], projectKey + "-work", undefined],
    [["/repo"], "directory:/repo/../repo", undefined],
    [[limit], "directory:" + limit, "directory:" + limit],
    [[limit + "b"], "directory:" + limit + "b", undefined],
  ] as const) {
    const { tools, requester } = fixture([...paths]);
    const [discover, request] = tools;
    const args = selection ? { projectKey: selection } : {};
    expect((await discover.dispatch(args, context)).ok).toBe(Boolean(expected));
    expect((await request.dispatch(args, context)).ok).toBe(Boolean(selection && expected));
    expect(requester.discover.mock.calls).toEqual(expected ? [[caller, expected]] : []);
    expect(requester.request.mock.calls).toEqual(selection && expected ? [[caller, expected]] : []);
  }
});

it("never uses a late discovery to authorize a request after a relink", async () => {
  const paths = ["/repo"];
  const { tools: [discover, request], requester } = fixture(paths);
  const delayed = Promise.withResolvers<SetupDiscovery>();
  requester.discover.mockReturnValueOnce(delayed.promise);
  const pending = discover.dispatch({}, context);
  paths[0] = "/replacement";
  const replacement = "directory:/replacement";
  await discover.dispatch({}, { ...context, turnId: "later" });
  delayed.resolve({ agent: null, plan: emptyPlan });
  expect(await pending).toMatchObject({ ok: true, data: { plan: { projectKey } } });
  expect(requester.discover.mock.calls).toEqual([[caller, projectKey], [{ ...caller, turnId: "later" }, replacement]]);
  expect(await request.dispatch({ projectKey }, context)).toMatchObject({ ok: false });
  expect(requester.request).not.toHaveBeenCalled();
});

it.each([8, 16, 32])("selects among %d links with one thread read and one owner request", async count => {
  let visits = 0;
  const linkedDirectories = Array.from({ length: count }, (_, i) => ({
    ...linked("/" + i),
    get path() { ++visits; return "/" + i; },
  }));
  const readThread = vi.fn(() => ({ linkedDirectories }));
  const request = vi.fn(async () => proposal(emptyPlan));
  const [, submit] = setupTools({ requester: { discover: vi.fn(), request, status: vi.fn() }, readThread });
  const key = "directory:/" + (count - 1);
  await submit.dispatch({ projectKey: key }, context);
  expect(request).toHaveBeenCalledExactlyOnceWith(caller, key);
  expect(readThread).toHaveBeenCalledOnce();
  expect(visits).toBeLessThanOrEqual(count);
});

it("previews what can be approved, what is missing and where, without implying merge authority", async () => {
  const { tools: [discover, , status], requester } = fixture(["/repo"]);
  const plan: FactorySetupPlan = {
    ...emptyPlan, repositoryKey: "github.com/org/repo", instanceLabel: "Workstation",
    info: [{ setting: "Models and accounts", value: "Review: coder" }],
    requiredGrants: ["pr_late", "semi_auto"],
    changes: [
      { grant: "pr_late", setting: "workflowId", before: "pr-early", after: "pr-late" },
      { grant: "semi_auto", setting: "autopilotMode", before: null, after: "semi_auto" },
    ],
    prerequisites: [{ grant: "semi_auto", reason: "Authorize a daily budget.", kind: "authority", remedy: "project_setup" }],
  };
  requester.discover.mockResolvedValue({ agent: null, plan });
  expect(await discover.dispatch({}, context)).toMatchObject({ ok: true, data: { plan, preview: {
    project: { projectKey, repository: "github.com/org/repo", machine: "Workstation" }, modelPlan: "Review: coder",
    nextStep: "request", canApprove: [{ grant: "pr_late" }], separateChoices: [],
    missing: [{ grant: "semi_auto", kind: "authority", resolveIn: "Models and costs, from the Setup Proposal card" }],
  } } });

  const blocked = { ...plan, requiredGrants: ["semi_auto" as const], changes: plan.changes.slice(1) };
  requester.status.mockResolvedValueOnce(proposal(blocked, "blocked"));
  expect(await status.dispatch({ proposalId }, context)).toMatchObject({ data: { preview: {
    nextStep: "resolve_blockers", canApprove: [], missing: [{ grant: "semi_auto" }],
  } } });

  const offered = { ...emptyPlan, optIns: [{ grant: "auto_merge_low" as const, setting: "mergeAuthority", before: "observe", after: "auto_low" }] };
  requester.status.mockResolvedValueOnce(proposal(offered));
  expect(await status.dispatch({ proposalId }, context)).toMatchObject({ data: { preview: {
    canApprove: [], separateChoices: [{ grant: "auto_merge_low" }],
  } } });

  // A saved limit can be changed later, but it isn't something left to request.
  for (const [before, nextStep] of [[0, "request"], [5, "none"]] as const) {
    requester.discover.mockResolvedValueOnce({ agent: null, plan: {
      ...emptyPlan, optIns: [{ grant: "daily_spend", setting: "dailySpendUsd", before, after: 5 }],
    } });
    expect(await discover.dispatch({}, context)).toMatchObject({ data: { preview: { nextStep } } });
  }

  // A thread asks only when the operator could approve the result.
  for (const [state, nextStep] of [
    ["archived", "request"], ["missing", "request"], ["changed", "request"],
    ["unavailable", "refresh"], ["other_owner", "none"], ["uncertain", "none"],
  ] as const) {
    const worker = { state, message: "Worker is " + state + "." };
    requester.discover.mockResolvedValueOnce({ agent: null, plan, worker });
    const found = await discover.dispatch({}, context);
    expect(found).toMatchObject({ ok: true, data: { plan, worker, preview: { nextStep } } });
    expect(found).toHaveProperty("data.preview.nextStepDetail", expect.stringContaining(worker.message));
  }

  // Only the owner's readback counts as verified, never the values that were proposed.
  requester.status.mockResolvedValueOnce({ ...proposal(plan, "partial"), approvedGrants: ["pr_late"], readbackAt: 5, outcome: {
    status: "partial", readback: [{ setting: "autopilotMode", value: null }],
    remaining: [{ grant: "semi_auto", reason: "Authorize a daily budget.", kind: "authority", remedy: "project_setup" }],
  } });
  const settled = await status.dispatch({ proposalId }, context);
  expect(settled).toMatchObject({ data: { preview: {
    nextStep: "resolve_blockers", approved: ["pr_late"],
    verified: { status: "partial", at: 5, settings: [{ setting: "autopilotMode", value: null }] },
    remaining: [{ grant: "semi_auto", kind: "authority" }],
  } } });
  expect(settled).not.toHaveProperty("data.preview.canApprove");
});

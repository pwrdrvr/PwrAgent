import { expect, it, vi } from "vitest";
import type { SetupDiscovery, SetupProposalRequester } from "@pwragent/shared/setup-proposal";
import { setupTools, type SetupProposalBridge } from "../pwragent-setup-tools";

const caller = { backend: "codex", threadId: "origin", turnId: "turn" } as const;
const context = { ...caller, transport: "mcp", callId: "call" } as const;
const projectKey = "directory:/repo";
const proposalId = "659f31a8-3971-4ce7-9b3f-bfdb11a6ab4a";
const linked = (path: string) => ({ id: path, label: path, path, kind: "worktree" as const, worktreePath: path + "-work" });

function fixture(paths: string[]) {
  const requester = {
    discover: vi.fn<SetupProposalRequester["discover"]>(),
    request: vi.fn<SetupProposalRequester["request"]>(),
    status: vi.fn<SetupProposalRequester["status"]>(),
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
    expect(Object.keys(tool.inputSchema.properties as object)).toEqual(status ? ["proposalId", "version"] : Object.keys(input));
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
  delayed.resolve({
    agent: null, plan: { projectKey, instanceId: "fixture", revision: "1", head: "abc", changes: [], requiredGrants: [], prerequisites: [] },
  });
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
  const request = vi.fn();
  const [, submit] = setupTools({ requester: { discover: vi.fn(), request, status: vi.fn() }, readThread });
  const key = "directory:/" + (count - 1);
  await submit.dispatch({ projectKey: key }, context);
  expect(request).toHaveBeenCalledExactlyOnceWith(caller, key);
  expect(readThread).toHaveBeenCalledOnce();
  expect(visits).toBeLessThanOrEqual(count);
});

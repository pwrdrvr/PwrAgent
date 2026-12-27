import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { SetupDiscovery, SetupProposal, SetupProposalRequester } from "@pwragent/shared/setup-proposal";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { expect, it, vi } from "vitest";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { createOverlayStoreMock, MockBackendClient, nonRepositoryCwd, pwragentDynamicTools } from "./helpers/backend-registry-fixture";

const names = ["setup_discover", "setup_request", "setup_status"];
const projectKey = "directory:" + canonicalizeNavigationPath(nonRepositoryCwd);
const proposalId = "659f31a8-3971-4ce7-9b3f-bfdb11a6ab4a";

it("offers setup in a fresh ordinary thread with no Agent and reserves decisions for the operator", async () => {
  const codexClient = new MockBackendClient({ threads: [] });
  const registry = createDesktopBackendRegistry({
    codexClient, overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
  });
  const client = new Client({ name: "setup-fixture", version: "1" });
  const discovery: SetupDiscovery = {
    agent: null,
    plan: {
      projectKey, instanceId: "fixture", revision: "1", head: "abc",
      changes: [], requiredGrants: ["observe_merge"], prerequisites: [],
    },
  };
  const pending: SetupProposal = {
    ...discovery, id: proposalId, version: 1, status: "pending", origin: { backend: "codex", threadId: "thread-1" },
    approvedGrants: [], createdAt: 1, expiresAt: 100,
  };
  const requester = {
    discover: vi.fn(async () => discovery),
    request: vi.fn(async () => pending),
    status: vi.fn(async () => pending),
  } satisfies SetupProposalRequester;
  try {
    registry.setSetupProposals(requester);
    const backend = "codex";
    const { threadId } = await registry.startThread({ backend, cwd: nonRepositoryCwd });
    const identity = { backend, threadId } as const;
    expect(await registry.getThreadAgentMetadata(identity)).toBeUndefined();
    const installed = pwragentDynamicTools(codexClient.lastStartThreadParams?.dynamicTools);
    expect(installed.map(tool => tool.name).filter(name => name.startsWith("setup_"))).toEqual(names);
    const { turnId } = await registry.startTurn({
      ...identity, input: [{ type: "text", text: "Configure PwrAgnt on this machine once." }],
    });
    const caller = { ...identity, turnId };
    expect(codexClient.lastStartTurnParams?.additionalContext?.pwragent_capabilities).toMatchObject({
      kind: "application", value: expect.stringContaining("setup_discover"),
    });
    await registry.publishLocalEvent({
      backend, notification: { method: "turn/started", params: { threadId, turnId, turn: { id: turnId } } },
    });
    const registration = await registry["agentToolMcpServer"]!.registerClient(identity);
    expect(await registration.readCapabilityOrientation?.()).toContain("setup_discover");
    await client.connect(new StreamableHTTPClientTransport(new URL(registration.server.url), {
      requestInit: { headers: Object.fromEntries(registration.server.headers.map(({ name, value }) => [name, value])) },
    }));
    const listed = (await client.listTools()).tools.filter(tool => tool.name.startsWith("setup_"));
    expect(listed.map(tool => tool.name)).toEqual(names);
    expect(listed.map(tool => tool.annotations?.readOnlyHint)).toEqual([true, false, true]);
    const { contents } = await client.readResource({ uri: "skill://setup/SKILL.md" });
    for (const phrase of [...names, "no Agent", "Only the operator"]) {
      expect(contents[0]).toMatchObject({ text: expect.stringContaining(phrase) });
    }
    const call = (name: string, args = {}) => client.callTool({ name, arguments: args, _meta: { threadId } });
    expect((await call("setup_discover")).structuredContent).toEqual({ ...discovery, preview: expect.any(Object) });
    expect((await call("setup_request", { projectKey })).structuredContent).toEqual({ ...pending, preview: expect.any(Object) });
    expect((await call("setup_status", { proposalId })).structuredContent).toEqual({ ...pending, preview: expect.any(Object) });
    for (const [name, args] of [
      ["setup_discover", { backend: "claude" }],
      ["setup_request", { projectKey, grants: ["semi_auto"] }],
      ["setup_request", { projectKey: "directory:/elsewhere" }],
      ["setup_status", { proposalId, threadId: "other" }],
      ["setup_approve", { proposalId }],

    ] as const) {
      expect((await call(name, args)).isError, name).toBe(true);
    }
    expect(await call("agent_memory", { action: "list" })).toMatchObject({
      isError: true, structuredContent: { code: "forbidden", message: expect.stringContaining("designated Agent") },
    });
    expect(requester.discover.mock.calls).toEqual([[caller, projectKey]]);
    expect(requester.request.mock.calls).toEqual([[caller, projectKey]]);
    expect(requester.status.mock.calls).toEqual([[caller, proposalId]]);
    expect(await registry.getThreadAgentMetadata(identity)).toBeUndefined();

    let sequence = 0;
    const dynamic = (tool: string, args: Record<string, string>, id = String(++sequence)) => codexClient.emitRequest({
      method: "item/tool/call",
      params: { threadId, turnId, callId: id, requestId: id, namespace: "pwragent", tool, arguments: args },
    });
    for (const query of ["Configure PwrAgnt on this machine once.", "Configure PwrAgent for me"]) {
      const result = await dynamic("tool_search", { query });
      expect(result).toMatchObject({ success: true, contentItems: [{ text: expect.stringContaining("setup_discover") }] });
    }
    expect(await dynamic("setup_discover", {})).toMatchObject({ success: true });
    expect(requester.discover.mock.calls).toEqual([[caller, projectKey], [caller, projectKey]]);
    expect(await dynamic("setup_request", { projectKey, action: "approve" })).toMatchObject({ success: false });

    registry.setSetupProposals(null);
    expect((await client.listTools()).tools.some(tool => tool.name.startsWith("setup_"))).toBe(false);
    expect((await call("setup_request", { projectKey })).isError).toBe(true);
    expect(requester.request).toHaveBeenCalledOnce();
  } finally {
    await client.close();
    await registry.close();
  }
});

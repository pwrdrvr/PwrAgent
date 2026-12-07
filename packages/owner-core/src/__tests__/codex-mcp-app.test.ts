import { expect, it, vi } from "vitest";
import type { ThreadItem, McpServerStatus } from "@pwrdrvr/codex-app-server-protocol/v2";
import { callMcpAppTool, readMcpAppDocument, readMcpAppRegistration } from "../codex-app-server/mcp-app";
import { mcpAppNetworkPolicy } from "@pwragent/shared/codex-mcp-app";

const item = {
  id: "plot", type: "mcpToolCall", server: "codex_apps", environmentId: null, tool: "plot",
  status: "completed", arguments: {}, appContext: { connectorId: "charts", linkId: "account", appName: null, actionName: null, resourceUri: null },
  error: null, result: { content: [], structuredContent: null, _meta: null }, mcpAppUi: null,
  mcpAppResourceUri: "ui://charts/plot", pluginId: null, readOnlyHint: null, durationMs: null,
} satisfies Extract<ThreadItem, { type: "mcpToolCall" }>;
const registration: McpServerStatus = {
  name: item.server, environmentId: null, runtimeStatus: "connected", authStatus: "oAuth", pluginId: null,
  httpOrigin: null, serverInfo: null, serverCapabilities: null, toolListMeta: null, toolsError: null, resources: [], resourceTemplates: [],
  tools: { plot: { name: "plot", inputSchema: {} } },
};
const call = { backend: "codex", threadId: "thread", turnId: "turn", itemId: item.id, tool: "refresh", arguments: {} } as const;

it.each([
  ["moved", [{ ...registration, environmentId: "other" }]],
  ["ambiguous", [registration, { ...registration, environmentId: "other" }]],
  ["signed out", [{ ...registration, authStatus: "notLoggedIn" }]],
  ["disabled", [{ ...registration, runtimeStatus: "disabled" }]],
])("refuses a %s registration before opening the app", async (_, data) => {
  await expect(readMcpAppRegistration(async () => ({ data }), "thread", item)).rejects.toThrow("unavailable");
});

it.each([[null, "new"], ["old", null], ["old", "new"]])(
  "rejects a change in plugin ownership from %s to %s", async (original, replacement) => {
    await expect(readMcpAppRegistration(async () => ({ data: [{ ...registration, pluginId: replacement }] }),
      "thread", { ...item, pluginId: original })).rejects.toThrow("unavailable");
  },
);

it("requests only the captured connector on every hosted inventory page", async () => {
  const rpc = vi.fn().mockResolvedValueOnce({ data: [], nextCursor: "next" })
    .mockResolvedValueOnce({ data: [registration], nextCursor: null });
  await expect(readMcpAppRegistration(rpc, "thread", item)).resolves.toEqual(registration);
  expect(rpc.mock.calls.map(([, params]) => params.connectorId)).toEqual(["charts", "charts"]);
});

it("stops discovery as soon as two registrations match the invocation", async () => {
  const rpc = vi.fn().mockResolvedValueOnce({ data: [registration], nextCursor: "second" })
    .mockResolvedValueOnce({ data: [registration], nextCursor: "unrelated" })
    .mockResolvedValue({ data: [], nextCursor: null });
  await expect(readMcpAppRegistration(rpc, call.threadId, item)).rejects.toThrow("unavailable");
  expect(rpc).toHaveBeenCalledTimes(2);
});

it("binds hosted resource reads to the originating call and rejects missing grants", async () => {
  const uri = item.mcpAppResourceUri;
  const content = { uri, text: "<p>Chart</p>", mimeType: "text/html;profile=mcp-app" };
  const rpc = vi.fn().mockResolvedValueOnce({ contents: [content], originCallId: item.id })
    .mockResolvedValueOnce({ contents: [content], originCallId: null })
    .mockResolvedValueOnce({ contents: [{ ...content, _meta: { ui: { permissions: { camera: {} } } } }], originCallId: item.id });
  await expect(readMcpAppDocument(rpc, call, item, uri, registration)).resolves.toMatchObject({ html: content.text });
  expect(rpc).toHaveBeenCalledWith("mcpServer/resource/read", { threadId: "thread", server: item.server, environmentId: null, uri, originCallId: item.id });
  await expect(readMcpAppDocument(rpc, call, item, uri, registration)).rejects.toThrow("verify the app account");
  await expect(readMcpAppDocument(rpc, call, item, uri, registration)).rejects.toThrow("device permissions");
});

it("calls only app-visible tools belonging to the same hosted connector and account", async () => {
  let originCallId: string | null = null;
  const rpc = vi.fn(async (method: string, _params: object) => method === "mcpServer/resource/read"
    ? { originCallId, contents: [{ uri: item.mcpAppResourceUri, mimeType: "text/html;profile=mcp-app", text: "Chart" }] }
    : { content: [] });
  originCallId = item.id;
  const app = await readMcpAppDocument(rpc, call, item, item.mcpAppResourceUri, registration);
  expect(app.result).toEqual({ content: [] });
  originCallId = null;
  const meta = { connector_id: "charts", link_id: "account", ui: { visibility: ["app"] } };
  const invoke = (metadata: typeof meta) => callMcpAppTool(rpc, { ...call, binding: app.binding }, item, {
    ...registration, tools: { refresh: { name: "refresh", inputSchema: {}, _meta: metadata } },
  });
  await expect(callMcpAppTool(rpc, { ...call, binding: app.binding }, { ...item, environmentId: "moved" }, registration))
    .rejects.toThrow("app changed");
  await expect(callMcpAppTool(rpc, { ...call, binding: app.binding }, { ...item, pluginId: "new" }, { ...registration, pluginId: "new" }))
    .rejects.toThrow("app changed");
  await expect(invoke({ ...meta, connector_id: "other" })).rejects.toThrow("different app");
  await expect(invoke({ ...meta, link_id: "other" })).rejects.toThrow("account grant");
  await expect(invoke({ ...meta, ui: { visibility: ["model"] } })).rejects.toThrow("unavailable to the app");
  await expect(invoke(meta)).rejects.toThrow("verify the app account");
  expect(rpc.mock.calls.some(([method]) => method === "mcpServer/tool/call")).toBe(false);
  originCallId = item.id;
  await expect(invoke(meta)).resolves.toEqual({ content: [] });
  expect(rpc).toHaveBeenLastCalledWith("mcpServer/tool/call", { threadId: call.threadId, server: item.server,
    environmentId: null, tool: "refresh", arguments: {}, _meta: { connector_id: "charts", link_id: "account" } });
});

it("limits network grants to exact secure origins", () => {
  expect(mcpAppNetworkPolicy({ resourceDomains: ["https://CDN.example.com/"], connectDomains: ["wss://api.example.com"] }))
    .toEqual({ resourceDomains: ["https://cdn.example.com"], connectDomains: ["wss://api.example.com"] });
  for (const domain of ["*", "https://*.example.com", "http://cdn.example.com", "https://127.0.0.1", "https://foo.localhost."]) {
    expect(() => mcpAppNetworkPolicy({ resourceDomains: [domain] })).toThrow();
  }
});

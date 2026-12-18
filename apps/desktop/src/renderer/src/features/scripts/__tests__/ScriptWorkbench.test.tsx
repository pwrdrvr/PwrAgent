import { afterEach, expect, it, vi } from "vitest";
import type { ScriptSummary, ScriptWorkbenchRequest, ScriptWorkbenchResponse } from "@pwragent/shared/script-workbench";
import type { DesktopApi } from "../../../lib/desktop-api";
import { cleanup, fireEvent, render, screen, waitFor, within } from "../../../test/phase-probes";
import ScriptWorkbench from "../ScriptWorkbench";

afterEach(cleanup);
const actor = { backend: "codex", threadId: "owner" } as const;
const item: ScriptSummary = {
  name: "Echo", slug: "echo", version: 2, revision: "a".repeat(64), scope: "agent", sourceHash: "b".repeat(64),
  description: "Echo a value", inputSchema: {}, capabilities: { tools: ["get_forge_status"] }, timeoutMs: 3000,
};
const pin = { actor, scriptId: item.slug, digest: item.revision, scope: item.scope, version: item.version, sourceHash: item.sourceHash };
const source = "export default function(ctx) { return ctx.input }";
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const tab = (name: string) => fireEvent.click(screen.getByRole("tab", { name }));
const enter = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });

function mount(options: { stale?: boolean; denied?: boolean; quarantine?: boolean; historical?: boolean } = {}) {
  const close = vi.fn();
  const api = vi.fn(async (r: ScriptWorkbenchRequest): Promise<ScriptWorkbenchResponse> => {
    switch (r.op) {
      case "list": return { op: "list", items: [item] };
      case "get": return options.denied ? { op: "error", code: "denied", message: "Owner denied" }
        : { op: "get", item, source, head: options.historical ? 3 : 2, quarantined: !!options.quarantine };
      case "sdk": return { op: "sdk", access: { mode: "default", tools: ["get_forge_status"], operations: ["script_get", "script_run", "script_upsert"],
        canShare: true, connectors: [{ name: "Calendar", connectionId: "cal" }] }, definitions: "type Tool = string" };
      case "connector": return { op: "connector", grants: [{
        connectionId: r.connectionId, toolName: "events", schemaRevision: "script-v1:" + "f".repeat(64),
      }] };
      case "publish": return options.stale ? { op: "error", code: "stale", message: "Another publication" } : { op: "publish", item };
      case "test":
      case "run": return { op: r.op, record: {
        status: r.op === "test" ? "failed" : "succeeded", slug: item.slug, runId: "run", version: item.version,
        toolCallCount: 0, decisionCallCount: 0, agentPromptCount: 0, durationMs: 2, logs: [],
      } };
      case "services": return { op: "services", result: r.request.op === "rotate"
        ? { op: "rotate", token: "show-only-once", api: endpoint }
        : r.request.op === "inspect" ? { op: "inspect", object: { ...object, state: { n: 42 } } }
        : { op: "list", apis: [endpoint], objects: [object] } };
      default: throw Error("Unexpected request");
    }
  });
  const object = { key: "sample", version: 1, bytes: 8, updatedAt: 1 };
  const endpoint = { id: "sample", action: "echo", createdAt: 1, url: "http://localhost", revision: item.revision, enabled: true };
  render(<ScriptWorkbench desktopApi={{} as DesktopApi} api={api} pin={pin} close={close} />);
  return { close, api };
}

it("carries all pin fields and never loads a source after an owner refusal", async () => {
  const { api } = mount({ denied: true });
  await screen.findByText("Owner denied");
  expect(api.mock.calls.filter(([r]) => r.op === "get")).toEqual([[{
    actor, op: "get", target: { slug: "echo", revision: item.revision, scope: item.scope, version: 2, sourceHash: item.sourceHash },
  }]]);
  expect(screen.queryByDisplayValue(source)).toBeNull();
});

it("protects a stale draft and refuses an unchecked overwrite even after fixture failure", async () => {
  const { api, close } = mount({ stale: true });
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  enter("JavaScript source", "edited");
  tab("Test");
  enter("Input JSON", "[]");
  fireEvent.click(button("Test fixture"));
  expect(screen.getByRole("alert").textContent).toContain("JSON object");
  enter("Input JSON", '{"n":1}');
  fireEvent.click(button("Test fixture"));
  await screen.findByText("Fixture failed");
  fireEvent.click(button("Review publish"));
  expect(screen.getByText(/Last fixture/).textContent).toContain("failed");
  fireEvent.click(button("Publish"));
  await screen.findByText("Another publication");
  expect(api).toHaveBeenCalledWith(expect.objectContaining({ op: "publish", expectedVersion: 2, draft: expect.objectContaining({ source: "edited" }) }));
  expect(button("Review publish").hasAttribute("disabled")).toBe(true);
  tab("Source");
  expect(screen.getByDisplayValue("edited")).toBeTruthy();
  fireEvent.click(button("Back to workflow"));
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(button("Keep editing"));
  expect(screen.getByDisplayValue("edited")).toBeTruthy();
});

it("reviews live effects before one explicit run and keeps the historical target", async () => {
  const { api } = mount({ historical: true });
  const sourceTab = await screen.findByRole("tab", { name: "Source" });
  fireEvent.keyDown(sourceTab, { key: "ArrowRight" });
  expect(document.activeElement?.textContent).toBe("Permissions");
  tab("Test");
  fireEvent.click(button("Review live run"));
  const sheet = within(screen.getByRole("dialog", { name: "Run echo" }));
  expect(sheet.getByText("get_forge_status")).toBeTruthy();
  expect(api.mock.calls.some(([r]) => r.op === "run")).toBe(false);
  fireEvent.click(sheet.getByRole("button", { name: "Run" }));
  await screen.findByText("Live run succeeded");
  expect(api.mock.calls.filter(([r]) => r.op === "run")).toEqual([[{
    actor, op: "run", input: {}, target: { slug: "echo", version: 2, revision: item.revision, sourceHash: item.sourceHash, scope: "agent" },
  }]]);
});

it("blocks live runs of quarantined revisions while keeping fixture tests available", async () => {
  mount({ quarantine: true });
  await screen.findByText(/Quarantined/);
  tab("Test");
  expect(button("Review live run").hasAttribute("disabled")).toBe(true);
  expect(button("Test fixture").hasAttribute("disabled")).toBe(false);
});

it("filters without catalog fanout and clears drafts only after confirmation", async () => {
  const { api, close } = mount();
  await screen.findByDisplayValue(source);
  enter("Find scripts on this page", "absent");
  expect(screen.queryByRole("button", { name: /Echo ·/ })).toBeNull();
  expect(api.mock.calls.filter(([r]) => r.op === "list")).toHaveLength(1);
  fireEvent.click(button("New script"));
  enter("Slug", "mine");
  fireEvent.click(button("Back to workflow"));
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(button("Discard and close"));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
});

it("inspects the exact object without offering destruction to an Agent lacking script_delete", async () => {
  const { api } = mount();
  await screen.findByDisplayValue(source);
  tab("Services");
  fireEvent.click(await screen.findByRole("button", { name: "Inspect" }));
  await screen.findByText(/"n": 42/);
  expect(api).toHaveBeenCalledWith({ actor, op: "services", request: {
    op: "inspect", key: "sample", slug: item.slug, scope: item.scope, revision: item.revision,
  } });
  expect(button("Destroy object").hasAttribute("disabled")).toBe(true);
});

it("reveals the rotated bearer only until the operator leaves Services", async () => {
  const { api } = mount();
  await screen.findByDisplayValue(source);
  tab("Services");
  fireEvent.click(await screen.findByRole("button", { name: "Rotate token" }));
  fireEvent.click(button("Confirm rotate"));
  await screen.findByText("show-only-once");
  await waitFor(() => expect(button("Edit").hasAttribute("disabled")).toBe(false));
  tab("Source");
  tab("Services");
  await screen.findByRole("button", { name: "Rotate token" });
  expect(screen.queryByText("show-only-once")).toBeNull();
  expect(api.mock.calls.filter(([r]) => r.op === "services" && r.request.op === "rotate")).toHaveLength(1);
});

it("discovers only the selected connector and stages both grants and the exact schema in the draft", async () => {
  const { api } = mount();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  tab("Permissions");
  expect(api.mock.calls.some(([r]) => r.op === "connector")).toBe(false);
  fireEvent.click(button("Find tools on Calendar"));
  fireEvent.click(await screen.findByRole("button", { name: "Stage grant" }));
  const c = JSON.parse((screen.getByLabelText("Capabilities JSON") as HTMLTextAreaElement).value);
  expect(c).toEqual({
    tools: ["get_forge_status", "call_mcp_tool", "mcp__cal__events"],
    connectorGrants: [{ connectionId: "cal", toolName: "events", schemaRevision: "script-v1:" + "f".repeat(64) }],
  });
  expect(api.mock.calls.some(([r]) => r.op === "publish")).toBe(false);
});

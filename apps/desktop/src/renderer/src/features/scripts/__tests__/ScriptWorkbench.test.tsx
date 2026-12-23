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
const newer: ScriptSummary = { ...item, version: 3, revision: "c".repeat(64) };
// The owner list that the desktop loads. Its rows are projected again on every render.
const inventory = {
  getNavigationQueryPage: async () => ({
    protocol: 2, queryKey: "agents", generation: "1", ownerEpoch: "1", countsRevision: "1",
    counts: { total: 1, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" }, rangeStart: 0, complete: true,
    entries: [{ orderKey: "0", placement: { kind: "root" }, row: {
      id: actor.threadId, source: actor.backend, title: "Helper", titleSource: "explicit", ref: actor, rowRevision: "1",
      agent: { name: "Helper", instructionLineCount: 0, instructionsTooLong: false, updatedAt: 1 }, linkedDirectories: [],
      inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "ready",
    } }],
  }),
  releaseNavigationQuery: async () => undefined,
} as unknown as DesktopApi;
const pin = { actor, scriptId: item.slug, digest: item.revision, scope: item.scope, version: item.version, sourceHash: item.sourceHash };
const source = "export default function(ctx) { return ctx.input }";
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const tab = (name: string) => fireEvent.click(screen.getByRole("tab", { name }));
const enter = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });

// The list, source and access reads land independently, and the SDK read starts
// only after access. The source alone does not mean the workbench is ready.
const opened = () => waitFor(() => {
  screen.getByDisplayValue(source);
  screen.getByText("1 shown · Page 1");
  screen.getByText("Base declarations");
});
// For views that hide the editor, where the SDK read has nothing to show.
const readsSettled = (api: ReturnType<typeof mount>["api"], sdkReads: number) => waitFor(() => {
  expect(api.mock.calls.filter(([r]) => r.op === "sdk")).toHaveLength(sdkReads);
  expect(api.mock.settledResults.every(result => result.type === "fulfilled")).toBe(true);
});

function mount(options: {
  stale?: boolean; denied?: boolean; quarantine?: boolean; historical?: boolean;
  noSdk?: boolean; digestOnly?: boolean; revoke?: string; connector?: boolean;
  inventory?: boolean; listFails?: "unavailable" | "denied"; retired?: boolean;
} = {}) {
  const close = vi.fn();
  const operations = ["script_get", "script_list", "script_run", "script_runs", "script_test", "script_upsert", "script_restore", "script_history"];
  if (!options.noSdk) operations.push("script_sdk");
  let revoked = false;
  let head = options.historical ? 3 : 2;
  let rotated = false;
  const selected = options.connector ? { ...item, capabilities: { tools: ["call_mcp_tool"], connectorGrants: [
    { connectionId: "cal", toolName: "events", schemaRevision: "script-v1:" + "f".repeat(64) },
  ] } } : item;
  const api = vi.fn(async (r: ScriptWorkbenchRequest): Promise<ScriptWorkbenchResponse> => {
    if (options.revoke === r.op) {
      revoked = true;
      return { op: "error", code: "denied", message: "Read denied" };
    }
    switch (r.op) {
      case "access": return { op: "access", access: { mode: "default", canShare: true, operations } };
      case "history": return { op: "history", items: [{ ...item, active: false }] };
      case "list": return { op: "list", items: [item] };
      case "runs": return { op: "runs", items: [{
        status: "succeeded", ...item, runId: "recorded", durationMs: 8, logs: [],
        toolCallCount: 1, decisionCallCount: 0, agentPromptCount: 0,
        steps: [{ kind: "agentTask", outcome: "failed", replayed: true, labelDigest: "d".repeat(64) }],
      }] };
      case "get": return options.denied || revoked ? { op: "error", code: "denied", message: "Owner denied" }
        : r.target.version === undefined && !r.target.revision && head === 0 ? { op: "error", code: "unavailable", message: "No current version" }
        : { op: "get", item: (r.target.version ?? head) === newer.version && !options.historical ? newer : selected, source, head,
          quarantined: !!options.quarantine };
      case "sdk": return options.noSdk ? { op: "error", code: "denied", message: "No SDK" } : { op: "sdk", access: { mode: "default", tools: ["get_forge_status"], operations,
        canShare: true, connectors: [{ name: "Calendar", connectionId: "cal" }] }, definitions: "type Tool = string" };
      case "connector": return { op: "connector", grants: [{
        connectionId: r.connectionId, toolName: "events", schemaRevision: "script-v1:" + "f".repeat(64),
      }] };
      case "publish":
        if (!options.stale) return { op: "publish", item };
        head = options.retired ? 0 : newer.version;
        return { op: "error", code: "stale", message: "Another publication" };
      case "test":
      case "run": return { op: r.op, record: {
        status: r.op === "test" ? "failed" : "succeeded", slug: item.slug, runId: "run", version: item.version,
        toolCallCount: 0, decisionCallCount: 0, agentPromptCount: 0, durationMs: 2, logs: [],
      } };
      case "services":
        if (r.request.op === "list" && rotated && options.listFails) return { op: "error", code: options.listFails, message: "List failed" };
        rotated ||= r.request.op === "rotate";
        return { op: "services", workspace: "workspaceA", result: r.request.op === "rotate"
        ? { op: "rotate", token: "show-only-once", api: endpoint }
        : r.request.op === "inspect" ? { op: "inspect", object: { ...object, state: { n: 42 } } }
        : { op: "list", apis: [endpoint], objects: [object] } };
      default: throw Error("Unexpected request");
    }
  });
  const object = { key: "sample", version: 1, bytes: 8, updatedAt: 1 };
  const endpoint = { id: "sample", action: "echo", createdAt: 1, url: "http://localhost", revision: item.revision, enabled: true };
  render(<ScriptWorkbench desktopApi={options.inventory ? inventory : {} as DesktopApi} api={api} pin={options.digestOnly ? { ...pin, version: undefined } : pin} close={close} />);
  return { close, api, retire: () => { head = 0; } };
}

it("shows a caught and replayed step in the successful parent receipt", async () => {
  mount();
  await opened();
  tab("Runs");
  const steps = await screen.findByRole("group", { name: "Script steps" });
  fireEvent.click(within(steps).getByText(/agentTask · Failed · Replayed/));
  expect(within(steps).getByText("d".repeat(64))).toBeTruthy();
  expect(screen.getByText(/succeeded · 8 ms/)).toBeTruthy();
});

it("carries all pin fields and never loads a source after an owner refusal", async () => {
  const { api } = mount({ denied: true });
  await screen.findByText("Owner denied");
  await readsSettled(api, 1);
  expect(api.mock.calls.filter(([r]) => r.op === "get")).toEqual([[{
    actor, op: "get", target: { slug: "echo", revision: item.revision, scope: item.scope, version: 2, sourceHash: item.sourceHash },
  }]]);
  expect(screen.queryByDisplayValue(source)).toBeNull();
});

it("protects a stale draft and refuses an unchecked overwrite even after fixture failure", async () => {
  const { api, close } = mount({ stale: true });
  await opened();
  fireEvent.click(button("Edit"));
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
  // The refusal starts a read of the current version to compare with the draft.
  await screen.findByText("Compare current v3 with this draft");
  expect(screen.getByText("Another publication")).toBeTruthy();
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
  await opened();
  fireEvent.keyDown(screen.getByRole("tab", { name: "Source" }), { key: "ArrowRight" });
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
  await opened();
  expect(screen.getByText(/Quarantined/)).toBeTruthy();
  tab("Test");
  expect(button("Review live run").hasAttribute("disabled")).toBe(true);
  expect(button("Test fixture").hasAttribute("disabled")).toBe(false);
});

it("filters without catalog fanout and clears drafts only after confirmation", async () => {
  const { api, close } = mount();
  await opened();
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
  await opened();
  tab("Services");
  fireEvent.click(await screen.findByRole("button", { name: "Inspect" }));
  await screen.findByText(/"n": 42/);
  expect(api).toHaveBeenCalledWith({ actor, op: "services", workspace: "workspaceA", request: {
    op: "inspect", key: "sample", slug: item.slug, scope: item.scope, revision: item.revision,
  } });
  expect(button("Destroy object").hasAttribute("disabled")).toBe(true);
});

it("reveals the rotated bearer only until the operator leaves Services", async () => {
  const { api } = mount();
  await opened();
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
  await opened();
  fireEvent.click(button("Edit"));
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

it("sends an exact revision without inventing a workflow version", async () => {
  const { api } = mount({ digestOnly: true });
  await opened();
  expect(api.mock.calls.find(([r]) => r.op === "get")?.[0]).toEqual({
    op: "get", actor, target: { slug: "echo", scope: "agent", revision: item.revision, sourceHash: item.sourceHash },
  });
  expect(screen.queryByText(/vundefined/)).toBeNull();
});

it.each(["Runs", "Services", "Versions"])("clears source when %s discovers a revoked owner", async name => {
  const { api } = mount({ revoke: name === "Runs" ? "runs" : name === "Versions" ? "history" : "services" });
  await opened();
  tab(name);
  await screen.findByText(/Source hidden/);
  await readsSettled(api, 2);
  expect(screen.queryByRole("tab", { name: "Source" })).toBeNull();
  expect(screen.queryByDisplayValue(source)).toBeNull();
});

it("uses operation grants for runs and deletion when SDK discovery is denied", async () => {
  mount({ noSdk: true });
  await waitFor(() => {
    screen.getByDisplayValue(source);
    screen.getByText("1 shown · Page 1");
    expect(button("New script").hasAttribute("disabled")).toBe(false);
  });
  tab("Permissions");
  // Unknown access is not an empty selection.
  expect(screen.queryByText("No selected connectors available.")).toBeNull();
  screen.getByText("Connectors appear once script SDK access is confirmed.");
  tab("Test");
  expect(button("Review live run").hasAttribute("disabled")).toBe(false);
  tab("Services");
  expect((await screen.findByRole("button", { name: "Destroy object" })).hasAttribute("disabled")).toBe(true);
});

it("allows a new destination after a slug collision without discarding source", async () => {
  const { api } = mount({ stale: true });
  await opened();
  fireEvent.click(button("New script"));
  enter("Slug", "echo");
  enter("JavaScript source", "unpublished source");
  fireEvent.click(button("Review publish"));
  fireEvent.click(button("Publish"));
  await screen.findByText("Another publication");
  expect(button("Review publish").hasAttribute("disabled")).toBe(true);
  enter("Slug", "fresh");
  expect(button("Review publish").hasAttribute("disabled")).toBe(false);
  fireEvent.click(button("Review publish"));
  fireEvent.click(button("Publish"));
  await waitFor(() => expect(api).toHaveBeenCalledWith(expect.objectContaining({
    op: "publish", expectedVersion: 0, draft: expect.objectContaining({ slug: "fresh", source: "unpublished source" }),
  })));
});

it("discloses runtime inference and unavailable connectors before a live run", async () => {
  mount({ connector: true });
  await opened();
  tab("Test");
  fireEvent.click(button("Review live run"));
  const sheet = within(screen.getByRole("dialog", { name: "Run echo" }));
  expect(sheet.getByText(/inference adapter.*runtime/i)).toBeTruthy();
  expect(sheet.getByText(/connector calls are unavailable/i)).toBeTruthy();
});

it("warns about token revocation even when restoring an older script without services", async () => {
  mount({ historical: true });
  await opened();
  tab("Versions");
  await screen.findByRole("button", { name: "Open v2" });
  fireEvent.click(button("Restore v2"));
  const sheet = within(screen.getByRole("dialog", { name: "Restore echo" }));
  expect(sheet.getByText(/revokes.*endpoint tokens/i)).toBeTruthy();
});

it("can retry the same connector and refresh the tool schema", async () => {
  const { api } = mount();
  await opened();
  tab("Permissions");
  fireEvent.click(button("Find tools on Calendar"));
  await screen.findByText("events");
  fireEvent.click(button("Find tools on Calendar"));
  await waitFor(() => expect(api.mock.calls.filter(([r]) => r.op === "connector")).toHaveLength(2));
});

it("opens retired metadata before selecting a readable revision", async () => {
  const { api } = mount();
  await opened();
  fireEvent.click(button("Agent"));
  enter("Retired script slug", "echo");
  fireEvent.click(button("Open history"));
  fireEvent.click(await screen.findByRole("button", { name: "Open v2" }));
  await screen.findByDisplayValue(source);
  expect(api.mock.calls.some(([r]) => r.op === "get" && r.target.version === 1)).toBe(false);
});

it("never repeats a read when the dialog renders again", async () => {
  const { api } = mount({ inventory: true });
  await opened();
  await screen.findByText("Helper · codex · owner");
  fireEvent.click(button("Edit"));
  enter("JavaScript source", "edited");
  tab("Permissions");
  fireEvent.click(button("Find tools on Calendar"));
  await screen.findByText("events");
  fireEvent.click(button("get_forge_status"));
  await readsSettled(api, 2);
  const reads = api.mock.calls.length;
  for (let round = 0; round < 3; round++) {
    fireEvent.click(button("Back to workflow"));
    fireEvent.click(button("Keep editing"));
  }
  // The catalog read contacts the external MCP server.
  expect(api.mock.calls.slice(reads).map(([r]) => r.op)).toEqual([]);
});

it("inspects an object without listing the services again", async () => {
  const { api } = mount({ inventory: true });
  await opened();
  await screen.findByText("Helper · codex · owner");
  tab("Services");
  fireEvent.click(await screen.findByRole("button", { name: "Inspect" }));
  await screen.findByText(/"n": 42/);
  await waitFor(() => expect(button("Inspect").hasAttribute("disabled")).toBe(false));
  expect(api.mock.calls.filter(([r]) => r.op === "services" && r.request.op === "list")).toHaveLength(1);
});

it.each([
  ["the version that won", false, false, /· v3 ·(?!.*Retired)/],
  ["its own version when the script was retired", true, false, /· v2 ·.*Retired/],
  ["the compared version when the script is retired later", false, true, /· v3 ·.*Retired/],
])("discards a stale draft and opens %s", async (_name, retired, retiredLater, heading) => {
  const { retire } = mount({ stale: true, retired });
  await opened();
  fireEvent.click(button("Edit"));
  enter("JavaScript source", "edited");
  fireEvent.click(button("Review publish"));
  fireEvent.click(button("Publish"));
  await screen.findByText(retired ? /Could not read a current version/ : "Compare current v3 with this draft");
  if (retiredLater) retire();
  fireEvent.click(button("Discard"));
  fireEvent.click(within(screen.getByRole("dialog", { name: "Discard echo" })).getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(document.querySelector(".sw-heading")?.textContent).toMatch(heading));
  await opened();
  expect(screen.queryByText("Unpublished draft")).toBeNull();
});

it.each([["unavailable", true], ["denied", false]] as const)(
  "after a rotation, a services list that is %s keeps the only copy of the token: %s", async (listFails, kept) => {
    const { api } = mount({ listFails });
    await opened();
    tab("Services");
    fireEvent.click(await screen.findByRole("button", { name: "Rotate token" }));
    fireEvent.click(button("Confirm rotate"));
    await screen.findByText("List failed");
    await waitFor(() => expect(api.mock.settledResults.every(result => result.type === "fulfilled")).toBe(true));
    expect(!!screen.queryByText("show-only-once")).toBe(kept);
  });

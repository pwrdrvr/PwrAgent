import fc from "fast-check";
import { expect, it } from "vitest";
import { defineScript } from "@pwragent/owner-core/script-registry";
import { pinnedConnectors } from "../scripts/script-connectors";
import { scriptRequestAllowed } from "../scripts/script-access";
import { McpGatewayToolService } from "../mcp-connections/mcp-gateway-tool-service";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const schemaRevision = "script-v1:" + "a".repeat(64);
const pin = { connectionId: "c", toolName: "read", schemaRevision };
const tools = ["call_mcp_tool", "mcp__c__read"];

it("requires a single matching tuple, both declarations, current selection and role", () => {
  const other = { ...pin, schemaRevision: "script-v1:" + "b".repeat(64) };
  const split = [{ ...pin, connectionId: "d" }, { ...pin, toolName: "edit" }, other];
  const lists = [[], tools.slice(0, 1), tools.slice(1), tools];
  for (const declared of lists) for (const role of lists) for (const selected of [true, false]) {
    for (const grants of [undefined, [], split, [pin]]) {
      const capabilities = { tools: declared, connectorGrants: grants };
      const ok = scriptRequestAllowed("auto", "call_mcp_tool", pin, undefined,
        selected ? [{ connectionId: "c", name: "c" }] : [], capabilities, role);
      expect(ok).toBe(selected && role === tools && declared === tools && grants?.[0] === pin);
    }
  }
});

it("rejects ambiguous, malformed or undeclared grants and includes the pin in the manifest", () => {
  const publish = (connectorGrants: unknown) => defineScript({
    slug: "read", capabilities: { tools, connectorGrants },
  }, "export default function() {}").manifest;
  for (const invalid of [null, {}, [pin, pin], [{ ...pin, url: "unused" }], [{ ...pin, toolName: "*" }],
    [{ ...pin, connectionId: "other" }], [{ ...pin, schemaRevision: "session" }], Array(65).fill(pin)]) {
    expect(() => publish(invalid)).toThrow();
  }
  expect(() => defineScript({ slug: "read", capabilities: {
    tools: [...tools, "mcp__c__missing"], connectorGrants: [pin],
  } }, "export default function() {}")).toThrow();
  expect(publish([pin]).capabilities).toEqual({ tools, connectorGrants: [pin] });
});

it("rechecks authority after the last selection await and dispatches only the live session revision", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (scheduler, change) => {
    const step = (label: string) => scheduler.schedule(Promise.resolve(), label);
    let revoked = false;
    const sent: boolean[] = [];
    let lists = 0;
    const service = new McpGatewayToolService({
      selectedConnections: async () => { await step("selection"); return ["c"]; },
      approve: async () => { await step("approval"); return true; },
      connections: { requestGatewayToolOperation: async request => {
        if (request.operation === "gateway/tools/list") {
          lists++;
          await step("list");
          return [{ ...pin, serverName: "probe", scriptSchemaRevision: schemaRevision, schemaRevision: "live",
            definition: { name: "read", inputSchema: { type: "object" as const } } }];
        }
        expect(request.invocation?.schemaRevision).toBe("live");
        sent.push(revoked);
        return { content: [] };
      } },
    });
    let done = false;
    const result = service.call({ ...pin, arguments: {} }, {
      backend: "codex", threadId: "owner", turnId: "turn", transport: "mcp",
      recheckScriptAccess: async () => {
        if (revoked) throw new Error("denied");
      },
    }).then(() => true, () => false).finally(() => { done = true; });
    const revoke = step("role changed").then(() => { revoked = change; });
    await drainSchedulerUntil(scheduler, () => done && (!change || revoked));
    await scheduler.waitAll();
    await revoke;
    if (!change) expect(await result).toBe(true);
    expect(sent).toEqual(await result ? [false] : []);
    expect(lists).toBe(1);
  }), { numRuns: dstRunCount(20) });
});

it("reads each distinct script once and the selection once across repeated script and foreach nodes", async () => {
  const manifest = defineScript({ slug: "read", capabilities: { tools, connectorGrants: [pin] } }, "export default function() {}").manifest;
  for (const size of [32, 64, 128]) {
    const nodes = Array.from({ length: size }, (_, i) => {
      const step = { id: "step" + i, timeoutMs: 1000 };
      const action = { type: "script" as const, slug: "read", pin: { revision: String(i % 4).repeat(64) } };
      return i % 3 ? { ...step, ...action } : { ...step, type: "foreach" as const,
        items: "input.items", concurrency: 1, failure: "fail" as const, action };
    });
    let reads = 0;
    let selections = 0;
    const rows = await pinnedConnectors(nodes, () => { reads++; return manifest; },
      async () => { selections++; return ["c"]; }, () => undefined);
    expect(rows.flatMap(row => row.nodeIds)).toHaveLength(size);
    expect({ reads, selections }).toEqual({ reads: 4, selections: 1 });
  }
});

it("does not disclose a pin if the assigned role loses script_get during selection readback", async () => {
  const manifest = defineScript({ slug: "read", capabilities: { tools, connectorGrants: [pin] } }, "export default function() {}").manifest;
  const role = new Set([...tools, "script_get", "script_run"]);
  const rows = await pinnedConnectors([{
    id: "load", type: "script", slug: "read", timeoutMs: 1000, pin: { revision: "a".repeat(64) },
  }], () => manifest, async () => {
    role.delete("script_get");
    return ["c"];
  }, () => [...role]);
  expect(rows).toMatchObject([{ unavailable: true, grants: [] }]);
});

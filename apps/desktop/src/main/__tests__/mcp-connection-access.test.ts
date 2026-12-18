import fc from "fast-check";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import {
  findMcpAccessReportTool,
  mayReadMcpAccessUnasked,
  parseMcpAccessReport,
} from "../mcp-connections/mcp-connection-access";

const report: Tool = {
  name: "list_workspaces",
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object", properties: {} },
};

// A server may leave an optional field out or send it as null.
const optional = <T>(value: fc.Arbitrary<T>) =>
  fc.option(fc.option(value, { nil: null }), { nil: undefined });

const entryArb = fc.record({
  workspace: fc.string({ minLength: 1, maxLength: 8 }).filter((value) => value.trim().length > 0),
  name: optional(fc.string({ maxLength: 8 })),
  role: optional(fc.string({ maxLength: 8 })),
  platform: optional(fc.boolean()),
  production: optional(fc.boolean()),
  permissions: fc.array(fc.string({ minLength: 1, maxLength: 8 }).filter((value) => value.trim().length > 0), { maxLength: 6 }),
}, { requiredKeys: ["workspace", "permissions"] });

const junkArb = fc.oneof(
  fc.constant(null),
  fc.integer(),
  fc.string(),
  fc.record({ name: fc.string(), permissions: fc.constant([]) }),
  fc.record({ workspace: fc.constant("x"), permissions: fc.constant("read") }),
  fc.record({ workspace: fc.constant("x"), permissions: fc.constant([""]) }),
  fc.record({ workspace: fc.constant("x"), permissions: fc.constant([]), platform: fc.constant("yes") }),
);

describe("parseMcpAccessReport", () => {
  it("reports exactly the server's workspaces and permissions, or fails as a whole", () => {
    fc.assert(fc.property(
      fc.array(entryArb, { maxLength: 6 }),
      fc.option(fc.tuple(junkArb, fc.nat()), { nil: undefined }),
      (entries, junk) => {
        const workspaces: unknown[] = [...entries];
        if (junk) workspaces.splice(junk[1] % (workspaces.length + 1), 0, junk[0]);
        const access = parseMcpAccessReport("list_workspaces", { structuredContent: { workspaces } });
        const ids = entries.map((entry) => entry.workspace.trim());
        if (junk || new Set(ids).size !== ids.length) {
          // A partial list would understate access as surely as an old
          // one would overstate it.
          expect(access.state).toBe("failed");
          return;
        }
        expect(access.state).toBe("reported");
        if (access.state !== "reported") return;
        expect(access.workspaces.map((workspace) => workspace.id)).toEqual(ids);
        access.workspaces.forEach((workspace, index) => {
          const entry = entries[index]!;
          expect(workspace.permissions).toEqual([...new Set(entry.permissions.map((value) => value.trim()))]);
          // Only an explicit `true` marks platform or production access.
          expect(workspace.platform === true).toBe(entry.platform === true);
          expect(workspace.production === true).toBe(entry.production === true);
          expect(workspace.name).toBe(entry.name?.trim() || ids[index]);
        });
      },
    ));
  });

  it("keeps first-seen permission order without rescanning every earlier grant", () => {
    const distinct = Array.from({ length: 64 }, (_, index) => `grant-${index}`);
    const permissions = [...distinct, " grant-1 ", "grant-0"];
    const workspaces = [{ workspace: "a", permissions }];
    // Each new name misses, so includes visits the entire prefix on a miss.
    let scanned = 0;
    const includes = Array.prototype.includes;
    const spy = vi.spyOn(Array.prototype, "includes").mockImplementation(function (this: unknown[], value, fromIndex) {
      const found = includes.call(this, value, fromIndex);
      if (!found && typeof value === "string" && value.startsWith("grant-")) scanned += this.length;
      return found;
    });
    let access;
    try {
      access = parseMcpAccessReport(report.name, { structuredContent: { workspaces } });
    } finally {
      spy.mockRestore();
    }
    expect(access).toMatchObject({ state: "reported", workspaces: [{ permissions: distinct }] });
    expect(scanned).toBeLessThanOrEqual(permissions.length);
  });

  it("reads a null optional field as absent", () => {
    expect(parseMcpAccessReport("list_workspaces", {
      structuredContent: {
        workspaces: [{ workspace: "w1", name: null, role: null, platform: null, production: null, permissions: ["read"] }],
      },
    })).toEqual({
      state: "reported",
      source: "list_workspaces",
      workspaces: [{ id: "w1", name: "w1", permissions: ["read"] }],
    });
  });

  it("fails on an error result or a result of another shape", () => {
    for (const result of [
      undefined,
      "text",
      { isError: true, structuredContent: { workspaces: [] } },
      { content: [{ type: "text", text: "{\"workspaces\":[]}" }] },
      { structuredContent: [] },
      { structuredContent: { workspaces: {} } },
    ]) {
      expect(parseMcpAccessReport("list_workspaces", result)).toMatchObject({
        state: "failed",
        source: "list_workspaces",
      });
    }
  });
});

describe("findMcpAccessReportTool", () => {
  it("accepts only a read-only, non-destructive report that takes nothing", () => {
    expect(findMcpAccessReportTool([{ name: "list_apps", inputSchema: { type: "object" } }, report])).toBe(report);
    expect(findMcpAccessReportTool([{ ...report, name: "list_workspace" }])).toBeUndefined();
    expect(findMcpAccessReportTool([{ ...report, annotations: {} }])).toBeUndefined();
    expect(findMcpAccessReportTool([{ ...report, annotations: { readOnlyHint: true, destructiveHint: true } }]))
      .toBeUndefined();
    expect(findMcpAccessReportTool([{
      ...report,
      inputSchema: { type: "object", properties: { workspace: { type: "string" } } },
    }])).toBeUndefined();
    expect(findMcpAccessReportTool([{ ...report, inputSchema: { type: "object", required: ["workspace"] } }]))
      .toBeUndefined();
  });
});

describe("mayReadMcpAccessUnasked", () => {
  it("reads unasked only when the connection is on and no approval setting would ask", () => {
    const mode = fc.constantFrom("auto" as const, "prompt" as const, "approve" as const);
    fc.assert(fc.property(
      fc.boolean(),
      fc.option(mode, { nil: undefined }),
      fc.array(mode, { maxLength: 3 }),
      (enabled, toolApproval, projects) => {
        const allowed = mayReadMcpAccessUnasked({
          enabled,
          ...(toolApproval ? { toolApproval } : {}),
          projectToolApprovals: projects.map((value, index) => ({ repository: `/r/${index}`, toolApproval: value })),
        }, report);
        expect(allowed).toBe(enabled && toolApproval !== "prompt" && !projects.includes("prompt"));
      },
    ));
  });
});

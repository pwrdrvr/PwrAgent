import { expect, it } from "vitest";
import { claudeOutputSource } from "../claude/claude-output-files";
import { CLAUDE_MCP_GATEWAY_TOOL } from "../claude/claude-permissions";

it("requires verified gateway provenance for upstream connection attribution", () => {
  const finance = claudeOutputSource(CLAUDE_MCP_GATEWAY_TOOL, { connectionId: "finance" });
  expect(finance).toMatchObject({ server: "pwragent" });
  expect(finance).not.toHaveProperty("connectionId");
  expect(finance).not.toEqual(claudeOutputSource(CLAUDE_MCP_GATEWAY_TOOL, { connectionId: "reports" }));
});

it("distinguishes qualified names when the server-tool boundary is ambiguous", () => {
  const ambiguous = claudeOutputSource("mcp__alpha__reports__generate", {});
  expect(ambiguous).toBeDefined();
  expect(ambiguous).not.toEqual(claudeOutputSource("mcp__alpha__generate", {}));
  expect(claudeOutputSource("mcp__alpha__reports__generate", {}, "generate")).toEqual({ server: "alpha__reports" });
});

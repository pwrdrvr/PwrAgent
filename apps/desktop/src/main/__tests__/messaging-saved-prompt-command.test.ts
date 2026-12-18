import { describe, expect, it, vi } from "vitest";
import type { SavedPrompt, SavedPromptsListRequest } from "@pwragent/shared/saved-prompts";
import { commandBinding, commandEvent, commandHarness } from "./fixtures/messaging-command-harness";

function prompt(name: string, body: string, fields: Partial<SavedPrompt> = {}): SavedPrompt {
  return { id: `personal:/prompts/${name}.md`, name, body, source: "personal", filePath: `/prompts/${name}.md`, ...fields };
}

function harness(prompts: SavedPrompt[], overrides: Parameters<typeof commandHarness>[0] = {}) {
  const listSavedPrompts = vi.fn(async (_request: SavedPromptsListRequest) => ({ prompts }));
  return { listSavedPrompts, ...commandHarness(overrides, { listSavedPrompts }) };
}

const PROMPTS = [
  prompt("review", "Review the change for [$scaling-audit](/skills/scaling/SKILL.md) issues."),
  prompt("compare", "Compare {{branch}} with {{base}}."),
  prompt("ship", "Ship it.", { projectPath: "/repo" }),
];

describe("/p on messaging", () => {
  it("sends the named prompt's text, then the extra text, to the bound thread", async () => {
    const { listSavedPrompts, owner, trace } = harness(PROMPTS);
    await owner.handleCommand(commandEvent("p", ["Review", "focus", "on", "auth"]));
    expect(listSavedPrompts).toHaveBeenCalledWith({ projectPath: "/repo", includeRepository: true });
    expect(trace).toContain("input:Review the change for [$scaling-audit](/skills/scaling/SKILL.md) issues. focus on auth");
    expect(trace).not.toContain("deliver");
  });

  it("checks the reply permission before reading prompts", async () => {
    const { listSavedPrompts, owner, trace } = harness(PROMPTS, { requirePermission: async () => false });
    await owner.handleCommand(commandEvent("p", ["ship"]));
    expect(listSavedPrompts).not.toHaveBeenCalled();
    expect(trace.some((step) => step.startsWith("input:"))).toBe(false);
  });

  it("lists the prompts on offer for a bare /p", async () => {
    const { delivered, owner, trace } = harness(PROMPTS);
    await owner.handleCommand(commandEvent("p"));
    expect(trace.some((step) => step.startsWith("input:"))).toBe(false);
    expect(JSON.stringify(delivered)).toContain("/p ship\\n/p compare\\n/p review");
  });

  it("names what there is for an unknown prompt, and sends nothing", async () => {
    const { delivered, owner, trace } = harness(PROMPTS);
    await owner.handleCommand(commandEvent("p", ["nothing"]));
    expect(trace.some((step) => step.startsWith("input:"))).toBe(false);
    expect(JSON.stringify(delivered)).toContain("No saved prompt named nothing");
  });

  it("does not send a prompt with fields to fill in", async () => {
    const { delivered, owner, trace } = harness(PROMPTS);
    await owner.handleCommand(commandEvent("p", ["compare", "now"]));
    expect(trace.some((step) => step.startsWith("input:"))).toBe(false);
    expect(JSON.stringify(delivered)).toContain("{{branch}}, {{base}}");
  });

  it("skips repository prompts for a thread another machine owns", async () => {
    const { context, listSavedPrompts, owner } = harness(PROMPTS);
    const remote = {
      ...commandBinding,
      federatedThread: { backend: "claude" as const, threadId: "thread", target: { scope: "remote" as const, instanceId: "peer" } },
    };
    context.store.findActiveBindingForChannel = async () => remote;
    await owner.handleCommand(commandEvent("p", ["ship"]));
    expect(listSavedPrompts).toHaveBeenCalledWith({ projectPath: "/repo", includeRepository: false });
  });
});

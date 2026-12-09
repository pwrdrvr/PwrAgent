import { describe, expect, it } from "vitest";
import { summarizeToolActivityItems } from "../app-server/thread-activity";

describe("replayed command labels", () => {
  it("label a command by what runs after its cd and keep the whole command", () => {
    const command = "cd /Users/alex/projects/acme-web/apps/storefront && pnpm test --filter orders";
    const entry = summarizeToolActivityItems([{ id: "command-1", type: "commandExecution", command, status: "completed" }]);
    const detail = entry?.details[0];
    expect(detail?.label).toBe("pnpm test --filter orders");
    expect(detail?.command?.rawCommand).toBe(command);
  });

  it("keep a command made only of cd steps", () => {
    const entry = summarizeToolActivityItems([{ id: "command-1", type: "commandExecution", command: "cd /repo && cd packages/api", status: "completed" }]);
    expect(entry?.details[0]?.label).toBe("cd /repo && cd packages/api");
  });
});

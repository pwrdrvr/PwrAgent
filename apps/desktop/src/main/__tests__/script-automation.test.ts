import { expect, it } from "vitest";
import { AutomationStore } from "../storage/automation-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

it("retains the script binding through unrelated edits without changing thread permissions", () => {
  const db = openInMemoryStateDb();
  try {
    const store = new AutomationStore(db);
    const binding = {
      executionMode: "script" as const,
      scriptSlug: "check",
      scriptInput: { branch: "main" },
      executionProfile: { executionMode: "default" as const },
    };
    const record = store.createAutomation({
      ...binding,
      backend: "codex",
      threadId: "author",
      name: "Check",
      taskPrompt: "",
      schedule: { kind: "interval", every: 5, unit: "minutes" },
    });
    store.updateAutomation(record.id, { name: "Renamed" });
    expect(store.getAutomation(record.id)).toMatchObject(binding);
    const agent = store.updateAutomation(record.id, { executionMode: "agent" });
    expect(agent?.scriptSlug).toBeUndefined();
    expect(store.getAutomation(record.id)?.scriptInput).toBeUndefined();
  } finally {
    db.close();
  }
});

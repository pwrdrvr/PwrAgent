import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { DesktopAutomationService } from "../automations/desktop-automation-service";
import type { ScriptService } from "../scripts/script-service";
import { AutomationScheduler } from "../automations/automation-scheduler";
import { expect, it, vi } from "vitest";
import { AutomationStore } from "../storage/automation-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

it("retains the script binding through unrelated edits without changing thread permissions", () => {
  const db = openInMemoryStateDb();
  try {
    const store = new AutomationStore(db);
    const binding = {
      executionMode: "script" as const,
      scriptSlug: "check",
      scriptScope: "repository" as const,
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
    const row = db.raw.prepare("SELECT payload FROM automations WHERE automation_id = ?").get(record.id) as { payload: string };
    const legacy = JSON.parse(row.payload);
    expect(legacy.connectionRouting?.triggers ?? legacy.triggers).toEqual([]);
    expect(legacy.schedule).toBeUndefined();
    expect(store.getAutomation(record.id)?.schedule).toEqual(record.schedule);
    const agent = store.updateAutomation(record.id, { executionMode: "agent" });
    expect(agent?.scriptSlug).toBeUndefined();
    expect(agent?.scriptScope).toBeUndefined();
    expect(store.getAutomation(record.id)?.scriptInput).toBeUndefined();
  } finally {
    db.close();
  }
});

it("starts all due lanes while holding the claim on each blocked script", async () => {
  const db = openInMemoryStateDb();
  const store = new AutomationStore(db);
  const blocked = Promise.withResolvers<void>();
  const automate = vi.fn(async (): Promise<never> => {
    await blocked.promise;
    throw new Error("unavailable");
  });
  let now = 0;
  const scheduler = new AutomationScheduler({
    store, now: () => now, scripts: { automate }, runner: { submitRun: vi.fn() },
  });
  try {
    for (const id of ["one", "two"]) {
      store.createAutomation({
        id, now, backend: "codex", threadId: "author", name: id, taskPrompt: "",
        executionMode: "script", scriptSlug: "poll",
        schedule: { kind: "interval", every: 5, unit: "minutes", anchorAt: 0 },
        nextRunAt: 300_000,
      });
    }
    now = 300_000;
    const evaluation = scheduler.evaluateDueAutomations();
    await new Promise((resolve) => setImmediate(resolve));
    const started = automate.mock.calls.length;
    const active = store.findActiveRunForAutomation("one");
    const successor = await scheduler.runNow("one");
    blocked.resolve();
    await evaluation;
    await vi.waitFor(() => expect(automate).toHaveBeenCalledTimes(3));
    expect(started).toBe(2);
    expect(active?.status).toBe("running");
    expect(successor).toMatchObject({ status: "queued", runId: expect.any(String) });
    expect(store.getRun(active!.id)?.status).toBe("failed");
  } finally {
    blocked.resolve();
    scheduler.stop();
    db.close();
  }
});

it("returns the admitted manual row despite a queued successor and publishes timeouts", async () => {
  const db = openInMemoryStateDb();
  const store = new AutomationStore(db);
  const record = store.createAutomation({
    backend: "codex", threadId: "thread", name: "poll", taskPrompt: "",
    executionMode: "script", scriptSlug: "poll", scriptScope: "agent", scriptRevision: "original",
    schedule: { kind: "interval", every: 5, unit: "minutes" },
  });
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const events = vi.fn();
  const scripts = {
    bind: async (_actor: unknown, binding: { scriptScope?: string }) => ({ ...binding, scriptRevision: "later" }),
    automate: async () => {
      started.resolve();
      await finish.promise;
      return { status: "timed_out", agentPromptCount: 0, runId: "script-run" };
    },
  } as unknown as ScriptService;
  let now = 0;
  const service = new DesktopAutomationService({
    store, scripts, now: () => ++now,
    registry: { publishLocalEvent: events } as unknown as DesktopBackendRegistry,
  });
  try {
    const request = { automationId: record.id };
    const pending = service.runNow(request);
    await started.promise;
    const firstId = store.findActiveRunForAutomation(record.id)!.id;
    const next = await service.runNow(request);
    finish.resolve();
    const first = await pending;
    expect(first.run.id).toBe(firstId);
    expect(next.run.id).not.toBe(firstId);
    expect(next.queueStatus).toBe("queued");
    for (const runId of [firstId, next.run.id]) {
      await vi.waitFor(() => expect(events).toHaveBeenCalledWith(expect.objectContaining({
        notification: expect.objectContaining({
          method: "automation/run/updated",
          params: expect.objectContaining({ runId, status: "failed", failureReason: "timed_out" }),
        }),
      })));
    }
    await service.update({ ...request, executionMode: "script", name: "Renamed" });
    expect(store.getAutomation(record.id)?.scriptRevision).toBe("original");
    await service.update({ ...request, scriptScope: "profile" });
    expect(store.getAutomation(record.id)).toMatchObject({ scriptScope: "profile", scriptRevision: "later" });
    await service.update({ ...request, scriptSlug: "poll" });
    expect(store.getAutomation(record.id)?.scriptRevision).toBe("later");
  } finally {
    finish.resolve();
    service.dispose();
    db.close();
  }
});

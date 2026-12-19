import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { createFactoryLaunchRecovery } from "../factory-launch-recovery";
import { createRecoveryClassifier } from "../factory-recovery-classifier";
import { recoveryWorktree } from "../factory-recovery-owner";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { MockBackendClient } from "./helpers/backend-registry-fixture";
import { fixture } from "./helpers/factory-recovery";
import { runIsolatedGitSync } from "./helpers/isolated-git";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

it.each(["admit", "revoke", "different checkout", "unpriced", "workload cap"])(
  "pins an owner recovery to Terra medium, including a zero-dollar attempt (%s)", async fault => {
    const f = fixture();
    f.set("regression");
    const { dbPath, tempDir } = createTempStateDb("factory-recovery-pin-");
    const db = StateDb.open(dbPath);
    const overlayStore = new SqliteOverlayStore(db);
    const cwd = join(realpathSync(tempDir), "repo");
    mkdirSync(cwd);
    const git = (...args: string[]) => runIsolatedGitSync(cwd, args).trim();
    git("init", "-b", "topic");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "candidate");
    const model = "gpt-6.1-terra";
    const { threadId, backend } = f.event;
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start", "thread/resume"] },
      models: [{ id: model, label: "Terra", current: true, supportsReasoning: true, reasoningEfforts: ["medium", "high"] }],
      threads: [{ id: threadId, source: backend, title: "Test", titleSource: "explicit",
        linkedDirectories: [{ id: cwd, kind: "local", label: "Repo", path: cwd }] }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient, overlayStore, pdfToolMcpServer: null, threadTitleGenerationService: null,
    });
    try {
      const route = vi.fn(async () => ({ model: "substitute", reasoningEffort: "high" }));
      vi.spyOn(registry, "turnRouting", "get").mockReturnValue({ route, accepted: vi.fn() } as unknown as typeof registry.turnRouting);
      const preference = vi.spyOn(overlayStore, "setThreadModelSettings");
      const migrate = vi.spyOn(registry, "applyThreadModelMigration");
      const start = codexClient.startTurn.bind(codexClient);
      vi.spyOn(codexClient, "startTurn").mockImplementation(async params => {
        const result = await start(params);
        setImmediate(() => {
          void codexClient.emit({ method: "turn/completed", params: {
            ...result, turn: { id: result.turnId, status: "completed", output: [] },
          } });
        });
        return result;
      });
      f.automation.turnMaxUsd = fault === "unpriced" ? undefined : 0;
      f.automation.jevMaxUsd = 0;
      f.automation.models.repair = model;
      f.deps.directory = async () => fault === "different checkout" ? tempDir : cwd;
      f.deps.repair = recoveryWorktree(registry).repair;
      const attempts: string[] = [];
      f.deps.reserveSpend = async request => {
        attempts.push(request.kind + "/" + request.maxUsd);
        if (request.kind === "repair") {
          if (fault === "workload cap") throw new Error("Turn count limit");
          if (fault === "revoke") f.automation.planDigest = "changed";
        }
        return async () => {};
      };
      f.deps.classify = createRecoveryClassifier({
        invoke: async (_caller, _request, _signal, _progress, authority) => {
          (await authority!.prepareDispatch())();
          return { provider: "jev", model: "jev-test", answers: [{ choice: "regression" }] };
        },
      }, {
        resolveDecisionModelSettings: () => ({ model: "jev", jev: { model: "jev-test", apiKeyId: "test" } }),
        hasDecisionApiKey: async () => true, hasOpenAIDecisionsApiKey: async () => false,
        resolveDecisionApiKey: vi.fn(), resolveOpenAIDecisionsApiKey: vi.fn(), resolveOpenAIDecisionsSettings: () => ({}),
      }, f.deps.reserveSpend);
      const row = await createFactoryLaunchRecovery(f.deps).handle(f.event);
      await createFactoryLaunchRecovery(f.deps).handle(f.event);
      expect(attempts).toEqual(fault === "unpriced" || fault === "different checkout"
        ? ["decision/0"] : ["decision/0", "repair/0"]);
      expect(row?.phase).toBe(fault === "admit" ? "published" : "held");
      expect(codexClient.startTurnCallCount).toBe(fault === "admit" ? 1 : 0);
      if (fault === "admit") {
        expect(codexClient.lastStartTurnParams).toMatchObject({ model, reasoningEffort: "medium", cwd, threadId });
        expect(row?.counters).toMatchObject({ repairTurns: 1, reservedUsd: 0, pushes: 1 });
      }
      expect(route).not.toHaveBeenCalled();
      expect(migrate).not.toHaveBeenCalled();
      expect(preference).not.toHaveBeenCalled();
    } finally {
      await registry.close();
      db.close();
      removeTempStateDbDir(tempDir);
      vi.restoreAllMocks();
    }
  },
);

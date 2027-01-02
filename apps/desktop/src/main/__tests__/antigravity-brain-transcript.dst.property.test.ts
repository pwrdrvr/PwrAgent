import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import type { AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";
import { AcpRolloutStore } from "../acp/acp-rollout-store";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { AcpBackendAdapter } from "../app-server/acp-backend-adapter";
import {
  createAcpAgentStoreMock,
  createAcpSessionStoreMock,
  createKimiAgentRecord,
} from "./helpers/backend-registry-fixture";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

interface ColdOpenDstScenario {
  initialTurns: number;
  concurrentReaderCount: number;
  appendMode: "none" | "both" | "brain-only";
  abortPassiveTail: boolean;
  wakeWithPromptAfter: boolean;
}

function makeAgent() {
  const base = createKimiAgentRecord("acp:antigravity", {
    schemaVersion: 1,
    status: "discovered",
    source: "initialize",
    discoveredAt: 1,
    agentCapabilities: { loadSession: true },
  });
  return {
    ...base,
    registryId: "antigravity",
    name: "Antigravity",
    version: "1.6.5",
    launchDescriptor: {
      ...base.launchDescriptor!,
      registryId: "antigravity",
      command: "agy",
      args: ["acp", "--process-per-session"],
      env: {},
    },
  };
}

async function runColdOpenDstScenario(
  scheduler: fc.Scheduler,
  scenario: ColdOpenDstScenario,
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-brain-dst-"));
  const homeDir = path.join(root, "home");
  const rolloutStore = new AcpRolloutStore(path.join(root, "rollouts"));
  const sessionId = "77777777-7777-4777-8777-777777777777";
  const baseAt = 1_798_700_000_000;
  const session: AcpSessionMetadata = {
    backendId: "acp:antigravity",
    sessionId,
    title: "DST Cold Open",
    cwd: "/repo/dst",
    executionMode: "default",
    status: "idle",
    createdAt: baseAt,
    updatedAt: baseAt + 60_000,
    hasConversationHistory: true,
  };
  const sessionStore = createAcpSessionStoreMock([session]);
  const agentStore = createAcpAgentStoreMock([makeAgent()]);

  const logsDir = path.join(
    homeDir,
    ".gemini",
    "antigravity-cli",
    "brain",
    sessionId,
    ".system_generated",
    "logs",
  );
  await fs.mkdir(logsDir, { recursive: true });
  const brainFile = path.join(logsDir, "transcript_full.jsonl");

  const appendTurn = async (turnIndex: number, brainOnly = false) => {
    const at = baseAt + turnIndex * 10_000;
    const turnId = `dst-turn-${turnIndex}`;
    if (!brainOnly) {
      rolloutStore.appendUpdate({
        backendId: "acp:antigravity",
        sessionId,
        receivedAt: at,
        update: {
          kind: "pwragent_user_prompt",
          turnId,
          prompt: `DST prompt ${turnIndex}`,
          pwragentAntigravityProviderHistory: true,
        },
      });
      rolloutStore.appendUpdate({
        backendId: "acp:antigravity",
        sessionId,
        receivedAt: at + 3_000,
        update: { kind: "turn_finished", turnId, pwragentHadAssistantOutput: true },
      });
    }
    const lines = [
      JSON.stringify({
        step_index: turnIndex * 2,
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(at).toISOString(),
        content: `<USER_REQUEST>\nDST prompt ${turnIndex}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`,
      }),
      JSON.stringify({
        step_index: turnIndex * 2 + 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(at + 1_000).toISOString(),
        content: `DST answer ${turnIndex}`,
      }),
    ].join("\n") + "\n";
    await fs.appendFile(brainFile, lines, "utf8");
  };

  for (let i = 0; i < scenario.initialTurns; i += 1) {
    await appendTurn(i);
  }

  let spawns = 0;
  let promptCalls = 0;
  const adapter = new AcpBackendAdapter({
    emit: async () => {},
    handleServerRequest: async () => undefined,
    acpAgentStore: agentStore,
    acpSessionStore: sessionStore,
    acpRolloutStore: rolloutStore,
    captureStores: [],
    discoverLocalAcpAgents: async () => [],
    antigravityBrainHomeDir: homeDir,
    createAcpTransport: () => {
      spawns += 1;
      return new class extends FakeAcpAgentTransport {
        override async request(method: string, data?: Record<string, unknown>): Promise<unknown> {
          if (method === "initialize") {
            return {
              protocolVersion: 1,
              agentInfo: { name: "Antigravity ACP Server", version: "1.6.5" },
              agentCapabilities: { loadSession: true },
            };
          }
          if (method === "session/load") {
            return {};
          }
          if (method === "session/prompt") {
            promptCalls += 1;
            this.emitSessionUpdate(String(data?.sessionId), {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Live DST reply" },
            });
            return { stopReason: "end_turn" };
          }
          return await super.request(method, data);
        }
      }();
    },
  });

  try {
    const replays: AppServerThreadReplay[] = [];
    const errors: unknown[] = [];
    let pending = 0;

    for (let r = 0; r < scenario.concurrentReaderCount; r += 1) {
      pending += 1;
      const limit = r % 2 === 0 ? 2 : undefined;
      void scheduler.schedule(Promise.resolve(), `cold-read:${r}`).then(async () => {
        try {
          replays.push(await adapter.readReplay("acp:antigravity", sessionId, {
            allowProviderWake: true,
            limit,
          }));
        } catch (error) {
          errors.push(error);
        } finally {
          pending -= 1;
        }
      });
    }

    const abortController = new AbortController();
    pending += 1;
    void scheduler.schedule(Promise.resolve(), "passive-tail").then(async () => {
      try {
        if (scenario.abortPassiveTail) {
          abortController.abort(new Error("aborted"));
        }
        await adapter.readHistoryTail("acp:antigravity", {
          backend: "acp:antigravity",
          threadId: sessionId,
          items: 8,
          bytes: 32 * 1024,
          signal: abortController.signal,
        });
      } catch (error) {
        if (!scenario.abortPassiveTail) {
          errors.push(error);
        }
      } finally {
        pending -= 1;
      }
    });

    if (scenario.appendMode !== "none") {
      // Seed the full-replay cache before the mid-flight append so stat-based
      // invalidation is exercised even when rollout.jsonl (overlayCut) is unchanged.
      await adapter.readReplay("acp:antigravity", sessionId, { allowProviderWake: true });
      pending += 1;
      void scheduler.schedule(Promise.resolve(), "append-turn").then(async () => {
        try {
          await appendTurn(scenario.initialTurns, scenario.appendMode === "brain-only");
        } finally {
          pending -= 1;
        }
      });
    }

    await drainSchedulerUntil(scheduler, () => pending === 0);

    // Pure cold reads must never spawn agy acp or fail!
    expect(errors).toEqual([]);
    expect(spawns).toBe(0);
    expect(replays).toHaveLength(scenario.concurrentReaderCount);
    for (const replay of replays) {
      const ids = new Set(replay.entries.map((entry) => entry.id));
      expect(ids.size).toBe(replay.entries.length);
      expect(replay.messages.length).toBeGreaterThanOrEqual(2);
    }

    // After append completes, a fresh read must observe the new turn (stat invalidation).
    const settled = await adapter.readReplay("acp:antigravity", sessionId, { allowProviderWake: true });
    const expectedTurnCount = scenario.initialTurns + (scenario.appendMode !== "none" ? 1 : 0);
    expect(settled.messages.filter((m) => m.role === "user")).toHaveLength(expectedTurnCount);
    expect(spawns).toBe(0);

    if (scenario.wakeWithPromptAfter) {
      using lease = await adapter.acquireClientForSession("acp:antigravity", sessionId);
      await lease.client.startPrompt({
        sessionId,
        prompt: "Lazy wake prompt",
      });
      expect(spawns).toBe(1);
      expect(promptCalls).toBe(1);
    }
  } finally {
    await adapter.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe("antigravity cold-open brain hydration DST", () => {
  it("keeps concurrent cold opens, file growth, aborts, and lazy wake consistent under scheduled interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.record<ColdOpenDstScenario>({
          initialTurns: fc.integer({ min: 1, max: 4 }),
          concurrentReaderCount: fc.integer({ min: 1, max: 3 }),
          appendMode: fc.constantFrom("none" as const, "both" as const, "brain-only" as const),
          abortPassiveTail: fc.boolean(),
          wakeWithPromptAfter: fc.boolean(),
        }),
        async (scheduler, scenario) => {
          await runColdOpenDstScenario(scheduler, scenario);
        },
      ),
      { numRuns: dstRunCount(5) },
    );
  });
});

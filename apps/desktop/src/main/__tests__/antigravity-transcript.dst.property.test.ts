import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import { AcpSessionReplayNormalizer, acpSessionReplayNormalizerOptions } from "../acp/acp-session-normalizer";
import * as brainTranscript from "../acp/antigravity-subagent-brain-transcript";
import { AntigravityTranscriptView, readAntigravityWorker } from "../acp/antigravity-subagent-transcript";
import { AcpBackendAdapter, type AcpSessionMetadata } from "../app-server/acp-backend-adapter";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const id = "12345678-abcd-4abc-bdef-1234567890ab";
const link = `[Reader](conversation://${id})`;

it("never opens a newly registered thread while the operator considers a link", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(), fc.integer({ min: 0, max: link.length }), fc.boolean(), fc.boolean(),
    async (scheduler, split, approved, register) => {
      let registered = false;
      let finished = false;
      const reads: boolean[] = [];
      const result = readAntigravityWorker({
        parent: "parent",
        role: "Reader",
        cwd: "/fixture",
        registered: () => registered,
        confirmLink: () => scheduler.schedule(Promise.resolve(approved), "confirmation"),
        ownerLink: async role => {
          await scheduler.schedule(Promise.resolve(), "owner replay");
          const history = new AcpSessionReplayNormalizer(acpSessionReplayNormalizerOptions("acp:antigravity", "/fixture"));
          const observe = (update: Record<string, unknown>) => history.apply({ sessionId: "parent", update, receivedAt: 1 });
          observe({ sessionUpdate: "tool_call", name: "invoke_subagent", toolCallId: "call_1", args: { Role: "Reader" } });
          for (const text of [link.slice(0, split), link.slice(split)]) {
            observe({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
          }
          return history.antigravityLaunchLink("call_1", role);
        },
        load: async (session, observe) => {
          reads.push(registered || session !== id);
          await scheduler.schedule(Promise.resolve(), "worker replay");
          observe({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } });
        },
      }).then(() => true, () => false);
      const registration = scheduler.schedule(Promise.resolve(), "register").then(() => { registered = register; });
      const all = Promise.all([result, registration]).finally(() => { finished = true; });
      await drainSchedulerUntil(scheduler, () => finished);
      const [opened] = await all;
      if (!register) expect(opened).toBe(approved);
      expect(reads).toEqual(opened && approved ? [false] : []);
    },
  ), { numRuns: dstRunCount(12) });
});

it("enforces separate-thread, concurrency, and close invariants across interleaved brain fallbacks", async () => {
  const backendId: AcpBackendId = "acp:antigravity";
  const parentUuid = "106e7dd1-e8ec-45f0-b617-e662ec33c86d";
  const agent: AcpInstalledAgentRecord = {
    backendId,
    registryId: "antigravity",
    name: "antigravity",
    version: "1.6.5",
    installStatus: "installed",
    authStatus: "authenticated",
    distributionKind: "local",
    distributionSource: "antigravity",
    verificationStatus: "not-applicable",
    allowlistRuleId: "local-antigravity-cli",
    launchDescriptor: {
      backendId,
      registryId: "antigravity",
      distributionKind: "local",
      command: "/opt/example/antigravity",
      args: ["acp"],
      env: {},
    },
    installedAt: 1,
    updatedAt: 1,
  };

  await fc.assert(fc.asyncProperty(
    fc.scheduler(),
    fc.boolean(),
    fc.boolean(),
    fc.boolean(),
    async (scheduler, becomesSeparate, closesDuringRead, workerRestarts) => {
      let finished = false;
      let activeFallbackReads = 0;
      let peakFallbackReads = 0;
      let separateRegistered = false;
      const sessions = new Map<string, AcpSessionMetadata>([
        ["parent", {
          backendId,
          sessionId: "parent",
          agentSessionId: parentUuid,
          cwd: "/fixture",
          title: "Parent",
          status: "idle",
          executionMode: "default",
          createdAt: 1,
          updatedAt: 1,
        }],
      ]);
      const brainSpy = vi.spyOn(brainTranscript, "readAntigravitySubAgentTranscript").mockImplementation(async (params) => {
        activeFallbackReads += 1;
        peakFallbackReads = Math.max(peakFallbackReads, activeFallbackReads);
        try {
          await scheduler.schedule(Promise.resolve(), "brain read");
          if (params.isRegisteredConversation?.(id)) {
            throw new brainTranscript.AntigravitySeparateThreadError("This conversation is now a separate thread.");
          }
          return {
            entries: [],
            messages: [],
            threadStatus: params.running ? "active" : "idle",
            lastAssistantMessage: params.running ? "running-fallback" : "idle-fallback",
            pagination: { supportsPagination: false, hasPreviousPage: false },
          };
        } finally {
          activeFallbackReads -= 1;
        }
      });

      const transport = new FakeAcpAgentTransport({ "session/load": {} });
      const baseRequest = transport.request.bind(transport);
      transport.request = async (method, params) => {
        await scheduler.schedule(Promise.resolve(), `acp ${method}`);
        return baseRequest(method, params);
      };

      const adapter = new AcpBackendAdapter({
        captureStores: [],
        discoverLocalAcpAgents: async () => [],
        acpAgentStore: { getInstalledAgent: () => agent, listInstalledAgents: () => [agent], upsertInstalledAgent: () => {} },
        acpSessionStore: {
          getSession: (_, sid) => sessions.get(sid),
          listSessions: () => [...sessions.values()],
          upsertSession: (row) => { sessions.set(row.sessionId, row); },
        },
        createAcpTransport: () => transport,
        resolveBaseEnv: () => ({ HOME: "/nonexistent-dst-home" }),
        emit: async () => {},
        handleServerRequest: async () => ({}),
      });

      try {
        const readPromise = adapter.readAntigravitySubAgent(
          "parent",
          "call_1",
          { agentName: "Reader", status: "success", monitorThreadId: id },
          new AntigravityTranscriptView(async () => true),
          async () => {
            await scheduler.schedule(Promise.resolve(), "readCard");
            return {
              agentName: "Reader",
              status: workerRestarts ? "running" : "success",
              monitorThreadId: id,
            };
          },
        ).then(
          (replay) => ({ ok: true as const, replay }),
          (error: unknown) => ({ ok: false as const, message: error instanceof Error ? error.message : String(error) }),
        );

        const raceTask = scheduler.schedule(Promise.resolve(), "interleave").then(async () => {
          if (becomesSeparate) {
            separateRegistered = true;
            sessions.set("separate", {
              backendId,
              sessionId: "separate",
              agentSessionId: id,
              cwd: "/fixture",
              title: "Separate",
              status: "idle",
              executionMode: "default",
              createdAt: 2,
              updatedAt: 2,
            });
          }
          if (closesDuringRead) {
            await adapter.close();
          }
        });

        const all = Promise.all([readPromise, raceTask]).finally(() => { finished = true; });
        await drainSchedulerUntil(scheduler, () => finished);
        const [outcome] = await all;

        // Reader count must never leak and must stay bounded.
        expect(activeFallbackReads).toBe(0);
        expect(peakFallbackReads).toBeLessThanOrEqual(4);

        // If the thread became separate before read completed and adapter didn't close first,
        // it must surface a separate/unique thread error, never succeed or misreport "active".
        if (outcome.ok) {
          expect(separateRegistered && !workerRestarts).toBe(false);
          if (workerRestarts) {
            expect(outcome.replay.threadStatus).toBe("active");
          }
        } else if (becomesSeparate && !closesDuringRead && separateRegistered) {
          expect(outcome.message).toMatch(/separate thread|unique conversation|unavailable/i);
        }
      } finally {
        brainSpy.mockRestore();
        await adapter.close();
      }
    },
  ), { numRuns: dstRunCount(8) });
});

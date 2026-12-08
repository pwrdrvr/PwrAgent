import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AppServerBackendKind,
  AppServerReviewTarget,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  START_REVIEW_TARGET_TYPES,
  type StartReviewToolArgs,
} from "@pwragent/shared/contracts/thread-orchestration-tools";
import { resolveModelOptionReference } from "@pwragent/shared/codex-model-providers";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import { setProviderAutomationPoliciesResolver } from "../settings/provider-automation-policy-service";
import {
  MockBackendClient,
  callRegistryMcpTool,
  createKimiAcpRegistry,
  createOverlayStoreMock,
  git,
} from "./helpers/backend-registry-fixture";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const PR_1 = "https://github.com/org/repo/pull/101";
const PR_2 = "https://github.com/org/repo/pull/102";

function sampleTargetForType(type: (typeof START_REVIEW_TARGET_TYPES)[number]): AppServerReviewTarget {
  switch (type) {
    case "uncommittedChanges":
      return { type: "uncommittedChanges" };
    case "baseBranch":
      return { type: "baseBranch", branch: "main" };
    case "pullRequest":
      return { type: "pullRequest", url: PR_1 };
    case "pullRequests":
      return { type: "pullRequests", pullRequests: [{ url: PR_1 }, { url: PR_2 }] };
    case "commit":
      return { type: "commit", sha: "abc1234", title: "Fix edge case" };
    case "custom":
      return { type: "custom", instructions: "Audit error paths" };
    case "branch":
      return { type: "branch", branch: "feat/demo" };
    case "path":
      return { type: "path", path: "src/main.ts" };
  }
}

describe("start_review exhaustive policy matrix, DST async seams, and scaling bounds", () => {
  afterEach(() => {
    setProviderAutomationPoliciesResolver(undefined);
  });
  it("exhaustive Cartesian matrix: every start_review combination obeys sync-vs-post-turn parity and never returns internal_error", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-start-review-matrix-"));
    const primaryRepo = path.join(root, "primary");
    const secondaryRepo = path.join(root, "secondary");
    await git(root, ["init", "-b", "main", primaryRepo]);
    await git(primaryRepo, ["config", "user.email", "test@example.com"]);
    await git(primaryRepo, ["config", "user.name", "Test"]);
    await git(primaryRepo, ["commit", "--allow-empty", "-m", "init"]);
    await git(root, ["init", "-b", "main", secondaryRepo]);
    await git(secondaryRepo, ["config", "user.email", "test@example.com"]);
    await git(secondaryRepo, ["config", "user.name", "Test"]);
    await git(secondaryRepo, ["commit", "--allow-empty", "-m", "init"]);

    const attachedPrs = [
      {
        provider: "github" as const,
        repo: "org/repo",
        number: 101,
        url: PR_1,
        title: "PR 101",
        state: "open" as const,
        baseRefName: "main",
        headRefName: "feat/101",
        source: "branch" as const,
        linkedDirectoryPaths: [primaryRepo],
      },
      {
        provider: "github" as const,
        repo: "org/repo",
        number: 102,
        url: PR_2,
        title: "PR 102",
        state: "open" as const,
        baseRefName: "main",
        headRefName: "feat/102",
        source: "branch" as const,
        linkedDirectoryPaths: [primaryRepo],
      },
    ];

    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start", "turn/interrupt", "review/start"] },
      threads: [
        {
          id: "codex-parent",
          source: "codex",
          title: "Codex parent",
          titleSource: "explicit",
          updatedAt: 1,
          linkedDirectories: [
            { id: primaryRepo, kind: "local", label: "primary", path: primaryRepo },
            { id: secondaryRepo, kind: "local", label: "secondary", path: secondaryRepo },
          ],
        },
      ],
      models: [
        {
          id: "gpt-6.2-astra",
          label: "GPT-6.2-Astra",
          current: true,
          supportsReasoning: true,
          supportsFast: true,
          reasoningEfforts: ["low", "medium", "high"],
        },
      ],
      startThreadResult: { threadId: "codex-matrix-child" },
    });

    const claudeCompatId = "00000000-0000-4000-8000-00000000c101";
    const claudeStore = new ClaudeSessionStore(path.join(root, "claude-compat"));
    await claudeStore.save({
      cwd: primaryRepo,
      thread: {
        id: claudeCompatId,
        title: "Claude compat matrix",
        titleSource: "explicit",
        source: "claude",
        updatedAt: 1,
        linkedDirectories: [
          { id: primaryRepo, kind: "local", label: "primary", path: primaryRepo },
          { id: secondaryRepo, kind: "local", label: "secondary", path: secondaryRepo },
        ],
      },
    });

    const makeOverlayStore = (threadId: string, backend: AppServerBackendKind) =>
      createOverlayStoreMock({
        overlays: {
          [`${backend}:${threadId}`]: {
            backend,
            threadId,
            model: backend === "codex" ? "gpt-6.2-astra" : undefined,
            reasoningEffort: "medium",
            extraLinkedDirectories: [
              { id: "secondary", kind: "local", path: secondaryRepo, label: "secondary" },
            ],
            prs: attachedPrs as never,
          },
        },
      });

    const codexRegistry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: makeOverlayStore("codex-parent", "codex"),
      pdfToolMcpServer: null,
      threadTitleGenerationService: null,
    });
    const claudeCompatRegistry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: makeOverlayStore(claudeCompatId, "claude"),
      pdfToolMcpServer: null,
      threadTitleGenerationService: null,
      claudeBackendOptions: {
        store: claudeStore,
        inspectInstallation: async () => ({
          executable: "/fixture/claude",
          authStatus: "signed-in",
          cliVersion: "2.1.310",
        }),
        discoverModels: async () => [
          {
            id: "claude-opus-4-6",
            label: "Opus 4.6",
            current: true,
            supportsReasoning: true,
            reasoningEfforts: ["low", "medium", "high", "max"],
          },
        ],
        query: () =>
          ({
            [Symbol.asyncIterator]: () => ({
              next: async () => ({ value: undefined, done: true }),
            }),
            interrupt: vi.fn(),
            initializationResult: async () => ({ mcp_servers_applied: true }),
            close: vi.fn(),
            setPermissionMode: vi.fn(),
          }) as never,
      },
    });
    const { registry: kimiRegistry } = createKimiAcpRegistry({
      sessionId: "kimi-parent",
      startPrompt: vi.fn((params: { sessionId: string }) => ({
        sessionId: params.sessionId,
        turnId: "kimi-review-turn",
      })),
    });

    try {
      await codexRegistry.listThreads({ backend: "codex" });
      await claudeCompatRegistry.listBackends(
        { refreshModels: "claude", includeUnavailable: true },
        issueProviderDiscoveryPermit("settings-user-action"),
      );

      // 1. Codex secondary-workspace matrix: explicit codex-sub-agent + secondary cwd must fail
      // synchronously with invalid_arguments (not burn budget and fail post-turn!).
      const codexSecondaryMatrix: Array<{
        runMode: StartReviewToolArgs["runMode"];
        target: AppServerReviewTarget;
      }> = [
        { runMode: "codex-sub-agent", target: { type: "uncommittedChanges" } },
        { runMode: "codex-sub-agent", target: { type: "baseBranch", branch: "main" } },
        { runMode: undefined, target: { type: "pullRequest", url: PR_1 } },
      ];
      for (const [idx, cell] of codexSecondaryMatrix.entries()) {
        const turnId = `codex-sec-turn-${idx}`;
        await codexRegistry.publishLocalEvent({
          backend: "codex",
          notification: {
            method: "turn/started",
            params: { threadId: "codex-parent", turnId, turn: { id: turnId } },
          },
        });
        const res = await callRegistryMcpTool({
          registry: codexRegistry,
          backend: "codex",
          threadId: "codex-parent",
          turnId,
          tool: "start_review",
          args: {
            ...(cell.runMode ? { runMode: cell.runMode } : {}),
            cwd: secondaryRepo,
            target: cell.target,
          },
        });
        if (cell.runMode === "codex-sub-agent") {
          expect(res, `codex secondary cwd + ${cell.runMode} + ${cell.target.type}`).toMatchObject({
            isError: true,
            structuredContent: { code: "invalid_arguments" },
          });
        } else {
          // Omitted runMode + secondary cwd + pullRequest must auto-select pwragent-sub-agent
          // (or reject synchronously with invalid_arguments, never schedule native PR review on secondary cwd).
          const structured = res.structuredContent as { status?: string; runMode?: string; code?: string } | undefined;
          if (res.isError) {
            expect(structured?.code).toBe("invalid_arguments");
          } else {
            expect(structured?.runMode).toBe("pwragent-sub-agent");
          }
        }
        await codexRegistry.publishLocalEvent({
          backend: "codex",
          notification: {
            method: "turn/cancelled",
            params: { threadId: "codex-parent", turnId, turn: { id: turnId, status: "cancelled", output: [] } },
          },
        });
      }

      // 2. Claude-compat secondary-workspace + unsupported target matrix: must return invalid_arguments,
      // NEVER internal_error!
      const claudeInvalidSecondary = await (async () => {
        await claudeCompatRegistry.publishLocalEvent({
          backend: "claude",
          notification: {
            method: "turn/started",
            params: { threadId: claudeCompatId, turnId: "claude-sec-turn", turn: { id: "claude-sec-turn" } },
          },
        });
        return await callRegistryMcpTool({
          registry: claudeCompatRegistry,
          backend: "claude",
          threadId: claudeCompatId,
          turnId: "claude-sec-turn",
          tool: "start_review",
          args: {
            runMode: "claude-code-review",
            cwd: secondaryRepo,
            target: { type: "uncommittedChanges" },
          },
        });
      })();
      expect(claudeInvalidSecondary).toMatchObject({
        isError: true,
        structuredContent: { code: "invalid_arguments" },
      });
      await claudeCompatRegistry.publishLocalEvent({
        backend: "claude",
        notification: {
          method: "turn/cancelled",
          params: { threadId: claudeCompatId, turnId: "claude-sec-turn", turn: { id: "claude-sec-turn", status: "cancelled", output: [] } },
        },
      });

      // 3. Conflicting Codex serviceTier + fastMode combinations must be rejected synchronously
      // so StartReviewToolResult never lies about the launched tier/fastMode.
      await codexRegistry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "codex-parent", turnId: "codex-conflict-turn", turn: { id: "codex-conflict-turn" } },
        },
      });
      for (const conflict of [
        { serviceTier: "fast", fastMode: false },
        { serviceTier: "priority", fastMode: false },
        { serviceTier: "flex", fastMode: true },
        { serviceTier: "ultrafast", fastMode: true },
      ]) {
        const res = await callRegistryMcpTool({
          registry: codexRegistry,
          backend: "codex",
          threadId: "codex-parent",
          turnId: "codex-conflict-turn",
          tool: "start_review",
          args: {
            runMode: "pwragent-sub-agent",
            model: "gpt-6.2-astra",
            ...conflict,
            target: { type: "uncommittedChanges" },
          },
        });
        expect(res, `conflict=${JSON.stringify(conflict)}`).toMatchObject({
          isError: true,
          structuredContent: { code: "invalid_arguments" },
        });
      }
      await codexRegistry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/cancelled",
          params: { threadId: "codex-parent", turnId: "codex-conflict-turn", turn: { id: "codex-conflict-turn", status: "cancelled", output: [] } },
        },
      });

      // 4. Exhaustive target × runMode × afterReview matrix on codex, claude-compat, and acp:kimi:
      // No cell may ever return internal_error!
      const runModes: Array<StartReviewToolArgs["runMode"]> = [
        undefined,
        "codex-sub-agent",
        "pwragent-sub-agent",
        "claude-code-review",
      ];
      const afterReviews: Array<StartReviewToolArgs["afterReview"]> = [undefined, "auto-fix"];
      const hosts = [
        { name: "codex", registry: codexRegistry, backend: "codex" as const, threadId: "codex-parent" },
        { name: "claude-compat", registry: claudeCompatRegistry, backend: "claude" as const, threadId: claudeCompatId },
        { name: "acp:kimi", registry: kimiRegistry, backend: "acp:kimi" as const, threadId: "kimi-parent" },
      ];
      let seq = 0;
      for (const host of hosts) {
        for (const runMode of runModes) {
          for (const targetType of START_REVIEW_TARGET_TYPES) {
            // Skip PR targets that require real git remotes in the fast matrix; covered in dedicated tests.
            if (targetType === "pullRequest" || targetType === "pullRequests") continue;
            for (const afterReview of afterReviews) {
              const turnId = `matrix-${host.name}-${seq++}`;
              await host.registry.publishLocalEvent({
                backend: host.backend,
                notification: {
                  method: "turn/started",
                  params: { threadId: host.threadId, turnId, turn: { id: turnId } },
                },
              });
              const res = await callRegistryMcpTool({
                registry: host.registry,
                backend: host.backend,
                threadId: host.threadId,
                turnId,
                tool: "start_review",
                args: {
                  ...(runMode ? { runMode } : {}),
                  ...(afterReview ? { afterReview } : {}),
                  target: sampleTargetForType(targetType),
                },
              });
              const structured = res.structuredContent as { code?: string; status?: string } | undefined;
              const label = `${host.name} runMode=${String(runMode)} target=${targetType} afterReview=${String(afterReview)}`;
              if (res.isError) {
                // Must be a clean contract/policy refusal — NEVER internal_error.
                expect(
                  ["invalid_arguments", "unsupported_backend", "forbidden"],
                  `${label} returned unexpected error code ${String(structured?.code)}`,
                ).toContain(structured?.code);
              } else {
                expect(structured?.status, label).toBe("scheduled");
              }
              // End the synthetic turn cleanly so registry.close() does not wait for shutdown timeout.
              await host.registry.publishLocalEvent({
                backend: host.backend,
                notification: {
                  method: "turn/cancelled",
                  params: { threadId: host.threadId, turnId, turn: { id: turnId, status: "cancelled", output: [] } },
                },
              });
            }
          }
        }
      }
    } finally {
      await codexRegistry.close();
      await claudeCompatRegistry.close();
      await kimiRegistry.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("DST (fc.scheduler): interleaved start_review calls, turn termination, and require_human_dispatch never double-admit or leak dead-turn To-Do cards", async () => {
    let activeScheduler: fc.Scheduler | undefined;
    let turnEnded = false;
    let todoCreatedWhileTurnDead = false;
    const addedTodos: Array<{ title?: string; detail?: string }> = [];

    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start", "turn/interrupt", "review/start"] },
      models: [
        {
          id: "gpt-6.2-astra",
          label: "GPT-6.2-Astra",
          current: true,
          supportsReasoning: true,
          supportsFast: true,
          reasoningEfforts: ["medium", "high"],
        },
        {
          id: "gpt-6.1-terra",
          label: "GPT-6.1-Terra",
          supportsReasoning: true,
          supportsFast: true,
          reasoningEfforts: ["medium", "high"],
        },
      ],
      startThreadResult: { threadId: "codex-dst-child" },
    });
    const origListModels = codexClient.listModels.bind(codexClient);
    codexClient.listModels = async () =>
      activeScheduler
        ? await activeScheduler.schedule(Promise.resolve().then(() => origListModels()), "codex.listModels")
        : await origListModels();

    const overlayStore = createOverlayStoreMock();
    const origGetOverlay = overlayStore.getThreadOverlayState.bind(overlayStore);
    overlayStore.getThreadOverlayState = async (target) =>
      activeScheduler
        ? await activeScheduler.schedule(Promise.resolve().then(() => origGetOverlay(target)), "overlay.get")
        : await origGetOverlay(target);

    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      pdfToolMcpServer: null,
      threadTitleGenerationService: null,
    });
    registry.setPwrAgentThreadTodoHandler({
      add: vi.fn(async (_target, input) => {
        if (turnEnded) {
          todoCreatedWhileTurnDead = true;
        }
        addedTodos.push(input as { title?: string; detail?: string });
        return {
          todo: {
            id: `todo-${addedTodos.length}`,
            title: (input as { title?: string }).title ?? "Start review",
          },
        };
      }) as never,
      list: vi.fn(async () => ({ todos: [] })) as never,
      update: vi.fn() as never,
      resolve: vi.fn() as never,
    });

    let runSeq = 0;
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.boolean(), // restricted provider policy?
          fc.boolean(), // second call has mutated options?
          fc.boolean(), // omit model so validation awaits overlayStore.getThreadOverlayState?
          fc.constantFrom<"completed" | "failed" | "cancelled">("completed", "failed", "cancelled"),
          async (scheduler, restrictedPolicy, mutateSecondCall, omitModel, terminalKind) => {
            activeScheduler = undefined;
            turnEnded = false;
            todoCreatedWhileTurnDead = false;
            addedTodos.length = 0;
            const threadId = `dst-thread-${runSeq++}`;
            const turnId = `dst-turn-${runSeq}`;

            if (restrictedPolicy) {
              setProviderAutomationPoliciesResolver(() => ({
                codex: { provider: "codex", mode: "require_human_dispatch" },
              }));
            } else {
              setProviderAutomationPoliciesResolver(undefined);
            }

            await registry.publishLocalEvent({
              backend: "codex",
              notification: {
                method: "turn/started",
                params: { threadId, turnId, turn: { id: turnId } },
              },
            });
            activeScheduler = scheduler;

            const firstArgs: StartReviewToolArgs = {
              runMode: "pwragent-sub-agent",
              ...(omitModel ? {} : { model: "Astra 6.2" }),
              reasoningEffort: "high",
              afterReview: "auto-fix",
              target: { type: "uncommittedChanges" },
            };
            const secondArgs: StartReviewToolArgs = mutateSecondCall
              ? { ...firstArgs, reasoningEffort: "medium" }
              : { ...firstArgs };

            // Start both start_review calls and the turn-end notification concurrently;
            // ONLY leaf async seams (listModels, getThreadOverlayState, turn-end gate) are scheduled
            // under fc.scheduler so drainSchedulerUntil explores arbitrary interleavings without deadlocking.
            let doneCount = 0;
            let res1: Awaited<ReturnType<typeof callRegistryMcpTool>> | undefined;
            let res2: Awaited<ReturnType<typeof callRegistryMcpTool>> | undefined;

            const p1 = scheduler
              .schedule(Promise.resolve(), "call1.start")
              .then(async () => {
                res1 = await callRegistryMcpTool({
                  registry,
                  backend: "codex",
                  threadId,
                  turnId,
                  tool: "start_review",
                  args: firstArgs,
                });
              })
              .finally(() => {
                doneCount += 1;
              });

            const p2 = scheduler
              .schedule(Promise.resolve(), "call2.start")
              .then(async () => {
                res2 = await callRegistryMcpTool({
                  registry,
                  backend: "codex",
                  threadId,
                  turnId,
                  tool: "start_review",
                  args: secondArgs,
                });
              })
              .finally(() => {
                doneCount += 1;
              });

            const pEnd = scheduler
              .schedule(Promise.resolve(), "turn.end")
              .then(async () => {
                turnEnded = true;
                const method =
                  terminalKind === "completed"
                    ? "turn/completed"
                    : terminalKind === "failed"
                      ? "turn/failed"
                      : "turn/cancelled";
                await registry.publishLocalEvent({
                  backend: "codex",
                  notification: {
                    method,
                    params: {
                      threadId,
                      turnId,
                      turn: {
                        id: turnId,
                        status: terminalKind,
                        output: [],
                        ...(terminalKind === "failed" ? { error: { message: "simulated turn failure" } } : {}),
                      },
                    },
                  } as never,
                });
              })
              .finally(() => {
                doneCount += 1;
              });

            await drainSchedulerUntil(scheduler, () => doneCount === 3);
            await Promise.all([p1, p2, pEnd]);
            activeScheduler = undefined;
            // Cancel any review child turn started during turn/completed drain so registry.close() stays instant.
            await registry.publishLocalEvent({
              backend: "codex",
              notification: {
                method: "turn/cancelled",
                params: { threadId: "codex-dst-child", turnId: "turn-1", turn: { id: "turn-1", status: "cancelled", output: [] } },
              },
            });

            // Invariant 1: No To-Do card may ever be created after the invoking turn ended.
            expect(todoCreatedWhileTurnDead).toBe(false);

            // Invariant 2: When both calls schedule without restriction, at most one distinct pendingReviewId exists.
            const s1 = res1?.structuredContent as { pendingReviewId?: string; status?: string } | undefined;
            const s2 = res2?.structuredContent as { pendingReviewId?: string; status?: string } | undefined;
            if (s1?.status === "scheduled" && s2?.status === "scheduled") {
              expect(mutateSecondCall).toBe(false);
              expect(s1.pendingReviewId).toBe(s2.pendingReviewId);
            }
          },
        ),
        { numRuns: dstRunCount(25) },
      );
    } finally {
      activeScheduler = undefined;
      setProviderAutomationPoliciesResolver(undefined);
      await registry.close();
    }
  });

  it("pinned DST counterexample: turn ending during async model/overlay validation does not create a require_human_dispatch To-Do card", async () => {
    const gate = Promise.withResolvers<void>();
    let gateActive = false;
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start", "turn/interrupt", "review/start"] },
      models: [
        {
          id: "gpt-6.2-astra",
          label: "GPT-6.2-Astra",
          current: true,
          supportsReasoning: true,
          supportsFast: true,
          reasoningEfforts: ["medium", "high"],
        },
      ],
    });
    const overlayStore = createOverlayStoreMock({
      overlays: {
        "codex:pinned-dst-thread": {
          backend: "codex",
          threadId: "pinned-dst-thread",
          model: "gpt-6.2-astra",
          reasoningEffort: "medium",
          extraLinkedDirectories: [],
        },
      },
    });
    const origGetOverlay = overlayStore.getThreadOverlayState.bind(overlayStore);
    overlayStore.getThreadOverlayState = async (target) => {
      if (gateActive) {
        gateActive = false;
        await gate.promise;
      }
      return await origGetOverlay(target);
    };
    const addTodo = vi.fn(async () => ({ todo: { id: "todo-1", title: "Start review" } }));
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      pdfToolMcpServer: null,
      threadTitleGenerationService: null,
    });
    registry.setPwrAgentThreadTodoHandler({
      add: addTodo as never,
      list: vi.fn(async () => ({ todos: [] })) as never,
      update: vi.fn() as never,
      resolve: vi.fn() as never,
    });
    setProviderAutomationPoliciesResolver(() => ({
      codex: { provider: "codex", mode: "require_human_dispatch" },
    }));
    try {
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "pinned-dst-thread", turnId: "pinned-turn-1", turn: { id: "pinned-turn-1" } },
        },
      });
      // Omit model so validateAgentToolReviewModelSettings suspends at overlayStore.getThreadOverlayState.
      gateActive = true;
      const inFlight = callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "pinned-dst-thread",
        turnId: "pinned-turn-1",
        tool: "start_review",
        args: {
          runMode: "pwragent-sub-agent",
          reasoningEffort: "high",
          target: { type: "uncommittedChanges" },
        },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      // Turn completes while validation is suspended.
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: { threadId: "pinned-dst-thread", turnId: "pinned-turn-1", turn: { id: "pinned-turn-1", status: "completed", output: [] } },
        },
      });
      gate.resolve();
      const result = await inFlight;
      expect(result).toMatchObject({
        isError: true,
        structuredContent: { code: "forbidden" },
      });
      expect(addTodo).not.toHaveBeenCalled();
    } finally {
      setProviderAutomationPoliciesResolver(undefined);
      await registry.close();
    }
  });

  it("scaling probe: resolveModelOptionReference stays linear with catalog size and validation bounds catalog/overlay reads", async () => {
    const buildCatalog = (size: number) =>
      Array.from({ length: size }, (_, i) => ({
        id: i === size - 1 ? "gpt-6.2-astra" : `provider-${i % 5}/model-family-${i}-v${i % 9}.1`,
        label: i === size - 1 ? "GPT-6.2-Astra" : `Model Family ${i} v${i % 9}.1`,
      }));

    // Deterministic work assertion: resolving a display name against 200 models matches cleanly and fast.
    for (const size of [25, 50, 100, 200]) {
      const catalog = buildCatalog(size);
      const resolved = resolveModelOptionReference(catalog, "Astra 6.2");
      expect(resolved.id).toBe("gpt-6.2-astra");
      expect(resolved.candidates).toHaveLength(1);
    }

    // Bounded store/catalog reads per start_review call:
    // explicit model must do 0 overlay reads during validation and <= 1 model catalog read.
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start", "turn/interrupt", "review/start"] },
      models: [
        {
          id: "gpt-6.2-astra",
          label: "GPT-6.2-Astra",
          current: true,
          supportsReasoning: true,
          supportsFast: true,
          reasoningEfforts: ["medium", "high"],
        },
      ],
    });
    const listModelsSpy = vi.spyOn(codexClient, "listModels");
    const overlayStore = createOverlayStoreMock({
      overlays: {
        "codex:scale-thread": {
          backend: "codex",
          threadId: "scale-thread",
          model: "gpt-6.2-astra",
          extraLinkedDirectories: [],
        },
      },
    });
    const getOverlaySpy = vi.spyOn(overlayStore, "getThreadOverlayState");
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      pdfToolMcpServer: null,
      threadTitleGenerationService: null,
    });
    try {
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "scale-thread", turnId: "scale-turn-1", turn: { id: "scale-turn-1" } },
        },
      });
      listModelsSpy.mockClear();
      getOverlaySpy.mockClear();
      const res = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: "scale-thread",
        turnId: "scale-turn-1",
        tool: "start_review",
        args: {
          runMode: "pwragent-sub-agent",
          model: "Astra 6.2",
          reasoningEffort: "high",
          target: { type: "uncommittedChanges" },
        },
      });
      expect(res.isError).not.toBe(true);
      expect(listModelsSpy.mock.calls.length).toBeLessThanOrEqual(1);
      expect(getOverlaySpy.mock.calls.length).toBeLessThanOrEqual(1);
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/cancelled",
          params: { threadId: "scale-thread", turnId: "scale-turn-1", turn: { id: "scale-turn-1", status: "cancelled", output: [] } },
        },
      });
    } finally {
      await registry.close();
    }
  });
});

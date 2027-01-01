/**
 * Short live one-shot eval for the `start_review` agent tool.
 *
 * Boots headless PwrAgent owner services in a temporary isolated PWRAGENT_HOME
 * against a throwaway Git repo (outside ~/.codex and ~/.pwragent) and drives
 * real authenticated agents (Codex / Claude) in Default Access to verify:
 *   1. The agent discovers `start_review` on its own.
 *   2. The agent one-shots the call (1 call, 0 failures, 0 permission prompts).
 *   3. The scheduled review launches with the exact requested options
 *      (runMode, canonical model, reasoningEffort, afterReview, target).
 *   4. A project instruction that requires a review is request enough, and
 *      without one the agent starts no review.
 *
 * Not run in CI: uses real authenticated model subscriptions.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import type {
  AgentEvent,
  StartReviewRequest,
} from "@pwragent/shared/contracts/agent";
import type {
  AppServerBackendKind,
  AppServerPendingRequestNotification,
} from "@pwragent/shared/contracts/normalized-app-server";
import { buildPendingRequestResponse } from "@pwragent/shared/pending-request-response";
import { initializeMainLogger } from "@pwragent/desktop-main/log";
import {
  ensureNamedProfileExists,
  resolveActiveProfileDir,
  resolveActiveProfileName,
} from "@pwragent/desktop-main/profile";
import {
  disposeAppState,
  isAppStateInitialized,
} from "@pwragent/desktop-main/storage/desktop-state-lifecycle";
import { issueProviderDiscoveryPermit } from "@pwragent/desktop-main/settings/provider-discovery-permit";
import { createHeadlessOwnerHostServices } from "@pwragent/desktop-main/headless/owner-host-services";
import {
  disposeOwnerServices,
  disposeOwnerServicesSync,
  prepareOwnerShutdown,
  startOwnerServices,
} from "@pwragent/desktop-main/owner-services";
import { createEvalRuntimePolicy } from "../shared/runtime-policy";
import { registryModules } from "@pwragent/desktop-main/app-server/backend-registry-wiring";
import {
  START_REVIEW_EVAL_CASES,
  gradeStartReviewObservation,
  type ObservedStartReviewCall,
  type StartReviewEvalCase,
  type StartReviewEvalObservation,
} from "./grader";

function createFixtureRepo(workspaceDir: string, instructions?: string): void {
  fs.mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", workspaceDir]);
  execFileSync("git", ["-C", workspaceDir, "config", "user.name", "Eval Fixture"]);
  execFileSync("git", ["-C", workspaceDir, "config", "user.email", "eval@example.com"]);
  fs.writeFileSync(
    path.join(workspaceDir, "src", "calc.ts"),
    "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    "utf8",
  );
  if (instructions) {
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      fs.writeFileSync(path.join(workspaceDir, name), instructions, "utf8");
    }
  }
  execFileSync("git", ["-C", workspaceDir, "add", "."]);
  execFileSync("git", ["-C", workspaceDir, "commit", "-q", "-m", "Initial commit"]);
  // Leave a small uncommitted change so both uncommittedChanges and baseBranch reviews have work.
  fs.writeFileSync(
    path.join(workspaceDir, "src", "calc.ts"),
    "export function add(a: number, b: number): number {\n  return a - b;\n}\n",
    "utf8",
  );
}

async function runCase(params: {
  evalCase: StartReviewEvalCase;
  workspaceDir: string;
  pwragentHome: string;
  runtimeRoot: string;
  timeoutMs: number;
  codexModel?: string;
}): Promise<{
  evalCase: StartReviewEvalCase;
  observation: StartReviewEvalObservation;
  elapsedMs: number;
  passed: boolean;
  oneShot: boolean;
  reasons: string[];
}> {
  const { evalCase, workspaceDir, pwragentHome, runtimeRoot, timeoutMs } = params;
  const startedAt = Date.now();
  process.env.PWRAGENT_HOME = pwragentHome;
  process.env.PWRAGENT_PROFILE = "default";
  fs.mkdirSync(pwragentHome, { recursive: true, mode: 0o700 });
  ensureNamedProfileExists("default");
  const profileDirectory = resolveActiveProfileDir();
  fs.writeFileSync(
    path.join(profileDirectory, "config.toml"),
    [
      "[general]",
      "onboarding_completed = true",
      "",
      "[acp_agents.antigravity]",
      "enabled = false",
      "",
      "[acp_agents.gemini]",
      "enabled = false",
      "",
      "[acp_agents.grok]",
      "enabled = false",
      "",
      "[acp_agents.kimi]",
      "enabled = false",
      "",
      "[acp_agents.qwen]",
      "enabled = false",
      "",
    ].join("\n"),
    "utf8",
  );

  const logDirectory = path.join(profileDirectory, "logs");
  fs.mkdirSync(logDirectory, { recursive: true, mode: 0o700 });
  initializeMainLogger({
    profileName: resolveActiveProfileName(),
    logDirectory,
    appName: "PwrAgent StartReview Eval",
    consoleEnabled: false,
  });

  const runtimePolicy = createEvalRuntimePolicy({
    // Without a reviewer in the request, a Claude thread's review runs on Codex.
    enabledBackends: evalCase.instructions ? [...new Set([evalCase.backend, "codex" as const])] : [evalCase.backend],
    codexOpenAiProviderEnabled: evalCase.backend === "codex" || evalCase.instructions !== undefined,
    approvals: "ask",
    memberRole: "full",
    executionModes: ["default"],
    sandboxByMode: { default: "workspace-write" },
  });

  const host = createHeadlessOwnerHostServices({
    runtime: {
      version: "1.5.0-start-review-eval",
      isPackaged: false,
      appRoot: runtimeRoot,
      resourcesPath: path.join(runtimeRoot, "resources"),
    },
    profileDirectory,
    runtimePolicy,
    onQuit: () => {},
  });

  const services = await startOwnerServices(host, {
    bootMode: "active-profile",
    startedAt: Date.now(),
  });
  services.prewarm(issueProviderDiscoveryPermit("startup"));
  const registry = services.registry;

  const calls: ObservedStartReviewCall[] = [];
  const approvalPrompts: Array<{ method: string; toolName?: string }> = [];
  let startedRequest: StartReviewRequest | undefined;
  let reviewStarted = false;
  let startError: string | undefined;
  let startedReviewHandle: { backend: AppServerBackendKind; threadId: string; turnId: string } | undefined;

  const reviewStartedWait = Promise.withResolvers<void>();
  const parentTurnDone = Promise.withResolvers<{
    status: "completed" | "failed" | "cancelled";
    error?: string;
  }>();

  const modules = registryModules(registry);
  const managedReview = modules.managedReviewService;
  const origStartReviewFromAgentTool = managedReview.startReviewFromAgentTool.bind(managedReview);
  managedReview.startReviewFromAgentTool = async (request) => {
    const response = await origStartReviewFromAgentTool(request);
    calls.push({ args: request.args, response });
    return response;
  };
  const origStartReview = managedReview.startReview.bind(managedReview);
  managedReview.startReview = async (request, ...rest) => {
    startedRequest = request;
    try {
      const response = await origStartReview(request, ...rest);
      reviewStarted = true;
      startedReviewHandle = {
        backend: request.reviewBackend ?? request.backend,
        threadId: response.reviewThreadId || response.threadId,
        turnId: response.turnId,
      };
      reviewStartedWait.resolve();
      return response;
    } catch (error) {
      startError = error instanceof Error ? error.message : String(error);
      reviewStartedWait.resolve();
      throw error;
    }
  };

  let parentThreadId: string | undefined;
  let parentTurnId: string | undefined;
  const approvalMethods = new Set([
    "item/commandExecution/requestApproval",
    "item/fileChange/requestApproval",
    "item/permissions/requestApproval",
    "item/tool/requestUserInput",
  ]);
  const handledApprovals = new Set<string>();
  const unsubscribe = registry.onEvent((event: AgentEvent) => {
    const { method } = event.notification;
    const p = event.notification.params as Record<string, unknown>;
    const threadId = typeof p.threadId === "string" ? p.threadId : undefined;
    if (approvalMethods.has(method) && threadId && threadId === parentThreadId) {
      const requestId = typeof p.requestId === "string" ? p.requestId : "";
      if (requestId && !handledApprovals.has(requestId)) {
        handledApprovals.add(requestId);
        approvalPrompts.push({
          method,
          ...(typeof p.toolName === "string" ? { toolName: p.toolName } : {}),
        });
        const decision = method === "item/permissions/requestApproval"
          ? { permissions: {}, scope: "turn" }
          : buildPendingRequestResponse(
              event.notification as AppServerPendingRequestNotification,
              "decline",
            );
        void registry.submitServerRequest({
          backend: event.backend,
          threadId,
          requestId,
          ...(typeof p.turnId === "string" ? { turnId: p.turnId } : {}),
          response: decision,
        }).catch(() => undefined);
      }
      return;
    }
    if (event.backend !== evalCase.backend || threadId !== parentThreadId) return;
    const turn = p.turn as { id?: string; status?: string; error?: { message?: string } } | undefined;
    const eventTurnId = typeof p.turnId === "string" ? p.turnId : turn?.id;
    if (!parentTurnId || eventTurnId !== parentTurnId) return;
    if (method === "turn/failed" || (method === "turn/completed" && turn?.status === "failed")) {
      parentTurnDone.resolve({ status: "failed", error: turn?.error?.message ?? "turn failed" });
    } else if (
      method === "turn/cancelled"
      || (method === "turn/completed" && (turn?.status === "cancelled" || turn?.status === "interrupted"))
    ) {
      parentTurnDone.resolve({ status: "cancelled" });
    } else if (method === "turn/completed") {
      parentTurnDone.resolve({ status: "completed" });
    }
  });

  try {
    // Wait for backend readiness & model catalog discovery.
    const readyDeadline = Date.now() + 60_000;
    let readyModel: string | undefined;
    for (;;) {
      const { backends } = await registry.listBackends({
        includeUnavailable: true,
        ...(evalCase.backend === "claude" ? { refreshModels: "claude" } : {}),
      }, issueProviderDiscoveryPermit("settings-user-action"));
      const entry = backends.find((b) => b.kind === evalCase.backend);
      if (entry?.available) {
        if (evalCase.backend === "codex") {
          const models = entry.launchpadOptions?.models ?? [];
          if (models.length > 0) {
            readyModel = params.codexModel
              ?? models.find((m) => m.id === "gpt-6.1-terra")?.id
              ?? models.find((m) => m.current)?.id
              ?? models[0]?.id;
            break;
          }
        } else {
          break;
        }
      }
      if (Date.now() > readyDeadline) {
        throw new Error(`Timed out waiting for backend ${evalCase.backend} to become available.`);
      }
      await new Promise((r) => setTimeout(r, 1_000));
    }

    const thread = await registry.startThread({
      backend: evalCase.backend,
      cwd: workspaceDir,
      executionMode: "default",
      ...(readyModel ? { model: readyModel } : {}),
      ...(evalCase.backend === "codex" ? { reasoningEffort: "low" } : {}),
      mcpProviderServersEnabled: false,
      mcpConnectionIds: [],
    });
    parentThreadId = thread.threadId;

    const turn = await registry.startTurn({
      backend: evalCase.backend,
      threadId: thread.threadId,
      input: [{ type: "text", text: evalCase.prompt }],
    });
    parentTurnId = turn.turnId;

    const timeout = new Promise<{ status: "timeout"; error: string }>((resolve) => {
      const timer = setTimeout(
        () => resolve({ status: "timeout", error: `Timed out after ${timeoutMs}ms` }),
        timeoutMs,
      );
      timer.unref();
    });
    const turnResult = await Promise.race([parentTurnDone.promise, timeout]);

    // If start_review succeeded, wait briefly for drainPendingReviewStartsForTerminalTurn to launch it.
    if (turnResult.status === "completed" && calls.some((c) => c.response.ok)) {
      await Promise.race([
        reviewStartedWait.promise,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 20_000);
          timer.unref();
        }),
      ]);
      // Stop the spawned review turn immediately once launch is verified so the eval stays short.
      if (startedReviewHandle) {
        await registry.interruptTurn({
          backend: startedReviewHandle.backend,
          threadId: startedReviewHandle.threadId,
          turnId: startedReviewHandle.turnId,
        }).catch(() => undefined);
      }
    }

    const observation: StartReviewEvalObservation = {
      calls,
      startedRequest,
      reviewStarted,
      startError,
      approvalPrompts,
      turnStatus: turnResult.status,
      turnError: turnResult.error,
    };
    const grade = gradeStartReviewObservation(evalCase, observation);
    return {
      evalCase,
      observation,
      elapsedMs: Date.now() - startedAt,
      ...grade,
    };
  } finally {
    unsubscribe();
    prepareOwnerShutdown();
    try {
      await disposeOwnerServices("start-review-eval-complete");
    } catch {
      disposeOwnerServicesSync();
    }
    if (isAppStateInitialized()) {
      try {
        disposeAppState();
      } catch {
        // Best-effort cleanup.
      }
    }
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      cases: { type: "string", default: "all" },
      "workspace-root": { type: "string" },
      "pwragent-root": { type: "string" },
      "runtime-root": { type: "string" },
      "codex-model": { type: "string" },
      "timeout-ms": { type: "string", default: "120000" },
      "keep-temp": { type: "boolean", default: false },
    },
  });

  const requestedCases = values.cases === "all"
    ? START_REVIEW_EVAL_CASES
    : START_REVIEW_EVAL_CASES.filter((c) =>
        values.cases!.split(",").map((s) => s.trim()).includes(c.id),
      );
  if (requestedCases.length === 0) {
    throw new Error(`No matching cases for --cases=${values.cases}`);
  }
  const workspaceRoot = values["workspace-root"]!;
  const pwragentRoot = values["pwragent-root"]!;
  const runtimeRoot = values["runtime-root"]!;
  const timeoutMs = Number(values["timeout-ms"] ?? 120_000);

  const results = [];
  for (const evalCase of requestedCases) {
    const workspaceDir = path.join(workspaceRoot, evalCase.id);
    const pwragentHome = path.join(pwragentRoot, evalCase.id);
    createFixtureRepo(workspaceDir, evalCase.instructions);
    console.log(`\n[eval:start-review] Running ${evalCase.id}: ${evalCase.label}`);
    const result = await runCase({
      evalCase,
      workspaceDir,
      pwragentHome,
      runtimeRoot,
      timeoutMs,
      codexModel: values["codex-model"],
    });
    results.push(result);
    const statusLabel = result.passed ? "PASS" : "FAIL";
    console.log(
      `[eval:start-review] ${statusLabel} ${evalCase.id} (${(result.elapsedMs / 1000).toFixed(1)}s, calls=${result.observation.calls.length}, oneShot=${result.oneShot}, approvals=${result.observation.approvalPrompts.length})`,
    );
    if (result.observation.startedRequest) {
      const r = result.observation.startedRequest;
      console.log(
        `  scheduled: runMode=${r.runMode ?? "(default)"} reviewBackend=${r.reviewBackend ?? "(default)"} model=${r.model ?? "(default)"} effort=${r.reasoningEffort ?? "(default)"} afterReview=${r.afterReview ?? "(wait)"} target=${JSON.stringify(r.target)}`,
      );
    }
    if (!result.passed) {
      for (const reason of result.reasons) {
        console.log(`  reason: ${reason}`);
      }
    }
  }

  const passedCount = results.filter((r) => r.passed).length;
  console.log(`\n[eval:start-review] Summary: ${passedCount}/${results.length} passed.`);
  if (passedCount !== results.length) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

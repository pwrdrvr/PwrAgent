import path from "node:path";
import { withAcpReplayReadScope } from "../diagnostics/acp-replay-diagnostics";
import {
  THREAD_HANDOFF_STOP_NOW_EVENT,
  type ContinuationHandoffBackend,
} from "@pwragent/federation/thread-instance-handoff-service";
import type {
  AppServerBackendKind,
  AppServerThreadReplay,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { SetThreadSettledRequest, SetThreadSettledResponse } from "@pwragent/shared/contracts/thread-settle";
import {
  buildMovedThreadLockNote,
  distillThreadTranscript,
  looksLikeThreadHandoffSummary,
  THREAD_HANDOFF_SUMMARY_PROMPT,
  THREAD_HANDOFF_WRAP_UP_STEER_TEXT,
} from "@pwragent/shared/thread-handoff-continuation";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { latestRequestedTurnId } from "../app-server/causal-messaging-context";
import { HANDOFF_ORIGIN } from "../app-server/host-notice-steer-origins";
import { buildWorktreeLinkedDirectory } from "../app-server/linked-directory-identity";

/** How long a running turn gets to wrap up, or end, before it is stopped. */
export const HANDOFF_WRAP_UP_GRACE_MS = 120_000;
/** How long the source agent gets to write its summary. */
export const HANDOFF_SUMMARY_TIMEOUT_MS = 180_000;
/** How long a stopped turn gets to unregister. */
const HANDOFF_STOP_GRACE_MS = 15_000;
/** Pause between checks when a wait ends while a queued turn takes its place. */
const HANDOFF_IDLE_POLL_MS = 250;

export type ContinuationHandoffRegistry = Pick<DesktopBackendRegistry,
  | "withThreadHandoff" | "resolveHandoffSourceCwd" | "readThread" | "getCachedThreadSummary"
  | "getActiveTurnForThread" | "steerTurn" | "interruptTurn" | "startTurn" | "waitForThreadTurnsToEnd"
  | "continuationMessageOrigin" | "registeredWorkContext" | "isThreadTurnOccupied" | "listBackends" | "startThread" | "renameThread" | "setThreadLock">;

export function handoffBackendLabel(backend: AppServerBackendKind): string {
  if (backend === "codex") return "Codex";
  if (backend === "claude") return "Claude";
  const id = backend.replace(/^acp:/, "");
  return id ? `${id.charAt(0).toUpperCase()}${id.slice(1)}` : backend;
}

function abortError(): Error {
  const error = new Error("The handoff was cancelled.");
  error.name = "AbortError";
  return error;
}

/**
 * The desktop's side of a continuation handoff. Every backend works the same
 * way: the source is read through `readThread` and summarized by its own
 * agent or condensed from the transcript; the receiver starts a fresh thread.
 * Nothing provider-owned is read or written.
 */
export function createContinuationHandoffBackend(deps: {
  registry: () => ContinuationHandoffRegistry;
  settle: (request: SetThreadSettledRequest) => Promise<SetThreadSettledResponse>;
  historyDigest: (replay: AppServerThreadReplay) => string;
  /** Throws when an agent-initiated handoff may not start this backend here. */
  assertAutomationAllowed?: (backend: AppServerBackendKind) => void;
  log?: { warn?: (message: string, meta?: Record<string, unknown>) => void };
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  wrapUpGraceMs?: number;
  summaryTimeoutMs?: number;
}): ContinuationHandoffBackend {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const wrapUpGraceMs = deps.wrapUpGraceMs ?? HANDOFF_WRAP_UP_GRACE_MS;
  const summaryTimeoutMs = deps.summaryTimeoutMs ?? HANDOFF_SUMMARY_TIMEOUT_MS;

  const readReplay = async (backend: AppServerBackendKind, threadId: string) =>
    (await withAcpReplayReadScope(
      { caller: "federation-handoff", resource: "data" },
      () => deps.registry().readThread({ backend, threadId }),
      { overrideCaller: true },
    )).replay;
  const lastAssistant = (replay: AppServerThreadReplay) =>
    replay.messages.findLast((message) => message.role === "assistant");

  /**
   * True once the thread is idle; false at the deadline or on Stop Now.
   * Reacts immediately to abort and Stop Now.
   */
  async function waitIdle(
    thread: { backend: AppServerBackendKind; threadId: string },
    deadline: number,
    signal?: AbortSignal,
    stopNow?: EventTarget,
    isStopped?: () => boolean,
  ): Promise<boolean> {
    const registry = deps.registry();
    for (;;) {
      if (signal?.aborted) throw abortError();
      if (isStopped?.()) return false;
      if (!registry.isThreadTurnOccupied(thread)) return true;
      const remaining = deadline - now();
      if (remaining <= 0) return false;
      const waitPromise = registry.waitForThreadTurnsToEnd(thread, Math.min(remaining, 5_000));
      let waited: Awaited<typeof waitPromise> | "stopped";
      if (signal || stopNow) {
        let onAbort: (() => void) | undefined;
        let onStop: (() => void) | undefined;
        try {
          const racers: Promise<Awaited<typeof waitPromise> | "stopped">[] = [waitPromise];
          if (signal) {
            racers.push(new Promise<never>((_resolve, reject) => {
              onAbort = () => reject(abortError());
              if (signal.aborted) onAbort();
              else signal.addEventListener("abort", onAbort, { once: true });
            }));
          }
          if (stopNow) {
            racers.push(new Promise<"stopped">((resolve) => {
              onStop = () => resolve("stopped");
              if (isStopped?.()) onStop();
              else stopNow.addEventListener(THREAD_HANDOFF_STOP_NOW_EVENT, onStop, { once: true });
            }));
          }
          waited = await Promise.race(racers);
        } finally {
          if (onAbort && signal) signal.removeEventListener("abort", onAbort);
          if (onStop && stopNow) stopNow.removeEventListener(THREAD_HANDOFF_STOP_NOW_EVENT, onStop);
        }
      } else {
        waited = await waitPromise;
      }
      if (signal?.aborted) throw abortError();
      if (waited === "stopped" || isStopped?.()) return false;
      if (waited === "ended" && registry.isThreadTurnOccupied(thread)) await sleep(HANDOFF_IDLE_POLL_MS);
    }
  }

  async function stop(
    thread: { backend: AppServerBackendKind; threadId: string },
    signal?: AbortSignal,
  ): Promise<void> {
    const registry = deps.registry();
    const active = registry.getActiveTurnForThread(thread);
    if (active) await registry.interruptTurn(active).catch(() => undefined);
    if (signal?.aborted) return;
    await waitIdle(thread, now() + HANDOFF_STOP_GRACE_MS, signal);
  }

  /** The newest assistant message, when it is not the one seen before. */
  async function newReply(backend: AppServerBackendKind, threadId: string, before: string | undefined): Promise<string | undefined> {
    const last = lastAssistant(await readReplay(backend, threadId));
    return last && last.id !== before && last.text.trim() ? last.text : undefined;
  }

  return {
    withThreadHandoff: async (backend, threadId, work) =>
      await deps.registry().withThreadHandoff(threadId, work, backend),

    async readHandoffSource(backend, threadId) {
      const registry = deps.registry();
      const [replay, cwd] = await Promise.all([
        readReplay(backend, threadId),
        registry.resolveHandoffSourceCwd(backend, threadId),
      ]);
      const title = registry.getCachedThreadSummary({ backend, threadId })?.title?.trim();
      const requestedBy = await registry.registeredWorkContext({ backend, threadId, turnId: latestRequestedTurnId(replay.entries) });
      return {
        ...(Object.keys(requestedBy).length ? { requestedBy } : {}),
        ...(cwd ? { cwd } : {}),
        ...(title ? { title } : {}),
        historyDigest: deps.historyDigest(replay),
        backendLabel: handoffBackendLabel(backend),
      };
    },

    async summarize({ backend, threadId, handoffId, mode, runningPolicy, signal, onState, stopNow }) {
      if (signal?.aborted) throw abortError();
      const registry = deps.registry();
      const thread = { backend, threadId };
      const warnings: string[] = [];
      let summary: string | undefined;
      // Stop Now: wake any active wait, stop the turn (bounded by HANDOFF_STOP_GRACE_MS),
      // and proceed with a transcript digest.
      let stopRequested = false;
      const isStopped = () => stopRequested;
      const onStopNow = (): void => {
        stopRequested = true;
      };
      stopNow?.addEventListener(THREAD_HANDOFF_STOP_NOW_EVENT, onStopNow);
      try {
        const active = registry.getActiveTurnForThread(thread);
        if (active || registry.isThreadTurnOccupied(thread)) {
          const before = lastAssistant(await readReplay(backend, threadId))?.id;
          if (signal?.aborted) throw abortError();
          const canSteer = Boolean(active) && (backend === "codex" || backend === "claude");
          const policy = runningPolicy === "wrap_up" && !canSteer ? "wait" : runningPolicy;
          let steered = false;
          if (policy === "stop") {
            onState("wait");
            await stop(thread, signal);
            if (signal?.aborted) throw abortError();
          } else {
            onState(policy === "wrap_up" ? "wrap_up" : "wait");
            if (policy === "wrap_up" && active && !stopRequested) {
              steered = await registry.steerTurn({
                backend, threadId, expectedTurnId: active.turnId,
                requestId: `handoff:${handoffId}:wrap-up`,
                input: [{ type: "text", text: THREAD_HANDOFF_WRAP_UP_STEER_TEXT }],
              }, HANDOFF_ORIGIN).then(() => true, (error: unknown) => {
                deps.log?.warn?.("handoff wrap-up steer refused", { backend, threadId, error: String(error) });
                return false;
              });
            }
            // An operator's explicit Wait has no deadline: it ends with the turn, or on Stop Now.
            // A wrap-up that falls back to waiting (e.g. an unsteerable ACP backend) stays bounded.
            const deadline = stopNow && runningPolicy === "wait" ? Number.POSITIVE_INFINITY : now() + wrapUpGraceMs;
            if (!(await waitIdle(thread, deadline, signal, stopNow, isStopped))) {
              await stop(thread, signal);
              if (signal?.aborted) throw abortError();
              if (!stopRequested) {
                warnings.push("The running turn was stopped after 2 minutes so the thread could move.");
              }
            } else if (steered && mode === "agent" && !stopRequested) {
              const candidate = await newReply(backend, threadId, before);
              if (signal?.aborted) throw abortError();
              // A steer can race with the running turn ending normally; only skip the
              // summary turn when the reply actually wrote the requested summary sections.
              if (candidate && looksLikeThreadHandoffSummary(candidate)) summary = candidate;
            }
          }
        }
        if (signal?.aborted) throw abortError();
        if (!summary && mode === "agent" && !stopRequested) {
          onState("agent");
          const replay = await readReplay(backend, threadId);
          const before = lastAssistant(replay)?.id;
          if (signal?.aborted) throw abortError();
          if (!stopRequested) {
            try {
              await registry.startTurn({
                backend, threadId,
                input: [{ type: "text", text: THREAD_HANDOFF_SUMMARY_PROMPT }],
                clientUserMessageId: `handoff-summary:${handoffId}`,
                messageOrigin: await registry.continuationMessageOrigin(HANDOFF_ORIGIN, {
                  ...thread, turnId: latestRequestedTurnId(replay.entries),
                }),
              });
              if (await waitIdle(thread, now() + summaryTimeoutMs, signal, stopNow, isStopped)) {
                summary = await newReply(backend, threadId, before);
                if (signal?.aborted) throw abortError();
              } else {
                await stop(thread, signal);
                if (signal?.aborted) throw abortError();
              }
            } catch (error) {
              if (signal?.aborted) {
                await stop(thread, signal);
                throw abortError();
              }
              deps.log?.warn?.("handoff summary turn failed", { backend, threadId, error: String(error) });
            }
          }
          // Stop Now during the summary turn discards whatever it wrote.
          if (stopRequested) summary = undefined;
          else if (!summary) warnings.push("Used a transcript digest: the agent did not finish its summary in time.");
        }
        if (signal?.aborted) throw abortError();
        if (stopRequested) {
          summary = undefined;
          warnings.push("Stopped the running turn and sent a transcript digest.");
        }
        if (summary) return { summary, source: "agent", warnings };
        onState("digest");
        const digestReplay = await readReplay(backend, threadId);
        if (signal?.aborted) throw abortError();
        return { summary: distillThreadTranscript(digestReplay.messages), source: "digest", warnings };
      } finally {
        stopNow?.removeEventListener(THREAD_HANDOFF_STOP_NOW_EVENT, onStopNow);
      }
    },

    async listContinuationBackends() {
      const response = await deps.registry().listBackends({});
      return response.backends.filter((backend) => backend.available).map((backend) => backend.kind);
    },

    async startContinuation(params) {
      if (params.automatedInitiator) deps.assertAutomationAllowed?.(params.backend);
      const registry = deps.registry();
      const warnings: string[] = [];
      const started = await registry.startThread({
        backend: params.backend,
        cwd: params.cwd,
        workMode: "local",
        ...(params.model ? { model: params.model } : {}),
        ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}),
        ...(params.executionMode ? { executionMode: params.executionMode } : {}),
        ...(params.title ? { initialPromptTitle: params.title } : {}),
        ...(params.importedWorktree ? {
          linkedDirectories: buildWorktreeLinkedDirectory({
            label: path.basename(params.importedWorktree.repositoryPath),
            repositoryPath: params.importedWorktree.repositoryPath,
            worktreePath: params.importedWorktree.worktreePath,
          }),
        } : {}),
      });
      const threadId = started.threadId;
      if (params.title) {
        await registry.renameThread({ backend: params.backend, threadId, name: params.title })
          .catch(() => warnings.push("The thread opened; its title could not be restored."));
      }
      try {
        await registry.startTurn({
          backend: params.backend, threadId,
          input: [{ type: "text", text: params.prompt }],
          ...(params.messageOrigin ? { messageOrigin: params.messageOrigin } : {}),
          clientUserMessageId: `handoff:${params.handoffId}`,
          ...(params.executionMode ? { executionMode: params.executionMode } : {}),
          ...(params.model ? { model: params.model } : {}),
          ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}),
        });
      } catch (error) {
        warnings.push(`The thread opened, but its first turn did not start: ${error instanceof Error ? error.message : String(error)}`);
      }
      return { threadId, warnings };
    },

    async lockMovedThread({ backend, threadId, continuation }) {
      await deps.registry().setThreadLock({
        backend, threadId, locked: true,
        note: buildMovedThreadLockNote(continuation.instanceLabel ?? "another machine", continuation.title),
        continuation,
      }, { source: "handoff" });
      try {
        const settled = await deps.settle({ backend, threadId, settled: true });
        if (settled.refusal) {
          deps.log?.warn?.("moved thread was locked but not settled", { backend, threadId, refusal: settled.refusal });
        }
      } catch (error) {
        deps.log?.warn?.("moved thread was locked but settle failed", { backend, threadId, error: String(error) });
      }
    },
  };
}

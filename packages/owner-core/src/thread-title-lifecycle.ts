import { buildThreadIdentityKey, isAcpBackendId } from "@pwragent/shared/contracts/navigation";
import { shortenDerivedThreadTitle } from "@pwragent/shared/thread-titles";
import {
  type AcpBackendId,
  type AppServerBackendKind,
  type AppServerThreadSummary,
  type AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  ThreadNamingLifecycle,
  type ThreadNamingAttempt,
  type ThreadTitleApplication,
} from "./thread-naming-lifecycle";
import type { OwnerThreadIdentity } from "./thread-storage";
import type { ThreadTitleGenerationResult } from "./thread-title-generation-service";

export type ThreadTitleHelperResult = Extract<ThreadTitleGenerationResult, { status: "generated" | "invalid" }>;
export type ThreadTitleLifecycleLogStatus = ThreadTitleGenerationResult["status"] | "applied" | "requesting" | "skipped";
export type ThreadTitleHelperUpdate = OwnerThreadIdentity & {
  existingOnly?: boolean;
  result?: ThreadTitleHelperResult;
  status: "running" | "success" | "failed" | "cancelled";
  reason?: string;
};

/** Provider execution, diagnostics and existing persistence stay in the host. */
export interface ThreadTitleLifecycleHost {
  canGenerateTitle(backend: AppServerBackendKind): boolean;
  generateTitle(params: OwnerThreadIdentity & { userPrompt: string }): Promise<ThreadTitleGenerationResult | undefined>;
  readTitle(identity: OwnerThreadIdentity): Promise<AppServerThreadSummary | undefined>;
  prepareHelper(identity: OwnerThreadIdentity): Promise<void>;
  persistHelper(update: ThreadTitleHelperUpdate): Promise<void>;
  log(status: ThreadTitleLifecycleLogStatus, params: OwnerThreadIdentity & { prompt: string }, reason?: string, details?: {
    eligibility?: boolean;
    thread?: AppServerThreadSummary;
    promptTitle?: boolean;
    generatedTitle?: string;
    cachedTokens?: number | null;
  }): void;
}

/** Process-local title admission and work coordination, independent of a host. */
export class ThreadTitleLifecycle {
  private readonly attempted = new Set<string>();
  private readonly pendingInputs = new Map<string, AppServerTurnInputItem[]>();
  private readonly work = new Set<Promise<void>>();

  constructor(private readonly naming: ThreadNamingLifecycle, private readonly host: ThreadTitleLifecycleHost) {}

  rememberPendingInput(identity: OwnerThreadIdentity, input: AppServerTurnInputItem[]): void {
    this.pendingInputs.set(this.key(identity), input);
  }

  forgetPendingInput(identity: OwnerThreadIdentity): void {
    this.pendingInputs.delete(this.key(identity));
  }

  schedulePending(identity: OwnerThreadIdentity): void {
    const input = this.pendingInputs.get(this.key(identity));
    if (!input) return;
    this.forgetPendingInput(identity);
    void this.schedule({ ...identity, input });
  }

  /**
   * Schedules background title generation and resolves once any immediate ACP
   * prompt-derived placeholder write has settled (before helper inference runs).
   */
  schedule(params: OwnerThreadIdentity & { input: AppServerTurnInputItem[] }): Promise<void> {
    if (!this.host.canGenerateTitle(params.backend)) return Promise.resolve();
    const prompt = extractFirstMeaningfulTextInput(params.input);
    if (!prompt) return Promise.resolve();
    const key = this.key(params);
    if (this.attempted.has(key)) return Promise.resolve();
    this.attempted.add(key);
    const namingAttempt = this.naming.beginTitleGeneration(params);
    let resolvePlaceholder!: () => void;
    const placeholderReady = new Promise<void>((resolve) => {
      resolvePlaceholder = resolve;
    });
    const work = this.generateAndApply({
      ...params,
      prompt,
      namingAttempt,
      onPlaceholderSettled: resolvePlaceholder,
    });
    this.work.add(work);
    // Register cleanup on both outcomes without creating an unobserved rejected
    // finally promise. whenSettled still observes the original work's outcome.
    void work.then(() => this.work.delete(work), () => this.work.delete(work));
    return placeholderReady;
  }

  async whenSettled(): Promise<void> {
    // A successful title event can admit another identity while this batch is
    // settling. Completion means the accepted work is empty, not ten passes.
    while (this.work.size > 0) await Promise.all([...this.work]);
  }

  private key(identity: OwnerThreadIdentity): string {
    return buildThreadIdentityKey(identity.backend, identity.threadId);
  }

  private async generateAndApply(params: {
    namingAttempt: ThreadNamingAttempt;
    backend: AppServerBackendKind;
    threadId: string;
    prompt: string;
    onPlaceholderSettled: () => void;
  }): Promise<void> {
    let generatedResult: Extract<ThreadTitleGenerationResult, { status: "generated" }> | undefined;
    try {
      const currentThread = await this.host.readTitle(params);
      if (!this.naming.isEligible(params, currentThread, params.prompt)) {
        this.host.log(
          "skipped",
          params,
          "current_title_not_eligible",
          { eligibility: true, thread: currentThread }
        );
        await this.host.persistHelper({
          existingOnly: true,
          backend: params.backend,
          threadId: params.threadId,
          status: "cancelled",
          reason: "Current title is no longer eligible.",
        });
        return;
      }

      if (isAcpBackendId(params.backend)) {
        // Apply the shortened prompt immediately so ACP threads never sit on a
        // generic fallback while the naming helper runs or if it fails/throws.
        // Keeping `promptPlaceholder: true` lets a provider topic update or
        // the naming helper replace it once ready.
        if (currentThread?.titleSource !== "explicit") {
          const placeholder = await this.applyPromptDerivedTitle({
            backend: params.backend,
            threadId: params.threadId,
            prompt: params.prompt,
            namingAttempt: params.namingAttempt,
            currentThread,
          });
          if (!placeholder.applied) {
            this.host.log(
              "skipped",
              params,
              placeholder.reason === "superseded" ? "stale_generation" : "latest_title_not_eligible",
              { eligibility: true, thread: placeholder.thread },
            );
            await this.host.persistHelper({
              existingOnly: true,
              backend: params.backend,
              threadId: params.threadId,
              status: "cancelled",
              reason: placeholder.thread
                ? buildLateTitleCancellationReason(params.backend, placeholder.thread)
                : "The thread was renamed before title application.",
            });
            return;
          }
        }
        params.onPlaceholderSettled();
        // Claude and Antigravity publish their own titles via session_info_update.
        // Leave the prompt placeholder eligible for that update without opening
        // a second coding session just to name the first.
        if (params.backend === "acp:claude" || params.backend === "acp:antigravity") {
          return;
        }
      } else {
        params.onPlaceholderSettled();
      }

      if (params.backend === "codex" || isAcpBackendId(params.backend)) {
        await this.host.prepareHelper(params);
      }
      this.host.log("requesting", params, undefined, {
        promptTitle: true,
      });
      const result = await this.host.generateTitle({
        backend: params.backend,
        threadId: params.threadId,
        userPrompt: params.prompt,
      });
      if (!result || result.status !== "generated") {
        this.host.log(
          result?.status ?? "unavailable",
          params,
          result?.reason ?? "title_generation_unavailable"
        );
        await this.host.persistHelper({
          existingOnly: true,
          backend: params.backend,
          threadId: params.threadId,
          ...(result?.status === "invalid" ? { result } : {}),
          status: "failed",
          reason: result?.reason ?? "title_generation_unavailable",
        });
        return;
      }
      generatedResult = result;
      this.host.log("generated", params, undefined, {
        generatedTitle: result.title,
        cachedTokens: result.cachedTokens ?? null,
      });

      const application = await this.naming.applyGeneratedTitle({
        attempt: params.namingAttempt,
        prompt: params.prompt,
        title: result.title,
      });
      if (!application.applied) {
        this.host.log("skipped", params,
          application.reason === "superseded" ? "stale_generation" : "latest_title_not_eligible",
          { eligibility: true, thread: application.thread });
        await this.host.persistHelper({
          existingOnly: true,
          backend: params.backend,
          threadId: params.threadId,
          result,
          status: "success",
          reason: application.thread
            ? buildLateTitleCancellationReason(params.backend, application.thread)
            : "The thread was renamed before title application.",
        });
        return;
      }
      await this.host.persistHelper({
        backend: params.backend,
        threadId: params.threadId,
        result,
        status: "success",
      });
      this.host.log("applied", params, undefined, {
        generatedTitle: result.title,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (generatedResult) {
        await this.host.persistHelper({
          backend: params.backend,
          threadId: params.threadId,
          result: generatedResult,
          status: "failed",
          reason,
        });
      } else {
        await this.host.persistHelper({
          existingOnly: true,
          backend: params.backend,
          threadId: params.threadId,
          status: "failed",
          reason,
        });
      }
      this.host.log(
        "failed",
        params,
        reason
      );
    } finally {
      params.onPlaceholderSettled();
      this.naming.finishTitleGeneration(params.namingAttempt);
    }
  }

  private async applyPromptDerivedTitle(params: {
    backend: AcpBackendId;
    threadId: string;
    prompt: string;
    namingAttempt: ThreadNamingAttempt;
    currentThread?: AppServerThreadSummary;
  }): Promise<ThreadTitleApplication> {
    const title = shortenDerivedThreadTitle(params.prompt);
    if (!title) return { applied: true };
    if (
      params.currentThread?.title === title
      && params.currentThread.titleSource === "derived"
    ) {
      return { applied: true };
    }
    const applied = await this.naming.applyGeneratedTitle({
      attempt: params.namingAttempt,
      prompt: params.prompt,
      title,
      titleSource: "derived",
      promptPlaceholder: true,
    });
    if (applied.applied) this.host.log("applied", params, "prompt_derived_fallback", {
      generatedTitle: title,
    });
    return applied;
  }
}

export function extractFirstMeaningfulTextInput(input: AppServerTurnInputItem[]): string | undefined {
  const text = input
    .filter((item): item is Extract<AppServerTurnInputItem, { type: "text" }> => item.type === "text")
    .map((item) => item.text.trim())
    .filter(Boolean)
    .join("\n");
  return text || undefined;
}

function buildLateTitleCancellationReason(
  backend: AppServerBackendKind,
  thread: AppServerThreadSummary,
): string {
  if (thread.titleSource === "explicit") {
    return `The thread was explicitly renamed first: ${thread.title}.`;
  }
  if (isAcpBackendId(backend)) {
    return `ACP provided a durable title first: ${thread.title}.`;
  }
  return `A newer thread title was already present: ${thread.title}.`;
}

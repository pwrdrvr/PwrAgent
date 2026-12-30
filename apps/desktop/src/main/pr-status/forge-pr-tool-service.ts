import {
  forgeMergeMethods,
  settleMergeMethod,
  type ThreadTodoMergeMethod,
} from "@pwragent/shared/contracts/thread-todos";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { ForgeReadError, repositoryKey, type ForgeReadArgs, type ForgeRepository } from "./forge-tool-contract";
import { repositoryFromPr, resolveForgeRepositories, type ForgeReadScope } from "./forge-read-service";
import type { ForgePrToolContext } from "./forge-pr-tool-shared";
import type { ForgePrToolArgs, ForgePrToolOperation } from "./forge-pr-tool-contract";
import { readLiveStackCatalogs } from "../stacks/stack-reader";

export type ForgePrToolScope = Pick<ForgeReadScope, "remotes" | "attached" | "branch"> & {
  directories: string[];
  privateRoots: readonly string[];
  expectedReviewUrl?: string;
};

/** Owner-local evidence for one selected page. Never accepted from a tool or the wire. */
export type AttachedReviewOperation = "get_pull_request" | "list_issue_comments" | "list_pull_request_reviews"
  | "list_pull_request_review_threads" | "get_pull_request_diff";
export type AttachedReviewRead = { backend: AppServerBackendKind; threadId: string; attachment: PrSummary } & (
  | { operation: AttachedReviewOperation; args: ForgePrToolArgs }
  | { operation: "get_commit_checks"; args: ForgeReadArgs }
);
export type AttachedReviewHandler = (request: AttachedReviewRead, signal: AbortSignal) => Promise<unknown>;

/** What a call acts on, settled before the operator is asked. */
export type ForgePrToolPreparedCall = {
  repository: ForgeRepository;
  args: ForgePrToolArgs;
  /**
   * A merge's choices: `args.method` is the one it runs with, and `offered`
   * holds every method the forge accepts, so the approval can offer the rest.
   */
  mergeMethods?: { offered: ThreadTodoMergeMethod[] };
  /**
   * The base branch requires a merge queue (GitHub) or merge train (GitLab):
   * the merge enqueues, with the queue's own method, so no method is offered.
   */
  mergeQueue?: { kind: "merge_queue" | "merge_train"; baseRef?: string };
};

type ProviderClient = {
  execute(operation: ForgePrToolOperation, args: ForgePrToolArgs, ctx: ForgePrToolContext): Promise<unknown>;
  /** Whether a branch exists on the forge. Undefined when that cannot be told. */
  headBranchExists?(repository: ForgeRepository, head: string, signal?: AbortSignal): Promise<boolean | undefined>;
  /** Whether a merge of this PR goes through a merge queue or train. */
  mergeQueueRequirement?(repository: ForgeRepository, number: number, signal?: AbortSignal): Promise<{ kind: "merge_queue" | "merge_train"; baseRef?: string } | undefined>;
};

/** Picks the one GitHub or GitLab repository a call acts in, then runs it with that provider's client. */
export class ForgePrToolService {
  constructor(private readonly options: {
    enabled: (provider: ForgeRepository["provider"]) => boolean;
    clients: Record<ForgeRepository["provider"], ProviderClient>;
    defaultMergeMethod: ForgePrToolContext["defaultMergeMethod"];
    assertCanMerge?: ForgePrToolContext["assertCanMerge"];
    prepareCreate?: ForgePrToolContext["prepareCreate"];
  }) {}

  /** The repository a call would act in. Used before an approval prompt, so the card can name it. */
  resolveRepository(args: Pick<ForgePrToolArgs, "repository">, scope: ForgePrToolScope): ForgeRepository {
    const candidates = resolveForgeRepositories({ repository: args.repository }, scope);
    if (candidates.length !== 1) throw new ForgeReadError("ambiguous_repository", `Select repository from: ${candidates.map(repositoryKey).join(", ")}.`);
    const repository = candidates[0]!;
    if (!this.options.enabled(repository.provider)) throw new ForgeReadError("provider_disabled", `${repository.provider === "github" ? "GitHub" : "GitLab"} is disabled in Settings → Git.`);
    return repository;
  }

  /**
   * Settles what a call acts on before any approval card, so a call that
   * would fail is refused without asking. An approved pull request whose
   * head was never pushed fails at the forge, and the agent's retry asks
   * the operator a second time.
   */
  async prepare(
    operation: ForgePrToolOperation,
    args: ForgePrToolArgs,
    scope: ForgePrToolScope,
    signal?: AbortSignal,
    preferences?: { rememberedMergeMethod?: ThreadTodoMergeMethod },
  ): Promise<ForgePrToolPreparedCall> {
    const repository = this.resolveRepository(args, scope);
    if (operation === "create_pull_request_stack" && repository.provider !== "github") {
      throw new ForgeReadError("unsupported_provider", "Native pull request stack registration requires GitHub.");
    }
    if (
      (operation === "list_pull_request_artifacts"
        || operation === "get_pull_request_artifact"
        || operation === "publish_pull_request_artifact"
        || operation === "delete_pull_request_artifact")
      && repository.provider !== "github"
    ) {
      throw new ForgeReadError("unsupported_provider", "Pull request artifacts are only available on GitHub.");
    }
    if (operation === "merge_pull_request") {
      // A queue merges with its own method, so the approval asks to add the
      // PR to the queue and offers no method. Unknown reads as no queue: the
      // execute step reads the queue again and never merges past one.
      const queue = args.number
        ? await this.options.clients[repository.provider].mergeQueueRequirement?.(repository, args.number, signal).catch(() => undefined)
        : undefined;
      if (queue) {
        const { method: _method, ...rest } = args;
        return { repository, args: rest, mergeQueue: queue };
      }
      // The method is settled here, as a to-do card settles it, so the card
      // names the merge it approves and every surface merges the same way.
      const offered = forgeMergeMethods(repository.provider);
      if (args.method && !offered.includes(args.method)) {
        throw new ForgeReadError("unsupported_operation", "GitLab merges with the project's merge method. Use merge or squash.");
      }
      const method = settleMergeMethod({
        offered,
        requested: args.method,
        remembered: preferences?.rememberedMergeMethod,
        fallback: this.options.defaultMergeMethod(),
      });
      return { repository, args: { ...args, method }, mergeMethods: { offered } };
    }
    if (operation === "create_pull_request" && args.head) {
      const exists = await this.options.clients[repository.provider].headBranchExists?.(repository, args.head, signal);
      if (exists === false) {
        throw new ForgeReadError("invalid_arguments", `Branch ${args.head} is not on ${repository.owner}/${repository.repo}. Push it, then open the pull request.`);
      }
    }
    return { repository, args };
  }

  async execute(operation: ForgePrToolOperation, args: ForgePrToolArgs, scope: ForgePrToolScope, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const repository = this.resolveRepository(args, scope);
    const attached = scope.attached.flatMap((pr) => {
      const r = repositoryFromPr(pr.url);
      return r && repositoryKey(r) === repositoryKey(repository) && Number.isSafeInteger(pr.number) ? [{ number: pr.number, headRefName: pr.headRefName }] : [];
    });
    const stackEvidence = operation === "merge_pull_request"
      ? await readLiveStackCatalogs(scope.directories, { signal }, "merge-preflight")
      : undefined;
    if (stackEvidence?.some(({ status }) => status === "unavailable")) {
      throw new ForgeReadError("unavailable", "Could not verify local stack evidence. Retry the merge when the checkout is available.");
    }
    const stackCatalogs = stackEvidence?.flatMap((catalog) => catalog.status === "ok" ? [catalog.catalog] : []);
    return await this.options.clients[repository.provider].execute(operation, args, {
      prepareCreate: this.options.prepareCreate,
      repository, branch: scope.branch, directories: scope.directories, attached, expectedReviewUrl: scope.expectedReviewUrl,
      privateRoots: scope.privateRoots, defaultMergeMethod: this.options.defaultMergeMethod, assertCanMerge: this.options.assertCanMerge, stackCatalogs, signal,
    });
  }
}

import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AppServerBackendKind, AppServerThreadMessageOrigin, ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { receivedCausalMessagingContext, type CausalMessagingContext } from "@pwragent/shared/messaging-causal-context";
import type { ThreadLockContinuation } from "@pwragent/shared/contracts/navigation";
import type {
  HandoffInstanceThreadRequest,
  HandoffInstanceThreadResult,
  ThreadHandoffExport,
  ThreadHandoffGitBundle,
  ThreadHandoffPackageV3,
  ThreadHandoffProgress,
  ThreadHandoffPrepareRequest,
  ThreadHandoffPrepareResult,
  ThreadHandoffRunningPolicy,
  ThreadHandoffSummarizeState,
  ThreadHandoffSummaryMode,
} from "@pwragent/shared/contracts/thread-instance-handoff";
import { buildThreadHandoffContinuationPrompt, boundThreadHandoffSummary } from "@pwragent/shared/thread-handoff-continuation";
import { authenticateMessageOrigin } from "./federation-message-origin";
import { decodeContinuationHandoff, encodeContinuationHandoff, isContinuationHandoff } from "./thread-continuation-package";
import type { createGitHandoffService, HandoffGitRunner } from "./git-instance-handoff";
import type { FilePushResult, PushFederationFileOptions } from "./federation-file-push";
import { decodeHandoffBytes, decodeThreadHandoff, encodeThreadHandoff, threadHistoryDigest, THREAD_HANDOFF_MAX_BYTES } from "./thread-handoff-package";
import { exportWorkspaceArchive, importWorkspaceArchive } from "./thread-workspace-archive";

export const THREAD_HANDOFF_METHODS = {
  send: "thread.handoff.send",
  import: "thread.handoff.import",
  prepare: "thread.handoff.prepare",
} as const;

export const THREAD_HANDOFF_RETRY_NOW_EVENT = "retry-now";
/** Dispatched on `stopNow`: stop the source turn being waited on and send a digest. */
export const THREAD_HANDOFF_STOP_NOW_EVENT = "stop-now";
export type ThreadHandoffSendOptions = {
  onProgress?: (progress: ThreadHandoffProgress) => void;
  signal?: AbortSignal;
  retryNow?: EventTarget;
  /**
   * The operator's Stop Now for a send that waits on a running turn. With
   * it, a Wait has no deadline: it ends when the turn does or on Stop Now.
   * Without it (agent tools, peers), every wait stays bounded.
   */
  stopNow?: EventTarget;
  /**
   * A summary already written for this handoff, as a bulk move writes them
   * ahead of the transfers. Local only: never part of a peer's request.
   */
  summary?: ThreadHandoffSummary;
};

export type ThreadHandoffSummary = { summary: string; source: ThreadHandoffSummaryMode; warnings: string[] };

export type ImportInstanceThreadRequest = {
  handoffId: string;
  file: FilePushResult;
  targetRepositoryPath?: string;
  automatedInitiator?: boolean;
};

type HandoffBackend = {
  withThreadHandoff<T>(threadId: string, work: () => Promise<T>): Promise<T>;
  exportThreadForHandoff(threadId: string): Promise<ThreadHandoffExport>;
  forkThread(request: { backend: "codex"; sourceThreadId: string; sourceThreadPath: string; directoryPath: string; directoryKind: "directory"; directoryLabel?: string; workMode: "local" | "worktree"; importedWorktree?: { repositoryPath: string; worktreePath: string } }): Promise<{ threadId: string }>;
  readThread(request: { backend: "codex"; threadId: string }): Promise<{ replay: ThreadHandoffExport["replay"] }>;
  archiveThread(request: { backend: "codex"; threadId: string; preserveWorktrees?: boolean }): Promise<unknown>;
  renameThread(request: { backend: "codex"; threadId: string; name: string }): Promise<unknown>;
  /** Reserves a worktree path under the receiver's Worktrees setting. */
  allocateHandoffWorktreePath?(repositoryPath: string): Promise<string>;
};

/**
 * What a continuation handoff needs from the host, on either side. Every
 * backend works: nothing here reads or writes provider-owned history.
 */
export type ContinuationHandoffBackend = {
  /** Holds the source thread against new turns while `work` runs. */
  withThreadHandoff<T>(backend: AppServerBackendKind, threadId: string, work: () => Promise<T>): Promise<T>;
  /** The source thread's workspace and title, and a digest that changes with any new message. */
  readHandoffSource(backend: AppServerBackendKind, threadId: string): Promise<{
    cwd?: string;
    title?: string;
    historyDigest: string;
    backendLabel: string;
    /** Whoever the thread's latest turn acted for. */
    requestedBy?: CausalMessagingContext;
  }>;
  /** Writes the summary: steering, waiting for, or stopping a running turn first, per `runningPolicy`. */
  summarize(params: {
    backend: AppServerBackendKind;
    threadId: string;
    handoffId: string;
    mode: ThreadHandoffSummaryMode;
    runningPolicy: ThreadHandoffRunningPolicy;
    signal?: AbortSignal;
    onState: (state: ThreadHandoffSummarizeState) => void;
    /**
     * Stop Now: stop the running turn and use a transcript digest. Present
     * only for an operator's send, whose Wait then has no deadline.
     */
    stopNow?: EventTarget;
  }): Promise<{ summary: string; source: ThreadHandoffSummaryMode; warnings: string[] }>;
  /** Receiver: backends a continuation can start on here. */
  listContinuationBackends(): Promise<AppServerBackendKind[]>;
  /** Receiver: starts the continuation thread and sends its first turn. */
  startContinuation(params: {
    handoffId: string;
    backend: AppServerBackendKind;
    cwd: string;
    model?: string;
    reasoningEffort?: string;
    executionMode?: ThreadExecutionMode;
    title?: string;
    importedWorktree?: { repositoryPath: string; worktreePath: string };
    prompt: string;
    automatedInitiator?: boolean;
    messageOrigin?: AppServerThreadMessageOrigin;
  }): Promise<{ threadId: string; warnings: string[] }>;
  /** Source: locks a moved thread with a link to its continuation, then settles it. */
  lockMovedThread(params: {
    backend: AppServerBackendKind;
    threadId: string;
    continuation: ThreadLockContinuation;
  }): Promise<void>;
};

/**
 * Settled imports kept for acknowledgement retries. A sender retries the same
 * handoff ID only within one transfer, so the oldest settled entry can go.
 */
const IMPORT_CACHE_LIMIT = 128;

export class ThreadInstanceHandoffService {
  private readonly imports = new Map<string, { fingerprint: string; result: Promise<HandoffInstanceThreadResult>; settled?: true }>();

  constructor(private readonly options: {
    backend: HandoffBackend;
    git: ReturnType<typeof createGitHandoffService>;
    runGitCommand: HandoffGitRunner;
    allocateWorktree: (repository: string) => Promise<string>;
    releaseWorktree: (workspace: string) => Promise<void>;
    directory: string;
    localInstanceId: () => string;
    push: (instanceId: string, source: string, options?: PushFederationFileOptions) => Promise<FilePushResult>;
    supportsResumable?: (instanceId: string) => boolean;
    retryNow?: (instanceId: string) => void;
    remoteImport: (instanceId: string, request: ImportInstanceThreadRequest) => Promise<HandoffInstanceThreadResult>;
    assertTarget: (instanceId: string) => void;
    prepareTarget: (instanceId: string, request: ThreadHandoffPrepareRequest) => Promise<ThreadHandoffPrepareResult>;
    /** Creates the directory a history-only import starts in (Workspaces). */
    createHistoryWorkspace?: () => Promise<string>;
    assertMovable?: (threadId: string, backend?: AppServerBackendKind) => Promise<void>;
    /** Continuation handoffs (package v3). Absent: only the Codex fork. */
    continuation?: ContinuationHandoffBackend;
    /** Whether a peer imports continuation handoffs. */
    supportsContinuation?: (instanceId: string) => boolean;
    /** This machine's label, and a peer's, for prompts, notes and errors. */
    machineLabel?: (instanceId?: string) => string;
    receipt: (sourceInstanceId: string, file: FilePushResult) => boolean;
  }) {}

  retryNow(instanceId: string): void { this.options.retryNow?.(instanceId); }

  async send(request: HandoffInstanceThreadRequest, sendOptions: ThreadHandoffSendOptions = {}): Promise<HandoffInstanceThreadResult> {
    const { signal } = sendOptions;
    signal?.throwIfAborted();
    if (!request || (request.handoffId !== undefined && (typeof request.handoffId !== "string" || !/^[0-9a-f-]{36}$/.test(request.handoffId)))
      || !request.sourceThreadId || typeof request.sourceThreadId !== "string"
      || typeof request.targetInstanceId !== "string" || !request.targetInstanceId
      || !["copy", "move"].includes(request.operation)
      || (request.targetRepositoryPath !== undefined && typeof request.targetRepositoryPath !== "string")) {
      throw new Error("Invalid thread handoff request.");
    }
    this.options.assertTarget(request.targetInstanceId);
    if (request.continuation) return await this.sendContinuation(request, sendOptions);
    if (request.sourceBackend !== undefined && request.sourceBackend !== "codex") {
      throw new Error("Choose how the thread continues on the other machine. Only Codex threads can be copied with their full history.");
    }
    const handoffId = request.handoffId ?? randomUUID();
    const resumable = this.options.supportsResumable?.(request.targetInstanceId) ?? false;
    const progress = (phase: ThreadHandoffProgress["phase"], extra: Partial<ThreadHandoffProgress> = {}): void => {
      sendOptions.onProgress?.({ handoffId, sourceThreadId: request.sourceThreadId, phase,
        link: "connected", cancelable: phase === "package" || phase === "send",
        transport: resumable ? "resumable" : "single_shot", ...extra });
    };
    progress("package");
    const retryNow = (): void => this.options.retryNow?.(request.targetInstanceId);
    sendOptions.retryNow?.addEventListener(THREAD_HANDOFF_RETRY_NOW_EVENT, retryNow);
    return await this.options.backend.withThreadHandoff(request.sourceThreadId, async () => {
      if (request.operation === "move") await this.options.assertMovable?.(request.sourceThreadId);
      await mkdir(this.options.directory, { recursive: true });
      const staging = await mkdtemp(path.join(this.options.directory, "outgoing-"));
      try {
        const source = await this.options.backend.exportThreadForHandoff(request.sourceThreadId);
        signal?.throwIfAborted();
        const historyDigest = threadHistoryDigest(source.replay);
        let repository: string | undefined;
        if (source.cwd) {
          if (!(await stat(source.cwd)).isDirectory()) throw new Error("The source workspace is not an available directory.");
          repository = await this.options.runGitCommand(source.cwd, ["rev-parse", "--show-toplevel"])
            .then((result) => result.stdout.trim())
            .catch((error: unknown) => {
              const stderr = error && typeof error === "object" && "stderr" in error ? error.stderr : undefined;
              if (typeof stderr === "string" && /not a git repository/i.test(stderr)) return undefined;
              throw error;
            });
        }
        if (repository && !request.targetRepositoryPath?.trim()) {
          throw new Error("Choose the existing repository path on the receiving machine before transferring a Git thread.");
        }
        const filePath = path.join(staging, `${handoffId}.pwragent-handoff.gz`);
        const git = repository ? await this.options.git.exportGitHandoff(repository) : undefined;
        if (git && repository && source.cwd) {
          const relative = path.relative(await realpath(repository), await realpath(source.cwd)).split(path.sep).join("/");
          if (relative) git.cwdRelative = relative;
        }
        const prepared = await this.options.prepareTarget(request.targetInstanceId, {
          ...(git ? { git, repository: request.targetRepositoryPath } : {}),
          ...(request.automatedInitiator ? { automatedInitiator: true } : {}),
        });
        signal?.throwIfAborted();
        if (prepared?.version !== 2 || typeof prepared.platform !== "string"
          || (git && prepared.git?.head !== git.head)) {
          throw new Error("Upgrade the receiving PwrAgent and retry. Receiver preflight was not confirmed.");
        }
        const workspace = source.cwd && !git ? await exportWorkspaceArchive(source.cwd, staging, prepared.platform) : undefined;
        await writeFile(filePath, await encodeThreadHandoff({
          version: 2, handoffId, sourceThreadId: request.sourceThreadId,
          rolloutBase64: source.rolloutBase64, historyDigest,
          ...(source.title ? { title: source.title } : {}), ...(git ? { git } : {}),
          ...(workspace ? { workspace } : {}),
        }, resumable), { mode: 0o600, flag: "wx" });
        if (git && repository) await this.options.git.assertGitHandoffUnchanged(repository, git);
        signal?.throwIfAborted();
        progress("send");
        const file = await this.options.push(request.targetInstanceId, filePath, {
          signal,
          onProgress: (bytesCommitted, bytesTotal) => {
            if (!resumable) progress("send", { bytesCommitted, bytesSent: bytesCommitted, bytesTotal });
          },
          onTransferProgress: (update) => progress("send", update),
        });
        signal?.throwIfAborted();
        progress("import");
        const destination = await this.options.remoteImport(request.targetInstanceId, {
          handoffId,
          file,
          ...(request.targetRepositoryPath ? { targetRepositoryPath: request.targetRepositoryPath } : {}),
          ...(request.automatedInitiator ? { automatedInitiator: true } : {}),
        });
        if (destination.handoffId !== handoffId || destination.sourceThreadId !== request.sourceThreadId
          || destination.instanceId !== request.targetInstanceId || !destination.threadId) {
          throw new Error("The receiver returned an invalid handoff acknowledgement. The source was retained.");
        }
        if (request.operation === "move") {
          progress("verify");
          try {
            await this.options.assertMovable?.(request.sourceThreadId);
            const current = await this.options.backend.exportThreadForHandoff(request.sourceThreadId);
            if (threadHistoryDigest(current.replay) !== historyDigest) throw new Error("Source history changed during transfer.");
            if (current.cwd !== source.cwd) throw new Error("Source workspace changed during transfer.");
            if (git && repository) await this.options.git.assertGitHandoffUnchanged(repository, git);
            progress("archive");
            await this.options.backend.archiveThread({ backend: "codex", threadId: request.sourceThreadId, preserveWorktrees: true });
            destination.sourceArchived = true;
          } catch (error) {
            destination.warnings.push(`Destination is ready; source archival was not confirmed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        return destination;
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }).finally(() => {
      sendOptions.retryNow?.removeEventListener(THREAD_HANDOFF_RETRY_NOW_EVENT, retryNow);
    });
  }

  async prepare(request: ThreadHandoffPrepareRequest): Promise<ThreadHandoffPrepareResult> {
    if (!request || (request.repository !== undefined && (typeof request.repository !== "string" || !path.isAbsolute(request.repository)))
      || (request.git && request.gitBundle)
      || Boolean(request.git || request.gitBundle) !== Boolean(request.repository)) {
      throw new Error("Git handoff preflight requires a published ref and an absolute existing receiver repository path.");
    }
    if (request.gitBundle || request.continuation) {
      const continuation = this.options.continuation;
      if (!continuation) throw new Error("Update PwrAgent on the receiving machine to continue threads there.");
      const backends = await continuation.listContinuationBackends();
      return { version: 3, platform: process.platform, backends,
        ...(request.gitBundle
          ? { gitBundle: await this.options.git.prepareGitBundleHandoff(request.repository!, request.gitBundle, this.options.machineLabel?.()) }
          : {}) };
    }
    return { version: 2, platform: process.platform,
      ...(request.git ? { git: await this.options.git.prepareGitHandoff(request.repository!, request.git) } : {}) };
  }

  async receive(sourceInstanceId: string, request: ImportInstanceThreadRequest): Promise<HandoffInstanceThreadResult> {
    if (!request || typeof request.handoffId !== "string" || !/^[0-9a-f-]{36}$/.test(request.handoffId)
      || !request.file || !this.options.receipt(sourceInstanceId, request.file)
      || (request.targetRepositoryPath !== undefined && (typeof request.targetRepositoryPath !== "string" || !path.isAbsolute(request.targetRepositoryPath)))) {
      throw new Error("Thread import requires a verified file pushed by this peer and an absolute destination path.");
    }
    const key = `${sourceInstanceId}:${request.handoffId}`;
    const fingerprint = JSON.stringify(request);
    const existing = this.imports.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error("Handoff ID was reused with different inputs.");
      return await existing.result;
    }
    if (this.imports.size >= IMPORT_CACHE_LIMIT) this.evictSettledImport();
    const entry: { fingerprint: string; result: Promise<HandoffInstanceThreadResult>; settled?: true } = {
      fingerprint, result: this.importOne(sourceInstanceId, request),
    };
    void entry.result.then(() => { entry.settled = true; }, () => { entry.settled = true; });
    this.imports.set(key, entry);
    return await entry.result;
  }

  private evictSettledImport(): void {
    for (const [key, entry] of this.imports) {
      if (entry.settled) {
        this.imports.delete(key);
        return;
      }
    }
    throw new Error(`Thread import limit reached: ${IMPORT_CACHE_LIMIT} imports are still in progress.`);
  }

  private async importOne(sourceInstanceId: string, request: ImportInstanceThreadRequest): Promise<HandoffInstanceThreadResult> {
    const info = await stat(request.file.path);
    if (!info.isFile() || info.size !== request.file.sizeBytes || info.size > THREAD_HANDOFF_MAX_BYTES) throw new Error("Incoming handoff file has changed or exceeds 128 MiB.");
    const bytes = await readFile(request.file.path);
    if (createHash("sha256").update(bytes).digest("hex") !== request.file.sha256) throw new Error("Incoming handoff checksum changed.");
    // The package holds the transcript and every workspace file. Once its bytes
    // are verified in memory, the file-push folder (Downloads by default) must
    // not keep a copy, whether or not the import succeeds.
    await rm(request.file.path, { force: true });
    if (isContinuationHandoff(bytes)) return await this.importContinuation(sourceInstanceId, request, bytes);
    const pkg = await decodeThreadHandoff(bytes);
    if (pkg.handoffId !== request.handoffId) throw new Error("Incoming handoff ID did not match.");
    if (pkg.git && !request.targetRepositoryPath) throw new Error("A Git handoff requires an existing destination repository.");
    const repository = pkg.git
      ? (await this.options.runGitCommand(request.targetRepositoryPath!, ["rev-parse", "--show-toplevel"])).stdout.trim()
      : undefined;
    await mkdir(this.options.directory, { recursive: true });
    const staging = await mkdtemp(path.join(this.options.directory, "incoming-"));
    let workspace: string | undefined;
    let rollback: (() => Promise<void>) | undefined;
    let threadId: string | undefined;
    let forkAttempted = false;
    try {
      const rollout = path.join(staging, "thread.jsonl");
      await writeFile(rollout, decodeHandoffBytes(pkg.rolloutBase64), { mode: 0o600, flag: "wx" });
      if (pkg.git && repository) {
        workspace = await (this.options.backend.allocateHandoffWorktreePath?.(repository)
          ?? this.options.allocateWorktree(repository));
        rollback = await this.options.git.importGitHandoff({ repository: request.targetRepositoryPath!, worktree: workspace, snapshot: pkg.git });
      } else {
        const created = await this.createHistoryWorkspace(pkg.handoffId);
        workspace = created;
        rollback = async () => await rm(created, { recursive: true, force: true });
        if (pkg.workspace) await importWorkspaceArchive(workspace, staging, pkg.workspace);
      }
      const cwd = pkg.git?.cwdRelative ? path.join(workspace, ...pkg.git.cwdRelative.split("/")) : workspace;
      forkAttempted = true;
      const result = await this.options.backend.forkThread({
        backend: "codex", sourceThreadId: pkg.sourceThreadId, sourceThreadPath: rollout,
        directoryPath: cwd,
        directoryKind: "directory", workMode: repository ? "worktree" : "local",
        ...(repository ? { directoryLabel: path.basename(repository), importedWorktree: { repositoryPath: repository, worktreePath: workspace } } : {}),
      });
      threadId = result.threadId;
      const destination = await this.options.backend.readThread({ backend: "codex", threadId });
      if (threadHistoryDigest(destination.replay) !== pkg.historyDigest) throw new Error("Destination history did not match the source.");
      const warnings: string[] = [...(pkg.workspace?.warnings ?? [])];
      warnings.push("PwrAgent PR tracking, schedules, messaging bindings, and thread grouping remain on the source instance.");
      if (pkg.title) await this.options.backend.renameThread({ backend: "codex", threadId, name: pkg.title })
        .catch(() => warnings.push("Thread history transferred; the title could not be restored."));
      if (pkg.git?.sourceBranch) {
        const branch = (await this.options.runGitCommand(workspace, ["symbolic-ref", "--quiet", "--short", "HEAD"])
          .catch(() => ({ stdout: "" }))).stdout.trim();
        if (!branch) warnings.push(`Workspace is detached at the source commit. Original branch: ${pkg.git.sourceBranch}.`);
      }
      return { handoffId: pkg.handoffId, sourceThreadId: pkg.sourceThreadId, instanceId: this.options.localInstanceId(), backend: "codex", threadId, directoryPath: cwd, sourceArchived: false, warnings };
    } catch (error) {
      // A rejected fork can follow successful provider creation or a lost response.
      // Without an ID we cannot retire that thread, so preserve its checkout.
      if (forkAttempted && !threadId) {
        throw new Error(`Destination creation could not be confirmed. Workspace retained at ${workspace}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      if (threadId) await this.options.backend.archiveThread({ backend: "codex", threadId, preserveWorktrees: true });
      await rollback?.();
      if (repository && workspace) await this.options.releaseWorktree(workspace);
      throw error;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  /** Checks target and source movability before interrupting or summarizing a thread. */
  async preflightContinuation(params: {
    targetInstanceId: string;
    sourceThreadId: string;
    sourceBackend: AppServerBackendKind;
    operation: "copy" | "move";
  }): Promise<void> {
    this.options.assertTarget(params.targetInstanceId);
    if (!this.options.continuation) throw new Error("Continuation handoff is not available on this machine.");
    const targetLabel = this.options.machineLabel?.(params.targetInstanceId) ?? "the receiving machine";
    if (!(this.options.supportsContinuation?.(params.targetInstanceId) ?? false)) {
      throw new Error(`Update PwrAgent on ${targetLabel} to continue threads there.`);
    }
    if (params.operation === "move") {
      await this.options.assertMovable?.(params.sourceThreadId, params.sourceBackend);
    }
  }

  /**
   * A continuation handoff: summarize, package the workspace, send, have the
   * receiver start a fresh thread, and (Move) lock and settle the source.
   * The source changes only after the receiver acknowledges.
   */
  private async sendContinuation(request: HandoffInstanceThreadRequest, sendOptions: ThreadHandoffSendOptions): Promise<HandoffInstanceThreadResult> {
    const { signal } = sendOptions;
    const continuation = this.options.continuation;
    const choice = request.continuation!;
    const sourceBackend = request.sourceBackend ?? "codex";
    if (!continuation) throw new Error("Continuation handoff is not available on this machine.");
    const targetLabel = this.options.machineLabel?.(request.targetInstanceId) ?? "the receiving machine";
    if (!(this.options.supportsContinuation?.(request.targetInstanceId) ?? false)) {
      throw new Error(`Update PwrAgent on ${targetLabel} to continue threads there.`);
    }
    if ((choice.summaryMode !== undefined && !["agent", "digest"].includes(choice.summaryMode))
      || (choice.runningPolicy !== undefined && !["wrap_up", "wait", "stop"].includes(choice.runningPolicy))
      || (choice.executionMode !== undefined && !["default", "auto", "full-access"].includes(choice.executionMode))) {
      throw new Error("Invalid thread handoff request.");
    }
    const handoffId = request.handoffId ?? randomUUID();
    const targetBackend = choice.backend ?? sourceBackend;
    const resumable = this.options.supportsResumable?.(request.targetInstanceId) ?? false;
    const progress = (phase: ThreadHandoffProgress["phase"], extra: Partial<ThreadHandoffProgress> = {}): void => {
      sendOptions.onProgress?.({ handoffId, sourceThreadId: request.sourceThreadId, phase,
        link: "connected", cancelable: phase === "summarize" || phase === "package" || phase === "send",
        transport: resumable ? "resumable" : "single_shot", ...extra });
    };
    progress("summarize");
    const retryNow = (): void => this.options.retryNow?.(request.targetInstanceId);
    sendOptions.retryNow?.addEventListener(THREAD_HANDOFF_RETRY_NOW_EVENT, retryNow);
    try {
      if (request.operation === "move") await this.options.assertMovable?.(request.sourceThreadId, sourceBackend);
      let waitingSince: number | undefined;
      const summarized = sendOptions.summary ?? await continuation.summarize({
        backend: sourceBackend, threadId: request.sourceThreadId, handoffId,
        mode: choice.summaryMode ?? "agent", runningPolicy: choice.runningPolicy ?? "wrap_up", signal,
        ...(sendOptions.stopNow ? { stopNow: sendOptions.stopNow } : {}),
        onState: (state) => {
          const waiting = state === "wait" || state === "wrap_up";
          if (waiting) waitingSince ??= Date.now();
          progress("summarize", { summarize: state, ...(waiting && waitingSince !== undefined ? { waitingSince } : {}) });
        },
      });
      const summary = boundThreadHandoffSummary(summarized.summary);
      if (!summary) throw new Error("The handoff summary was empty.");
      signal?.throwIfAborted();
      progress("package");
      return await continuation.withThreadHandoff(sourceBackend, request.sourceThreadId, async () => {
        if (request.operation === "move") await this.options.assertMovable?.(request.sourceThreadId, sourceBackend);
        await mkdir(this.options.directory, { recursive: true });
        const staging = await mkdtemp(path.join(this.options.directory, "outgoing-"));
        try {
          const source = await continuation.readHandoffSource(sourceBackend, request.sourceThreadId);
          signal?.throwIfAborted();
          const repository = source.cwd ? await this.findRepository(source.cwd) : undefined;
          if (repository && !request.targetRepositoryPath?.trim()) {
            throw new Error("Choose the existing repository path on the receiving machine before transferring a Git thread.");
          }
          let git: ThreadHandoffGitBundle | undefined;
          let bundle: Buffer | undefined;
          if (repository) {
            const bundlePath = path.join(staging, `${handoffId}.bundle`);
            git = await this.options.git.exportGitBundleHandoff({
              repository, handoffId, bundlePath, maxBytes: THREAD_HANDOFF_MAX_BYTES,
            });
            const relative = path.relative(await realpath(repository), await realpath(source.cwd!)).split(path.sep).join("/");
            if (relative) git.cwdRelative = relative;
            bundle = await readFile(bundlePath);
            progress("package", { packageStats: git.stats });
          }
          const { stats: _stats, ...gitMetadata } = git ?? { stats: undefined };
          const prepared = await this.options.prepareTarget(request.targetInstanceId, {
            ...(git ? { gitBundle: gitMetadata as Omit<ThreadHandoffGitBundle, "stats">, repository: request.targetRepositoryPath } : {}),
            continuation: { backend: targetBackend },
            ...(request.automatedInitiator ? { automatedInitiator: true } : {}),
          });
          signal?.throwIfAborted();
          if (prepared?.version !== 3 || typeof prepared.platform !== "string" || !Array.isArray(prepared.backends)
            || (git && prepared.gitBundle?.head !== git.head)) {
            throw new Error(`Update PwrAgent on ${targetLabel} to continue threads there. Receiver preflight was not confirmed.`);
          }
          if (!prepared.backends.includes(targetBackend)) {
            throw new Error(`${targetBackend === "codex" ? "Codex" : targetBackend === "claude" ? "Claude" : targetBackend.replace(/^acp:/, "")} is not set up on ${targetLabel}.`);
          }
          const archive = source.cwd && !git ? await exportWorkspaceArchive(source.cwd, staging, prepared.platform) : undefined;
          const sourceMachine = (this.options.machineLabel?.()?.trim() || "another machine").slice(0, 256);
          const manifest: ThreadHandoffPackageV3 = {
            version: 3, handoffId, sourceThreadId: request.sourceThreadId, sourceBackend,
            sourceMachine,
            ...(source.title ? { title: source.title.slice(0, 1000) } : {}),
            continuation: {
              backend: targetBackend,
              ...(choice.model ? { model: choice.model } : {}),
              ...(choice.reasoningEffort ? { reasoningEffort: choice.reasoningEffort } : {}),
              ...(choice.executionMode && !request.automatedInitiator ? { executionMode: choice.executionMode } : {}),
              summary, summarySource: summarized.source,
              ...(source.requestedBy ? { requestedBy: source.requestedBy } : {}),
              prompt: buildThreadHandoffContinuationPrompt({
                sourceMachine,
                sourceBackendLabel: source.backendLabel,
                summary, summarySource: summarized.source,
                ...(git?.sourceBranch ? { branch: git.sourceBranch } : {}),
                carriesWorkspace: Boolean(git || archive),
                ...(choice.instructions ? { instructions: choice.instructions } : {}),
              }),
            },
            ...(git ? { git } : {}),
            ...(archive ? { workspace: { format: archive.format, warnings: archive.warnings } } : {}),
          };
          const filePath = path.join(staging, `${handoffId}.pwragent-handoff`);
          await writeFile(filePath, encodeContinuationHandoff(manifest, {
            ...(bundle ? { bundle } : {}),
            ...(archive ? { archive: decodeHandoffBytes(archive.dataBase64) } : {}),
          }), { mode: 0o600, flag: "wx" });
          if (git && repository) await this.options.git.assertGitBundleUnchanged(repository, git);
          signal?.throwIfAborted();
          progress("send");
          const file = await this.options.push(request.targetInstanceId, filePath, {
            signal,
            onProgress: (bytesCommitted, bytesTotal) => {
              if (!resumable) progress("send", { bytesCommitted, bytesSent: bytesCommitted, bytesTotal });
            },
            onTransferProgress: (update) => progress("send", update),
          });
          signal?.throwIfAborted();
          progress("import");
          const destination = await this.options.remoteImport(request.targetInstanceId, {
            handoffId, file,
            ...(request.targetRepositoryPath ? { targetRepositoryPath: request.targetRepositoryPath } : {}),
            ...(request.automatedInitiator ? { automatedInitiator: true } : {}),
          });
          if (destination.handoffId !== handoffId || destination.sourceThreadId !== request.sourceThreadId
            || destination.instanceId !== request.targetInstanceId || !destination.threadId) {
            throw new Error("The receiver returned an invalid handoff acknowledgement. The source was retained.");
          }
          destination.warnings = [...summarized.warnings, ...(destination.warnings ?? [])];
          destination.summarySource = summarized.source;
          if (request.operation === "move") {
            progress("verify");
            try {
              await this.options.assertMovable?.(request.sourceThreadId, sourceBackend);
              const current = await continuation.readHandoffSource(sourceBackend, request.sourceThreadId);
              if (current.historyDigest !== source.historyDigest || current.cwd !== source.cwd) throw new Error("this thread changed while sending");
              if (git && repository) await this.options.git.assertGitBundleUnchanged(repository, git);
              progress("lock");
              await continuation.lockMovedThread({
                backend: sourceBackend, threadId: request.sourceThreadId,
                continuation: {
                  instanceId: request.targetInstanceId, backend: destination.backend, threadId: destination.threadId,
                  handoffId, instanceLabel: targetLabel,
                  ...(destination.title ?? source.title ? { title: (destination.title ?? source.title)!.slice(0, 1000) } : {}),
                  movedAt: Date.now(),
                },
              });
              destination.sourceLocked = true;
            } catch (error) {
              destination.warnings.push(`${targetLabel} has the thread, but this one was left unlocked: ${error instanceof Error ? error.message : String(error)}.`);
            }
          }
          return destination;
        } finally {
          await rm(staging, { recursive: true, force: true });
        }
      });
    } finally {
      sendOptions.retryNow?.removeEventListener(THREAD_HANDOFF_RETRY_NOW_EVENT, retryNow);
    }
  }

  private async findRepository(cwd: string): Promise<string | undefined> {
    if (!(await stat(cwd)).isDirectory()) throw new Error("The source workspace is not an available directory.");
    return await this.options.runGitCommand(cwd, ["rev-parse", "--show-toplevel"])
      .then((result) => result.stdout.trim())
      .catch((error: unknown) => {
        const stderr = error && typeof error === "object" && "stderr" in error ? error.stderr : undefined;
        if (typeof stderr === "string" && /not a git repository/i.test(stderr)) return undefined;
        throw error;
      });
  }

  private async importContinuation(
    sourceInstanceId: string, request: ImportInstanceThreadRequest, bytes: Buffer,
  ): Promise<HandoffInstanceThreadResult> {
    const continuation = this.options.continuation;
    if (!continuation) throw new Error("Update PwrAgent on the receiving machine to continue threads there.");
    const { manifest, bundle, archive } = decodeContinuationHandoff(bytes);
    if (manifest.handoffId !== request.handoffId) throw new Error("Incoming handoff ID did not match.");
    const backends = await continuation.listContinuationBackends();
    if (!backends.includes(manifest.continuation.backend)) {
      throw new Error(`${manifest.continuation.backend} is not set up on ${this.options.machineLabel?.() ?? "the receiving machine"}.`);
    }
    if (manifest.git && !request.targetRepositoryPath) throw new Error("A Git handoff requires an existing destination repository.");
    const repository = manifest.git
      ? (await this.options.runGitCommand(request.targetRepositoryPath!, ["rev-parse", "--show-toplevel"])).stdout.trim()
      : undefined;
    await mkdir(this.options.directory, { recursive: true });
    const staging = await mkdtemp(path.join(this.options.directory, "incoming-"));
    let workspace: string | undefined;
    let rollback: (() => Promise<void>) | undefined;
    const warnings: string[] = [];
    try {
      if (manifest.git && repository && bundle) {
        const bundlePath = path.join(staging, "changes.bundle");
        await writeFile(bundlePath, bundle, { mode: 0o600, flag: "wx" });
        workspace = await (this.options.backend.allocateHandoffWorktreePath?.(repository)
          ?? this.options.allocateWorktree(repository));
        const imported = await this.options.git.importGitBundleHandoff({
          repository, worktree: workspace, bundle: manifest.git, bundlePath,
          ...(this.options.machineLabel ? { machineLabel: this.options.machineLabel() } : {}),
        });
        rollback = imported.rollback;
        warnings.push(...imported.warnings);
      } else {
        const created = await this.createHistoryWorkspace(manifest.handoffId);
        workspace = created;
        rollback = async () => await rm(created, { recursive: true, force: true });
        if (manifest.workspace && archive) {
          await importWorkspaceArchive(workspace, staging, { ...manifest.workspace, dataBase64: archive.toString("base64") });
          warnings.push(...manifest.workspace.warnings);
        }
      }
      const cwd = manifest.git?.cwdRelative ? path.join(workspace, ...manifest.git.cwdRelative.split("/")) : workspace;
      const started = await continuation.startContinuation({
        handoffId: manifest.handoffId,
        backend: manifest.continuation.backend, cwd,
        ...(manifest.continuation.model ? { model: manifest.continuation.model } : {}),
        ...(manifest.continuation.reasoningEffort ? { reasoningEffort: manifest.continuation.reasoningEffort } : {}),
        ...(manifest.continuation.executionMode && !request.automatedInitiator ? { executionMode: manifest.continuation.executionMode } : {}),
        ...(manifest.title ? { title: manifest.title } : {}),
        ...(repository ? { importedWorktree: { repositoryPath: repository, worktreePath: workspace } } : {}),
        prompt: manifest.continuation.prompt,
        ...(manifest.continuation.requestedBy ? {
          messageOrigin: authenticateMessageOrigin({
            messageOrigin: { kind: "pwragent", ...receivedCausalMessagingContext(manifest.continuation.requestedBy) }, sourceInstanceId,
          }),
        } : {}),
        ...(request.automatedInitiator ? { automatedInitiator: true } : {}),
      });
      warnings.push(...started.warnings);
      warnings.push(`PwrAgent PR tracking, schedules, messaging bindings, and thread grouping remain on ${manifest.sourceMachine}.`);
      return {
        handoffId: manifest.handoffId, sourceThreadId: manifest.sourceThreadId,
        instanceId: this.options.localInstanceId(), backend: manifest.continuation.backend,
        threadId: started.threadId, directoryPath: cwd, sourceArchived: false,
        summarySource: manifest.continuation.summarySource,
        ...(manifest.title ? { title: manifest.title } : {}),
        warnings,
      };
    } catch (error) {
      await rollback?.();
      if (repository && workspace) await this.options.releaseWorktree(workspace);
      throw error;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  private async createHistoryWorkspace(handoffId: string): Promise<string> {
    if (this.options.createHistoryWorkspace) return await this.options.createHistoryWorkspace();
    const workspace = path.join(this.options.directory, "workspaces", handoffId);
    await mkdir(path.dirname(workspace), { recursive: true });
    await mkdir(workspace);
    return workspace;
  }
}

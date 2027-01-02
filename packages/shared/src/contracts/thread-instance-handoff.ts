import type { CausalMessagingContext } from "../messaging-causal-context";
import type { AppServerBackendKind, AppServerThreadReplay, ThreadExecutionMode } from "./normalized-app-server";

/**
 * How the continuation's summary is written. `agent`: the source thread's
 * agent writes it in a turn of its own. `digest`: PwrAgent condenses the
 * transcript, with no model call.
 */
export type ThreadHandoffSummaryMode = "agent" | "digest";

/**
 * What a handoff does with a running source turn. `wrap_up` steers it to
 * finish its step and write the summary; `wait` lets it end on its own;
 * `stop` interrupts it.
 */
export type ThreadHandoffRunningPolicy = "wrap_up" | "wait" | "stop";

/**
 * A continuation handoff: the receiver starts a fresh thread, on any backend,
 * from a summary of this one. Nothing provider-owned is copied.
 */
export type ThreadHandoffContinuationChoice = {
  /** The receiver's backend. Defaults to the source thread's backend. */
  backend?: AppServerBackendKind;
  model?: string;
  reasoningEffort?: string;
  executionMode?: ThreadExecutionMode;
  /** Defaults to `agent`. */
  summaryMode?: ThreadHandoffSummaryMode;
  /** The operator's words for the next agent, added to its first prompt. */
  instructions?: string;
  /** Defaults to `wrap_up`. */
  runningPolicy?: ThreadHandoffRunningPolicy;
};

export type HandoffInstanceThreadRequest = {
  handoffId?: string;
  sourceThreadId: string;
  /** The source thread's backend. Absent means Codex, as older callers sent. */
  sourceBackend?: AppServerBackendKind;
  targetInstanceId: string;
  operation: "copy" | "move";
  /** Native absolute path of an existing repository on the receiver. */
  targetRepositoryPath?: string;
  /** True when initiated by an agent/automated caller rather than a direct operator click. */
  automatedInitiator?: boolean;
  /**
   * Present: a continuation handoff (package v3), which works for every
   * backend. Absent: the Codex history fork (package v2).
   */
  continuation?: ThreadHandoffContinuationChoice;
};

export type HandoffInstanceThreadToolArgs = HandoffInstanceThreadRequest & {
  sourceInstanceId?: string;
};

export type HandoffInstanceThreadResult = {
  handoffId: string;
  sourceThreadId: string;
  instanceId: string;
  backend: AppServerBackendKind;
  threadId: string;
  directoryPath: string;
  sourceArchived: boolean;
  /** A continuation Move locked and settled the source instead of archiving it. */
  sourceLocked?: boolean;
  /** Who wrote the continuation's summary. */
  summarySource?: ThreadHandoffSummaryMode;
  /** The continuation thread's title on the receiver. */
  title?: string;
  warnings: string[];
};

/** Published Git history used to create the receiver's workspace. */
export type ThreadHandoffGitReference = {
  head: string;
  ref: string;
  /** Normalized repository identity; credentials are never transferred. */
  origin: string;
  sourceBranch?: string;
  cwdRelative?: string;
};

/**
 * Unpublished Git state, as one bundle: the commits no remote has, plus two
 * snapshot commits. `indexCommit` holds the staged tree on top of `head`;
 * `worktreeCommit` holds the working tree, untracked files included, on top
 * of `indexCommit`. Ignored files never travel.
 */
export type ThreadHandoffGitBundle = {
  head: string;
  indexCommit: string;
  worktreeCommit: string;
  /** The ref prefix inside the bundle: `<prefix>/index` and `<prefix>/worktree`. */
  bundleRefPrefix: string;
  /** Normalized repository identity; credentials are never transferred. Absent without a remote. */
  origin?: string;
  sourceBranch?: string;
  /** The source branch's upstream ref on the remote, e.g. `refs/heads/feature/x`. */
  upstreamRef?: string;
  /** Remote refs whose history should contain the bundle's prerequisites. */
  fetchRefs: string[];
  /** Commits the receiver must already have, or fetch, before unbundling. */
  prerequisites: string[];
  cwdRelative?: string;
  stats: ThreadHandoffGitStats;
};

export type ThreadHandoffGitStats = {
  unpushedCommits: number;
  stagedFiles: number;
  unstagedFiles: number;
  untrackedFiles: number;
};

export type ThreadHandoffPrepareRequest = {
  repository?: string;
  git?: ThreadHandoffGitReference;
  /** A continuation handoff's Git state, without its bundle bytes. */
  gitBundle?: Omit<ThreadHandoffGitBundle, "stats">;
  automatedInitiator?: boolean;
  /** A continuation handoff asks which backends can take the thread. */
  continuation?: { backend: AppServerBackendKind };
};

export type ThreadHandoffPrepareResult = {
  version: 2 | 3;
  platform: string;
  git?: { head: string };
  /** v3: the receiver can reach every bundle prerequisite. */
  gitBundle?: { head: string };
  /** v3: backends the receiver can start a continuation on. */
  backends?: AppServerBackendKind[];
};

/** The continuation's first turn, carried in a v3 package. */
export type ThreadHandoffContinuation = {
  backend: AppServerBackendKind;
  model?: string;
  reasoningEffort?: string;
  executionMode?: ThreadExecutionMode;
  summary: string;
  summarySource: ThreadHandoffSummaryMode;
  /** The whole first prompt, summary included. */
  prompt: string;
  /** Whoever the thread last acted for. Absent for its operator, and from older senders. */
  requestedBy?: CausalMessagingContext;
};

/**
 * The manifest of a continuation handoff. The bundle and workspace archive
 * bytes travel beside it in the same file, never inside the JSON.
 */
export type ThreadHandoffPackageV3 = {
  version: 3;
  handoffId: string;
  sourceThreadId: string;
  sourceBackend: AppServerBackendKind;
  /** The sender's label for itself, for the continuation prompt and warnings. */
  sourceMachine: string;
  title?: string;
  continuation: ThreadHandoffContinuation;
  git?: ThreadHandoffGitBundle;
  workspace?: {
    format: "tar.gz" | "zip";
    warnings: string[];
  };
};

/** PwrAgent-owned envelope. The Codex payload is opaque, never parsed. */
export type ThreadHandoffPackage = {
  version: 2;
  handoffId: string;
  sourceThreadId: string;
  title?: string;
  historyDigest: string;
  rolloutBase64: string;
  git?: ThreadHandoffGitReference;
  workspace?: {
    format: "tar.gz" | "zip";
    dataBase64: string;
    warnings: string[];
  };
};

export type ThreadHandoffExport = {
  rolloutBase64: string;
  replay: AppServerThreadReplay;
  cwd?: string;
  title?: string;
};

export type ThreadHandoffPhase = "summarize" | "package" | "send" | "import" | "verify" | "archive" | "lock";

/** What the summarize phase is doing, for its progress line. */
export type ThreadHandoffSummarizeState = "wrap_up" | "wait" | "agent" | "digest";

export interface ThreadHandoffProgress {
  handoffId: string;
  sourceThreadId: string;
  phase: ThreadHandoffPhase;
  /** Send phase only. Bytes the receiver has committed, which never decreases. */
  bytesCommitted?: number;
  /** Send phase only. Receiver-acknowledged bytes; may return to the durable offset on reconnect. */
  bytesSent?: number;
  bytesTotal?: number;
  /** Set once a transfer resumes from a non-zero committed offset. */
  resumedFromBytes?: number;
  /** "waiting": the connection dropped and a resumable transfer is held. */
  link: "connected" | "waiting";
  disconnectedAt?: string;
  /** False once thread.handoff.import has been sent. */
  cancelable: boolean;
  /** "single_shot": an older peer, where a drop fails the send. */
  transport: "resumable" | "single_shot";
  /** Summarize phase only. */
  summarize?: ThreadHandoffSummarizeState;
  /**
   * Summarize phase, while a running turn is waited on or wrapping up: when
   * that wait began (epoch ms, the source's clock). A single send offers Stop
   * Now once it has waited two minutes.
   */
  waitingSince?: number;
  /** Package phase, once the Git bundle is written: what it carries. */
  packageStats?: ThreadHandoffGitStats;
}

/** Stops the source turn a single send waits on, and sends a transcript digest instead. */
export type StopThreadHandoffWaitRequest = { handoffId: string };

export type CancelThreadHandoffRequest = { handoffId: string };
export type RetryThreadHandoffNowRequest = { handoffId: string };

/** One thread in a Move Work to Another Machine run. */
export type ThreadEvacuationThread = {
  backend: AppServerBackendKind;
  threadId: string;
  title?: string;
  /** Native absolute path of the thread's repository on the receiver, for a Git thread. */
  targetRepositoryPath?: string;
  /** Overrides the run's defaults for this thread. */
  continuation?: ThreadHandoffContinuationChoice;
};

export type StartThreadEvacuationRequest = {
  targetInstanceId: string;
  targetLabel?: string;
  threads: ThreadEvacuationThread[];
  defaults: ThreadHandoffContinuationChoice;
  /** The window quits PwrAgent once every thread has moved. */
  quitWhenDone: boolean;
};

export type ThreadEvacuationThreadStatus =
  | "queued"
  | "summarizing"
  | "transferring"
  | "moved"
  | "failed"
  | "cancelled";

export type ThreadEvacuationThreadState = {
  backend: AppServerBackendKind;
  threadId: string;
  title?: string;
  handoffId: string;
  status: ThreadEvacuationThreadStatus;
  /** While summarizing or transferring: the handoff's latest progress. */
  progress?: ThreadHandoffProgress;
  result?: HandoffInstanceThreadResult;
  error?: string;
};

/** `running` until every thread settles; `partial` when any failed. */
export type ThreadEvacuationPhase = "running" | "done" | "partial" | "cancelled";

export type ThreadEvacuationSnapshot = {
  evacuationId: string;
  /** Monotonic snapshot counter for one run, so late IPC replies never regress live updates. */
  revision?: number;
  targetInstanceId: string;
  targetLabel?: string;
  phase: ThreadEvacuationPhase;
  quitWhenDone: boolean;
  startedAt: number;
  threads: ThreadEvacuationThreadState[];
};

export type ThreadEvacuationIdRequest = { evacuationId: string };

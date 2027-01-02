import type { CyberAccessProgram } from "../codex-daybreak";
import type { CodexSkillProfile } from "./codex-skill-profiles";
import type { SubAgentLens } from "../subagent-kind";
import type { ProjectForgeAutomation } from "../project-forge-automation";
import type { ToolAccountingTotals } from "../thread-tool-display";
import type { ThreadIncidentSummary } from "../thread-incident-summary";
import type { ThreadPricingDisplay } from "../thread-pricing-display";
import type { AppServerThreadTurnRecoveryStatus } from "../turn-recovery";
import type { ThreadGoalState, ThreadGoalView } from "./thread-goal";
import type {
  AutomationRunFailureReason,
  AutomationRunOutputDecision,
} from "./automations";
import type { ScheduledThreadAction } from "./scheduled-thread-actions";
import type {
  MessagingChannelKind,
  MessagingConversationKind,
} from "./messaging";
import type { CelestialIconAssignment, CelestialIconId } from "./celestial";
import type { StarMapArrangementEntry, StarMapIntakePhase } from "./star-map";
import type {
  FederationConnectionState,
  FederationPeerShutdown,
  FederationInstanceId,
  FederationTarget,
} from "./federation";
import type {
  PrSummary,
  RemoteThreadPin,
  NavigationIdentity,
  NavigationDirectoryGitRevisions,
  NavigationDirectoryGitStatusUpdatedNotification,
  NavigationThreadGitWorkingStateUpdatedNotification,
  ThreadPrAutoDispatchEventKind,
  ThreadLock,
  ThreadPrAutoDispatchPending,
  ThreadSubAgentSummary,
  LaunchpadWorkMode,
} from "./navigation";
import type {
  ThreadPricingSummary,
  ThreadSpendAlert,
  ThreadUsageLineRecord,
} from "../token-usage-pricing";
import type { ThreadToolIncidentNoticeState } from "./tool-output-incidents";

export type AppServerBuiltinBackendKind = "codex" | "claude";
export type AcpBackendId = `acp:${string}`;
export type AppServerBackendKind = AppServerBuiltinBackendKind | AcpBackendId;
export type AppServerBackendScope = AppServerBackendKind | "all";
export type ThreadExecutionMode = "default" | "auto" | "full-access";

export type ThreadIdentifier = string;

export type AppServerTextInputItem = {
  type: "text";
  text: string;
};

export type AppServerImageInputItem = {
  type: "image";
  /** User-visible filename / attachment label when available. */
  name?: string;
  url: string;
};

export type AppServerLocalImageInputItem = {
  type: "localImage";
  /** User-visible filename / attachment label when available. */
  name?: string;
  path: string;
};

export type AppServerPdfRenderProfile = "low" | "medium" | "high" | "actual";

/**
 * Explicit local-file reference supplied by the desktop composer. The main
 * process may classify and consume supported document types before forwarding
 * the turn to a backend.
 */
export type AppServerLocalFileInputItem = {
  type: "localFile";
  /** User-visible filename / attachment label when available. */
  name?: string;
  path: string;
  /** Best-effort MIME type inferred without reading the full file. */
  mimeType?: string;
  /** Size observed from the explicitly referenced local file. */
  sizeBytes?: number;
  /** Bounded preview included only for a validated, small UTF-8 text file. */
  textPreview?: string;
  /** True when textPreview contains only a prefix of the validated file. */
  textPreviewTruncated?: boolean;
  /** Rendering preference when this local file is classified as a PDF. */
  pdfRenderProfile?: AppServerPdfRenderProfile;
};

export type AppServerFileInputItem = {
  type: "file";
  name: string;
  mimeType: string;
  data: string;
  sizeBytes?: number;
  /** Rendering preference when this file is classified as a PDF. */
  pdfRenderProfile?: AppServerPdfRenderProfile;
};

export type AppServerSkillSummary = {
  name: string;
  description?: string;
  shortDescription?: string;
  path?: string;
  enabled?: boolean;
  scope?: string;
  /** Available through an explicit path mention outside the provider’s native skill catalog. */
  mentionOnly?: boolean;
  /** Owning plugin, `<plugin>@<marketplace>`, when the skill ships in one. */
  pluginId?: string;
  /**
   * Where the skill came from, in the terms of the thread that listed it.
   * No backend sends this. The surface that shows the skill derives it with
   * `classifySkillOrigin`, because only that surface knows which linked
   * directory is the thread's primary project and what it is called.
   */
  origin?: AppServerSkillOrigin;
};

export type AppServerSkillOriginKind =
  /** Inside one of the thread's linked directories. */
  | "project"
  /** A repository skill outside every linked directory. */
  | "repository"
  /** `~/.agents/skills`. */
  | "personal"
  /** `$CODEX_HOME/skills`. */
  | "codex-home"
  /** PwrAgent's own bundled skill root, `<PwrAgent root>/skills/bundled`. */
  | "pwragent"
  | "plugin"
  /** Bundled with Codex (`scope: "system"`). */
  | "built-in"
  | "admin"
  | "other";

export type AppServerSkillOrigin = {
  kind: AppServerSkillOriginKind;
  /** Chip text: a project label, a plugin name, or the kind's own name. */
  label: string;
  /** Index into the thread's linked directories, for `project`. */
  directoryIndex?: number;
  /** True when a `project` skill was found through the worktree checkout. */
  worktree?: boolean;
  /** The full `<plugin>@<marketplace>` id, for `plugin`. */
  pluginId?: string;
};

export type AppServerAvailableCommandSummary = {
  name: string;
  description?: string;
  aliases?: string[];
  /** The arguments the command takes, such as `[low|medium|high] [--fix]`. */
  argumentHint?: string;
  backend?: AppServerBackendKind;
  scope?: "backend" | "session";
  source?: "provider";
};

export type AppServerSkillInputItem = {
  type: "skill";
  name: string;
  path: string;
};

export type AppServerGranularApprovalPolicy = {
  granular: {
    sandbox_approval: boolean;
    rules: boolean;
    skill_approval: boolean;
    request_permissions: boolean;
    mcp_elicitations: boolean;
  };
};

export type AppServerApprovalPolicy = string | AppServerGranularApprovalPolicy;

export type AppServerReasoningSummary = "auto" | "concise" | "detailed" | "none";

export type AppServerTurnInputItem =
  | AppServerTextInputItem
  | AppServerImageInputItem
  | AppServerLocalImageInputItem
  | AppServerLocalFileInputItem
  | AppServerFileInputItem
  | AppServerSkillInputItem;

export type AppServerReviewPullRequestSnapshot = {
  pullRequest: AppServerReviewPullRequest;
  baseCommit: string;
  headCommit: string;
  mergeBaseCommit: string;
  capturedAt: number;
  /**
   * Repository-relative paths the merge-base-to-head diff changes, renames
   * listed as a deletion and an addition. Captured only for a review of
   * several pull requests, where it says which of them changed a finding's
   * file. Absent when it was not captured or the diff changes more paths than
   * `PULL_REQUEST_SET_CHANGED_PATHS_MAX`; absent is unknown, never "none".
   */
  changedPaths?: string[];
};

/** One pull request of a `pullRequests` review target. */
export type AppServerReviewPullRequestSetMember = {
  /** Attached PR URL, resolved on the owning instance at submission. */
  url: string;
  /** Owner-captured provenance. Incoming snapshots are never trusted. */
  snapshot?: AppServerReviewPullRequestSnapshot;
};

export type AppServerReviewTarget =
  | {
      type: "pullRequest";
      /** Attached PR URL, resolved on the owning instance at submission. */
      url: string;
      /** Owner-captured provenance. Incoming snapshots are never trusted. */
      snapshot?: AppServerReviewPullRequestSnapshot;
    }
  | {
      /**
       * Several attached pull requests of one repository, reviewed together
       * in one review. Only a PwrAgent-managed reviewer or Claude Code's
       * `/code-review` can take it: Codex's `review/start` takes one target.
       */
      type: "pullRequests";
      pullRequests: AppServerReviewPullRequestSetMember[];
    }
  | {
      /** A branch's changes, as Claude Code's `/code-review <branch>` reads them. */
      type: "branch";
      branch: string;
    }
  | {
      /** One file or folder, as Claude Code's `/code-review <path>` reads it. */
      type: "path";
      path: string;
    }
  | {
      type: "uncommittedChanges";
    }
  | {
      type: "baseBranch";
      branch: string;
    }
  | {
      type: "commit";
      sha: string;
      title: string | null;
    }
  | {
      type: "custom";
      instructions: string;
    };

export type AppServerReviewDelivery = "inline" | "detached";

export type AppServerReviewFinding = {
  title: string;
  body: string;
  confidence_score: number;
  priority?: number;
  /**
   * The kind of problem, as a short slug ("correctness", "efficiency").
   * Claude Code classifies findings this way instead of by priority.
   */
  category?: string;
  code_location: {
    absolute_file_path: string;
    line_range: {
      start: number;
      end: number;
    };
  };
};

/**
 * What a reviewer later reported about one of its own findings, by the
 * finding's index in the review's output. Claude Code re-reports a review's
 * findings this way after `/code-review --fix`, or after later work fixes them.
 */
export type AppServerReviewFindingOutcome = {
  index: number;
  outcome: "fixed" | "skipped" | "no_change_needed";
};

export type AppServerReviewOutput = {
  findings: AppServerReviewFinding[];
  overall_correctness: "patch is correct" | "patch is incorrect";
  overall_explanation: string;
  /**
   * The reviewer's own confidence, from 0 to 1, that `overall_correctness` is
   * the right verdict. Absent when the reviewer did not report one — readers
   * must render the verdict without a number rather than substituting zero.
   */
  overall_confidence_score?: number;
};

/** What a reviewer may name as the reason it could not review. */
export const REVIEW_COULD_NOT_RUN_REASONS = ["access_denied", "sandbox", "missing_context", "other"] as const;

/**
 * Why a review produced no verdict. `no_verdict` is PwrAgent's own reason:
 * the reviewer finished without submitting a result or reporting why.
 */
export type AppServerReviewCouldNotRunReason = (typeof REVIEW_COULD_NOT_RUN_REASONS)[number] | "no_verdict";

/**
 * A review that did not happen. It is not a verdict: it never counts as a
 * completed review, and it carries no findings.
 */
export type AppServerReviewCouldNotRun = {
  reason: AppServerReviewCouldNotRunReason;
  explanation: string;
};

/**
 * Identity of the pull request a review was about. Deliberately carries no
 * check, review, or merge status: this is frozen at review start and a status
 * frozen alongside it would still be painting last month's CI result today.
 * Callers that want live status look the PR up by this identity.
 */
export type AppServerReviewPullRequest = {
  /** Forge host that owns the PR namespace, e.g. "github.com". */
  provider: string;
  org: string;
  repo: string;
  number: number;
  url: string;
  title?: string;
  headRefName?: string;
  baseRefName?: string;
};

/**
 * Where a review ran, captured when it started. A thread can link several Git
 * directories and a review runs in exactly one of them, so this belongs to the
 * review artifact rather than to the thread's ambient state — the same reason
 * `reviewer` does. Resolving it at render time would relabel a month-old card
 * with today's workspace and today's pull requests.
 */
export type AppServerReviewContext = {
  /** Absolute workspace the review ran in — the `cwd` on StartReviewRequest. */
  workspacePath: string;
  /** Linked-directory label for `workspacePath`, e.g. "PwrAgent". */
  projectLabel?: string;
  /** Repository checkout when `workspacePath` is one of its worktrees. */
  repositoryPath?: string;
  /**
   * Branch checked out in `workspacePath` at start. Absent when there was no
   * branch to read — a commit target, or a detached HEAD.
   */
  gitBranch?: string;
  /**
   * Base the diff was taken against, when the target named one. Lets a reader
   * tell a review against the PR's own base from one against an override.
   */
  baseBranch?: string;
  /**
   * Commit checked out in `workspacePath` at start — the tip of the work the
   * review looked at. A branch name alone does not identify a diff: the branch
   * moves, and a reader coming back to the card later has no way to tell which
   * state was reviewed. Absent when Git could not be read, which includes a
   * remote workspace and a commit target that already names its own subject.
   */
  headCommit?: string;
  /**
   * Tree of the working tree the review read, on top of `headCommit`: what a
   * commit of every staged, unstaged, and untracked change would record.
   * Present only for a review of the checkout's uncommitted changes, when it
   * had some. It lets the commit that later records those changes count as
   * reviewed. See docs/pr-review-readiness.md.
   */
  reviewedTree?: string;
  /**
   * Merge base of `baseBranch` and `headCommit` — the commit the reviewed diff
   * starts from. Only a base-branch review has one: an uncommitted-changes
   * review diffs against `headCommit` itself, and naming a second commit there
   * would invent a range the reviewer never looked at.
   */
  baseCommit?: string;
  pullRequestSnapshot?: AppServerReviewPullRequestSnapshot;
  /**
   * The pull request open on `gitBranch` in this workspace at start.
   *
   * `null` means the branch was checked and carried none. Absent means no
   * check was possible — there was no branch, or no PR data had been fetched.
   * The two are not interchangeable: one is an answer, the other is a gap.
   *
   * Never a list. A pull request that is not on the reviewed branch is not
   * evidence about the reviewed diff, and printing the thread's other PRs here
   * would imply a connection that does not exist.
   *
   * A review whose command named its pull requests (`/code-review 12,13`)
   * names those instead of the checked-out branch's. When it named several,
   * this is the first and `pullRequests` holds them all.
   */
  pullRequest?: AppServerReviewPullRequest | null;
  /**
   * Every pull request a review of several named, in the order named. Absent
   * for a review of one. A reviewer that reports one set of findings for all
   * of them does not say which pull request each finding belongs to, so the
   * card names them together rather than splitting the findings by guess.
   */
  pullRequests?: AppServerReviewPullRequest[];
  /**
   * The captured snapshot of each pull request a `pullRequests` target
   * reviewed, in the order the reviewer read them. A snapshot's
   * `changedPaths` tag each finding with the pull requests that changed its
   * file (`reviewFindingPullRequests`).
   */
  pullRequestSnapshots?: AppServerReviewPullRequestSnapshot[];
};

export type LinkedDirectorySummary = {
  id: string;
  label: string;
  /**
   * Canonical repository/local checkout path used for grouping and Local mode.
   * For Worktree entries this is the repository checkout, not the current
   * thread command CWD.
   */
  path: string;
  /**
   * Active worktree checkout path when kind is "worktree". Thread-scoped
   * commands, VS Code, and terminal launches should prefer this over path.
   */
  worktreePath?: string;
  /** Adopted worktrees are borrowed; thread archival must not remove them.
   * Absent on legacy entries, which retain their existing cleanup behavior.
   */
  worktreeOwnership?: "external";
  /** Scratch root identified by the thread's owning profile during navigation projection. */
  scratchWorkspaceRoot?: string;
  /** Best-effort branch observed for this linked directory/worktree. */
  gitBranch?: string;
  kind: "local" | "worktree";
  /**
   * The checkout's origin as `host/owner/repo`, stamped by the owning
   * instance's navigation projection from its directory Git status. Paths
   * name a checkout on one machine only; this is how a viewer with no
   * checkout of its own still knows which repository a peer's thread is in.
   * Absent when the owner has no cached status for the path, or is too old
   * to send one.
   */
  repositoryKey?: string;
  /** The checkout's configured fetch remotes, in the same form. */
  repositoryKeys?: string[];
};

export type WorktreeSnapshotState =
  | "present"
  | "archived"
  /** An idle thread's checkout, removed after this snapshot; the thread stays
   * in the lists and the next send puts the checkout back. */
  | "hibernated"
  | "restored"
  | "unavailable";

export type WorktreeSnapshotSummary = {
  id: string;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  worktreePath: string;
  repositoryPath: string;
  snapshotRef: string;
  snapshotCommit: string;
  sourceBranch?: string;
  sourceHead?: string;
  createdAt: number;
  archivedAt?: number;
  /** When an idle checkout was hibernated. Set with state "hibernated". */
  hibernatedAt?: number;
  /** What a hibernation saved, for the thread card: uncommitted files and
   * their size, and the ignored output folders removed with the checkout. */
  changedFileCount?: number;
  changedBytes?: number;
  removedOutput?: string[];
  restoredAt?: number;
  /**
   * Set when a restore could not put the checkout back on its branch and
   * left it on a detached HEAD at the saved commit instead: the branch is
   * checked out in another worktree (`checkedOutAt`), has moved, or is gone.
   */
  detachedFrom?: {
    branch: string;
    head: string;
    reason: "in-use" | "moved" | "missing";
    checkedOutAt?: string;
  };
  /** Physical checkout successfully recreated by restore, for shared-owner reuse. */
  restoredCheckoutIdentity?: { device: string; inode: string; birthtimeNs: string; gitDirectory: string };
  state: WorktreeSnapshotState;
  ignoredFilesExcluded: boolean;
  unavailableReason?: string;
};

export type CodexEnvironmentExecutionTarget = "local" | "remote";

export type CodexEnvironmentAction = {
  shell?: "powershell";
  id: string;
  name: string;
  icon?: string;
  command: string;
};

/**
 * A single invocation of a Codex environment action. Multiple runs can be
 * alive at once on the same thread (e.g. "Start" + "E2E Tests" + "Unit
 * Tests" running in parallel). Each run has a unique `runId` so output
 * snapshots and exit events can be attributed to the right invocation
 * even when the run order interleaves.
 */
export type CodexEnvironmentActionRun = {
  /** Unique per invocation. Generated at action-start time in the backend. */
  runId: string;
  /** Which configured action this is a run of (matches CodexEnvironmentAction.id). */
  actionId: string;
  actionName: string;
  /** The environment this invocation started in, independent of later selections. */
  environmentId?: string;
  environmentName?: string;
  command: string;
  status: "started" | "exited" | "failed";
  pid?: number;
  startedAt: number;
  exitedAt?: number;
  exitCode?: number;
  exitSignal?: string;
  durationMs?: number;
  output?: string;
  /**
   * User-requested process-tree shutdown. While status remains "started",
   * this means PwrAgent has already sent a signal and is waiting for the
   * process close callback to report the final exit details.
   */
  terminationRequestedAt?: number;
  terminationMode?: "stop" | "terminate";
};

export type CodexThreadEnvironmentRuntime = {
  /** Absent when no environment is selected but this thread retains action runs. */
  environmentId?: string;
  environmentName?: string;
  executionTarget: CodexEnvironmentExecutionTarget;
  selectedActionIdByEnvironmentId?: Record<string, string>;
  /**
   * CWD used when this environment runtime was selected or last launched.
   * This is persisted runtime state and can become stale after workspace
   * handoff. New commands should use the current thread workspace path
   * (LinkedDirectorySummary.worktreePath/path, or an explicit Run request cwd)
   * and then update this value.
   */
  cwd?: string;
  setupStatus?: "skipped" | "completed" | "failed";
  setupCommand?: string;
  setupOutput?: string;
  setupExitCode?: number;
  setupDurationMs?: number;
  setupStartedAt?: number;
  setupFinishedAt?: number;
  /**
   * When the operator resolved the failure prompt this runtime raised — by
   * continuing anyway, or by the thread moving on without them.
   *
   * `setupStatus: "failed"` and a failed entry in `actionRuns` are permanent
   * historical facts: nothing ever rewrites them, and the transcript keeps its
   * own `codex-environment-setup-*` activity entry with the same output. The
   * decision prompt they raise is not permanent, so it needs its own state.
   * Without this the prompt was suppressed only by the thread having messages,
   * which is also false while a thread hydrates — so it came back on every
   * open, weeks later, until the transcript finished loading.
   *
   * A failure that happens *after* this timestamp raises the prompt again.
   */
  setupFailureAcknowledgedAt?: number;
  /**
   * Non-secret toolchain environment captured after a successful local
   * Codex environment setup. Used by PwrAgent to start local Codex
   * app-server threads with the same PATH/version-manager context.
   */
  shellEnvironment?: Record<string, string>;
  actions?: CodexEnvironmentAction[];
  /**
   * Live + recently-finished action invocations on this thread, oldest
   * first. Multiple runs can be present simultaneously when parallel
   * actions (Start + Test, E2E + Unit, etc.) are kicked off. Capped
   * server-side; oldest non-running entries are evicted first when the
   * cap is exceeded.
   */
  actionRuns?: CodexEnvironmentActionRun[];
  sourcePath?: string;

  // --- Legacy fields, preserved for read-compatibility with overlay rows
  // persisted before the multi-instance refactor. NEW code MUST NOT read
  // these; on read, BackendRegistry normalises them into a synthesised
  // single-element actionRuns array. They are not written by current
  // code, so they will eventually disappear from disk as runtimes get
  // rewritten.
  /** @deprecated read via `actionRuns` */
  actionId?: string;
  /** @deprecated read via `actionRuns` */
  actionName?: string;
  /** @deprecated read via `actionRuns` */
  actionCommand?: string;
  /** @deprecated read via `actionRuns` */
  actionStatus?: "started" | "exited" | "failed";
  /** @deprecated read via `actionRuns` */
  actionPid?: number;
  /** @deprecated read via `actionRuns` */
  actionStartedAt?: number;
  /** @deprecated read via `actionRuns` */
  actionExitedAt?: number;
  /** @deprecated read via `actionRuns` */
  actionExitCode?: number;
  /** @deprecated read via `actionRuns` */
  actionExitSignal?: string;
  /** @deprecated read via `actionRuns` */
  actionDurationMs?: number;
  /** @deprecated read via `actionRuns` */
  actionOutput?: string;
};

/** Maximum entries kept in `actionRuns`. Running entries are never evicted. */
export const CODEX_ENVIRONMENT_ACTION_RUNS_MAX = 10;

export type AppServerThreadTitleSource = "explicit" | "derived" | "fallback";

/**
 * The provenance a rename is allowed to announce.
 *
 * `fallback` is absent on purpose. In a thread summary it means "this thread
 * has no name yet", which is why `ThreadChip`, the quit dialog, and the
 * federated summary cache all read it as "show something else instead". A
 * rename carries a name, so announcing one as `fallback` tells every consumer
 * to discard the very title being announced. The ACP prompt-derived stopgap
 * does store `fallback` against its own session — there it means "replaceable
 * by a better title", a different question — and that value must not reach
 * the wire.
 */
export type AppServerRenamedTitleSource = Exclude<
  AppServerThreadTitleSource,
  "fallback"
>;

/**
 * Read the provenance off a rename notification.
 *
 * Both recorders need this and neither can trust its input: the renderer reads
 * payloads a federated peer built, and a peer on another build can send
 * anything. Silence means `explicit` — that is what every consumer assumed
 * before the field existed, and it is what a provider-forwarded rename still
 * means, since no provider reports provenance.
 */
export function normalizeRenamedTitleSource(
  value: unknown,
): AppServerRenamedTitleSource {
  return value === "derived" ? "derived" : "explicit";
}

export type AppServerThreadStatus = "active" | "idle" | "notLoaded" | "systemError" | "unknown";

/**
 * A live command owned by the agent backend, not a PwrAgent environment
 * action. Codex reports background terminals; Claude reports its running
 * tasks (shell commands and sub-agents) in the same shape.
 */
export type AppServerBackgroundTask = {
  itemId: string;
  /** Opaque backend handle (Codex session, Claude task id); never an OS PID. */
  processId: string;
  command: string;
  cwd: string;
  osPid?: number;
  cpuPercent?: number;
  memoryKb?: number;
  /** Absent for a shell command. */
  kind?: "command" | "agent" | "task";
  /** A sub-agent's type, such as `general-purpose`. */
  agentType?: string;
  /** The task's latest progress line, as its backend reported it. */
  progress?: string;
  /**
   * Claude only: the task runs after the call that started it, and Claude
   * continues the thread when it ends. A foreground task ends with its turn.
   */
  background?: boolean;
  /** When this process first saw the task. */
  startedAt?: number;
};

/**
 * A turn a backend scheduled in its own session and will start by itself:
 * Antigravity's schedule, Claude Code's dynamic /loop wake-up (`ScheduleWakeup`) or a session cron
 * (`CronCreate`). It lives in the backend's process and ends with it, and
 * only the backend's agent can cancel it.
 */
export type AppServerBackendWake = {
  /** The backend's own id for the wake. */
  id: string;
  origin: "loop_wakeup" | "cron" | "antigravity_schedule";
  /** 5-field cron in the owner's local time. Empty until the backend reports it. */
  schedule: string;
  /** The backend's own wording for a recurring schedule, such as `every 5 minutes`. */
  humanSchedule?: string;
  recurring: boolean;
  /** What the backend sends itself when the wake fires. */
  prompt: string;
  /** Why the agent chose this delay. */
  reason?: string;
  /** The next fire time, when the backend reported one that is still ahead. */
  nextFireAt?: number;
  /** When this process first saw the wake. */
  createdAt?: number;
};

/** Provider provenance carried by a native Codex `spawn_agent` thread. */
export type CodexNativeSubAgentProvenance = {
  parentThreadId: ThreadIdentifier;
  depth?: number;
  /** The name the parent chose, as a path: `/root/breakfast_politics`. */
  agentPath?: string;
  agentNickname?: string;
  agentRole?: string;
};

/**
 * A native Codex worker grouped under its ordinary parent for on-demand
 * navigation disclosure. It is intentionally not a navigable thread row.
 */
export type CodexNativeSubAgentSummary = {
  threadId: ThreadIdentifier;
  title: string;
  createdAt?: number;
  updatedAt?: number;
  threadStatus?: AppServerThreadStatus;
  depth?: number;
  /**
   * The worker's name, resolved by `codexNativeSubAgentName`: its path
   * segment, else Codex's nickname. The field keeps its older name because
   * navigation snapshots carry it to peers.
   */
  agentNickname?: string;
  agentRole?: string;
};

export type AppServerAcpSessionRuntimeState = {
  configValues?: Record<string, string>;
  currentModeId?: string;
  currentModelId?: string;
  reasoningEffort?: string;
  updatedAt?: number;
};

/**
 * Snapshot of local git working-tree state for a thread's working
 * directory: uncommitted change totals plus commits that exist on no
 * remote ref. Computed by the thread directory enricher alongside
 * `observedGitBranch`; absent when the directory is not a git checkout
 * or the probe failed.
 */
export type ThreadGitWorkingState = {
  /** Files with staged or unstaged modifications vs HEAD, plus untracked files. */
  dirtyFiles: number;
  /** Added lines across staged + unstaged changes vs HEAD. */
  dirtyAdditions: number;
  /** Removed lines across staged + unstaged changes vs HEAD. */
  dirtyDeletions: number;
  /** Untracked files. */
  untrackedFiles: number;
  /** Local commits not present on any remote ref (0 when no remotes). */
  unpushedCommits: number;
  /** Best-effort git-derived branch this work appears to be based on. */
  baseBranch?: string;
  /** Canonical host/owner/repo of the remote owning `baseBranch`, when remote-tracking. */
  baseRepository?: string;
  /** Merge-base commit between HEAD and `baseBranch`. */
  baseCommit?: string;
  /** Current tip commit of `baseBranch` when probed. */
  baseTipCommit?: string;
  /** Commits on `baseBranch` after `baseCommit`; > 0 means this work is behind its base. */
  baseBehindCommitCount?: number;
  /** Commits on HEAD after `baseCommit`. */
  baseAheadCommitCount?: number;
  /**
   * Files HEAD's commits change since `baseCommit` (`git diff baseCommit HEAD`):
   * what a pull request from this branch would show. Uncommitted work is not
   * included. Absent when HEAD is not ahead of its base or the diff failed.
   */
  baseDiffFiles?: number;
  /** Added lines in the same committed diff as `baseDiffFiles`. */
  baseDiffAdditions?: number;
  /** Removed lines in the same committed diff as `baseDiffFiles`. */
  baseDiffDeletions?: number;
  /** True when `baseBranch` has commits after `baseCommit`. */
  isBehindBase?: boolean;
  /** The matching branch on the fork parent's remote, when it differs from the selected base ref. */
  upstreamBranch?: string;
  /** Commits on `upstreamBranch` that HEAD does not have. */
  upstreamBehindCommitCount?: number;
  /** Local Git comparison of provider-observed PR commits, independent of this worktree's HEAD. */
  prBaseDrifts?: Array<{ baseSha: string; headSha: string; behind: number; ahead: number }>;
  /** Current HEAD commit OID when probed; matched against merged PR heads to detect landed branches. */
  headCommit?: string;
};

export type CodexInternalSubAgentProvenance = {
  kind: "guardian_review" | "subAgentReview";
  parentThreadId?: string;
};

export type AppServerThreadSummary = {
  /** Latest owner-observed context fill, independent of cumulative token usage. */
  contextWindow?: { totalTokens: number; modelContextWindow: number };
  id: ThreadIdentifier;
  title: string;
  titleSource: AppServerThreadTitleSource;
  /** Current backend runtime status when exposed by the thread-list protocol. */
  threadStatus?: AppServerThreadStatus;
  /** Provider-owned pin, independent of PwrAgent's per-directory pin rank. */
  isPinned?: boolean;
  summary?: string;
  projectKey?: string;
  createdAt?: number;
  updatedAt?: number;
  archivedAt?: number;
  archiveRetentionStartedAt?: number;
  archiveRetentionProtectedReason?: string;
  linkedDirectories: LinkedDirectorySummary[];
  gitBranch?: string;
  gitOriginUrl?: string;
  observedGitBranch?: string;
  gitWorkingState?: ThreadGitWorkingState;
  source: AppServerBackendKind;
  executionMode?: ThreadExecutionMode;
  model?: string;
  serviceTier?: string;
  reasoningEffort?: string;
  fastMode?: boolean;
  cyberAccessProgram?: CyberAccessProgram;
  acpRuntime?: AppServerAcpSessionRuntimeState;
  /** Owner-local ACP session with a verified HTTP Job Monitor catalog refresh. */
  jobMonitorCreationControl?: true;
  workspaceHandoff?: {
    available: boolean;
    unavailableReason?: string;
  };
  /** Set by the owner's selected-detail read when the worktree folder is gone. */
  workspaceMissing?: ThreadMissingWorkspace;
  /** Set by the owner's selected-detail read while the worktree is hibernated
   * and comes back on the next send. A failed restore reports workspaceMissing. */
  workspaceHibernated?: ThreadHibernatedWorkspace;
  codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
  worktreeSnapshots?: WorktreeSnapshotSummary[];
  /** Native Codex provenance when this summary itself is a spawned worker. */
  codexNativeSubAgent?: CodexNativeSubAgentProvenance;
  /** Internal Codex sub-agent provenance (Guardian auto-review or Codex-spawned review). */
  codexInternalSubAgent?: CodexInternalSubAgentProvenance;
  /**
   * Native Codex workers grouped below this ordinary parent. Rendered only
   * through the parent-scoped, on-demand Sub-agents disclosure.
   */
  codexNativeSubAgents?: CodexNativeSubAgentSummary[];
};

export type AppServerItemTimes = {
  startedAtMs?: number;
  completedAtMs?: number;
};

export type AppServerMemoryCitation = {
  entries: Array<{ path: string; lineStart: number; lineEnd: number; note: string }>;
  threadIds: string[];
};

export type AppServerThreadMessage = AppServerItemTimes & {
  memoryCitation?: AppServerMemoryCitation;
  id: string;
  role: "user" | "assistant";
  text: string;
  /** Codex async questions are agent messages, not blocking server requests. */
  delivery?: "async";
  questions?: Array<{ title: string; options: string[] | null }>;
  parts?: AppServerThreadMessagePart[];
  origin?: AppServerThreadMessageOrigin;
  createdAt?: number;
};

/** Display-only metadata. Full instructions stay in the admitted input and transcript. */
export type ThreadIncomingWorkSummary = {
  recipientTitle?: string;
  messages: { origin: AppServerThreadMessageOrigin; preview: string }[];
  omittedMessageCount: number;
};

export type AppServerThreadMessageOriginKind =
  | "agent"
  | "automation"
  | "messaging"
  | "pwragent"
  | "sub-agent";

export type AppServerThreadMessageOrigin = {
  kind: AppServerThreadMessageOriginKind;
  /** Host-owned causal source. A continuation keeps its own kind; this is not a new human message. */
  causalMessagingSource?: MessagingCausalSourceRef;
  /** Messaging caused the turn, but no single transferable source is established. */
  causalMessagingAmbiguous?: boolean;
  /**
   * Messaging cleared this contact to reply to a Full Access thread. Without
   * it, the thread's owner refuses to run a contact's message with Full
   * Access. Used at admission only, never kept in a transcript.
   */
  fullAccessCleared?: true;
  /** Durable cross-thread prerequisite admission. */
  dependencyId?: string;
  stackNotice?: import("./thread-system-messages").StackNotice;
  systemReason?: "monitor-job-suggestion" | "thread-correspondence" | "app-restart" | "compaction-recovery" | "stack-notice" | "auto-compaction" | "turn-recovery" | "thread-handoff" | "dependency-notice";
  /** Sequence in the sender's durable correspondence log, scoped to this message ID. */
  correspondenceRevision?: number;
  /**
   * The operator sent this agent-routed message by acting on a to-do card,
   * so a paused project's refusal of messages from other threads skips it.
   */
  operatorApproved?: boolean;
  sourceThread?: {
    /** Sender correspondence message, when PwrAgent has a durable breadcrumb. */
    messageId?: string;
    /** Exact invoking turn and its known root. Attribution only; confers no authority. */
    turnId?: string;
    rootTurnId?: string;
    backend: AppServerBackendKind;
    /** Durable owner identity when the source thread belongs to another instance. */
    instanceId?: FederationInstanceId;
    /** Hydrated owner label so provenance stays useful without mounting the source thread. */
    instanceLabel?: string;
    /** Hydrated owner identity icon, matching remote thread rows. */
    celestialIcon?: CelestialIconId;
    threadId: ThreadIdentifier;
    title?: string;
  };
  /**
   * The operator ran a to-do card's action, and the card's agent-written prompt
   * is this message. Display and lookup text only: peer-asserted, never a link.
   */
  threadTodo?: { id: string; title?: string };
  messaging?: {
    platform: MessagingChannelKind;
    sourceUrl?: string;
    surface: {
      id: string;
      kind: MessagingConversationKind;
      title?: string;
      parentTitle?: string;
      ancestorTitle?: string;
    };
    actor: {
      platformUserId: string;
      displayName?: string;
      phoneNumber?: string;
      username?: string;
    };
  };
  subAgent?: {
    kind: "monitor";
    monitorId: string;
    task: string;
    outcome: "success" | "failure" | "cancelled";
    summary: string;
  };
  /**
   * PwrAgent sent this message when a review started with auto-fix finished.
   * Display text only: the review's id and title as the owner recorded them.
   */
  reviewAutoFix?: { reviewId: string; title?: string; findingCount: number };
  /**
   * Several waiting messages that reached the thread as this one input (a
   * combined delivery), in delivery order: each one's own origin, when it
   * arrived, and how many input items it took after the line naming its
   * sender. Display only, and never any of their text.
   */
  deliveredMessages?: Array<{
    origin: AppServerThreadMessageOrigin;
    receivedAt: number;
    inputItemCount: number;
  }>;
  prAutomation?: {
    kind: "auto-fix" | "watch";
    prKey: string;
    prNumber: number;
    prTitle?: string;
    failedCheckUrl?: string;
    headSha: string;
    eventKinds?: ThreadPrAutoDispatchEventKind[];
    /** `dequeued`: the merge queue removed the PR its merge watch waited on. */
    outcome?: "success" | "failure" | "merged" | "closed" | "dequeued";
  };
};

export type MessagingCausalSourceRef = {
  /** Opaque profile-database identity, distinct even for profiles sharing a harness. */
  ownerId: string;
  requestId: string;
  /** Configured connection on the authenticated messaging owner. */
  connectionId?: string;
  /** Stable actor/agent/surface scope, used only to detect conflicting grouped inputs. */
  surfaceSelector?: string;
  /** Messaging owner, which can differ from the thread owner. */
  instanceId?: FederationInstanceId;
};

export type AppServerThreadTextPart = {
  type: "text";
  text: string;
};

export type AppServerThreadImagePart = {
  type: "image";
  url: string;
  alt?: string;
  /**
   * Canonical local source URL when this image was discovered from a Markdown
   * link. The renderer uses it to make the original link open the same image
   * in PwrAgent rather than delegating it to an external editor.
   */
  sourceUrl?: string;
  /**
   * The image's pixel size as a browser reports it (`naturalWidth` and
   * `naturalHeight`, JPEG EXIF orientation applied), read by the owner from
   * the cached file's header. Renderers size the image's frame from it before
   * the bytes load, so the transcript does not shift when they arrive.
   * Absent when the owner could not read it or predates these fields.
   */
  width?: number;
  height?: number;
  /**
   * Set when the owner could not obtain the image's bytes, such as a PwrSnap
   * resource whose MCP session has ended. Renderers show this text in place
   * of the image and never load `url`.
   */
  unavailableReason?: string;
};

export type AppServerThreadFilePart = {
  /** Native Codex audio source. A file ID alone has no playback endpoint. */
  audio?: { url?: string; fileId?: string };
  type: "file";
  name: string;
  mimeType?: string;
  sizeBytes?: number;
  /**
   * The owner's retained copy of a sent attachment, under the thread's
   * immutable asset store. Absolute and owner-local: only the owning
   * instance can read it, and it is absent for parts the owner never kept.
   */
  path?: string;
};

export type AppServerThreadMessagePart =
  | AppServerThreadTextPart
  | AppServerThreadImagePart
  | AppServerThreadFilePart;

/** Partial answers are interim output; only final identifies a terminal answer. */
export type AppServerTranscriptPhase = "commentary" | "partial" | "final";

export type AppServerThreadTurnStatus =
  | "in_progress"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

/**
 * Why a model provider refused to deliver a response. Today the only kind is
 * a content filter: the Responses API ends the response with
 * `response.incomplete` and `incomplete_details.reason: "content_filter"`.
 */
export type ProviderResponseBlock = "contentFilter";

export type AppServerThreadTurnMetadata = {
  /** Present on the terminal failure activity, never copied onto every transcript row. */
  error?: import("../turn-error").ThreadTurnError;
  id: string;
  /** Server-reported attribution. Null or absent means unknown. */
  rootTurnId?: string | null;
  status?: AppServerThreadTurnStatus;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
};

export type AppServerThreadMessageEntry = AppServerThreadMessage & {
  type: "message";
  phase?: AppServerTranscriptPhase;
  turn?: AppServerThreadTurnMetadata;
};

/**
 * A live transcript message that must never be added to a thread replay.
 * Consumers may replace its active value or retain bounded, in-memory settled
 * segments alongside replay entries. They must discard those segments on
 * reload, compaction, or cache eviction.
 */
export type AppServerTransientThreadMessageEntry = AppServerThreadMessage & {
  type: "transientMessage";
  phase?: AppServerTranscriptPhase;
  turn?: AppServerThreadTurnMetadata;
};

export type AppServerThreadActivityStatus =
  | "in_progress"
  | "completed"
  | "failed"
  | "cancelled";

export type AppServerCommandAction =
  | "read"
  | "listFiles"
  | "search"
  | "unknown";

export type AppServerSource = {
  id?: string;
  sourceType?: string;
  url?: string;
  title?: string;
  providerMetadata?: Record<string, unknown>;
};

export type AppServerThreadFileChangeKind = "add" | "delete" | "update";

export type AppServerThreadFileDiffRef = {
  source: "live" | "thread";
  key: string;
  threadId: string;
  entryId: string;
  detailId: string;
  backend?: AppServerBackendKind;
};

export type AppServerThreadFileDiff = {
  kind: AppServerThreadFileChangeKind;
  diff: string;
  diffRef?: AppServerThreadFileDiffRef;
  diffRefs?: AppServerThreadFileDiffRef[];
  additions: number;
  removals: number;
  omittedReason?: string;
  originalLength?: number;
};

export type AppServerThreadCommandDetail = {
  displayCommand: string;
  rawCommand?: string;
  /** The provider retained a nonempty command result. Resolve the activity before displaying it. */
  outputDeferred?: true;
  source?: "shell" | "tool" | "agent";
  cwd?: string;
  output?: string;
  exitCode?: number;
  durationMs?: number;
  /** Structured lifecycle data for delegated agent work. */
  subAgent?: AppServerThreadSubAgentCallDetail;
};

export type AppServerThreadSubAgentCallDetail = {
  backend: AppServerBackendKind;
  origin: "codex-native" | "pwragent";
  /**
   * `complete` and `interrupt` come from Codex `subAgentActivity` reports: the
   * worker finished or was interrupted on its own, which no tool call did.
   */
  operation:
    | "spawn"
    | "wait"
    | "send_input"
    | "resume"
    | "close"
    | "complete"
    | "interrupt"
    | "unknown";
  agents: Array<{
    threadId: string;
    name?: string;
    status?: string;
    message?: string;
  }>;
  model?: string;
  reasoningEffort?: string;
  fastMode?: boolean;
};

export type AppServerThreadBrowserUseHandoffReason =
  | "authentication"
  | "captcha"
  | "user_requested"
  | "other";

export type AppServerThreadBrowserUseWebMcpTool = {
  name: string;
  title?: string;
  sourceHostname?: string;
};

export type AppServerThreadBrowserUseDetail = {
  backend?: string;
  browserFamily?: string;
  browserId?: string;
  url?: string;
  tabId?: string;
  handoffReason?: AppServerThreadBrowserUseHandoffReason;
  cloudHandoff?: boolean;
  sessionEnded?: boolean;
  screenshotUrl?: string;
  webMcpTools?: AppServerThreadBrowserUseWebMcpTool[];
};

export type AppServerThreadBrowserUsePresentation = {
  /** True when rendered from a standalone ::browser-complete marker with no matched browser activity. */
  standalone?: boolean;
  /** Matched headline from ::browser-complete or derived browser title. */
  title: string;
  surfaceLabel?: string;
  backend?: string;
  browserFamily?: string;
  browserId?: string;
  url?: string;
  handoffReason?: AppServerThreadBrowserUseHandoffReason;
  cloudHandoff?: boolean;
  sessionEnded?: boolean;
  screenshotUrl?: string;
  stepCount: number;
  webMcpTools?: AppServerThreadBrowserUseWebMcpTool[];
  /** True when the activity batch also includes non-browser tool details. */
  hasNonBrowserDetails?: boolean;
  /** True when browser details in the batch span multiple distinct browser surfaces. */
  ambiguousSurface?: boolean;
};

export type AppServerThreadGuardianReviewDetail = {
  reviewId: string;
  threadId: string;
  turnId?: string;
  status: "in_progress" | "approved" | "denied" | "timed_out" | "aborted";
  actionSummary: string;
  riskLevel?: string;
  userAuthorization?: string;
  rationale?: string;
  decisionSource?: string;
  /**
   * Serialized snake_case `GuardianAssessmentEvent` accepted by
   * `thread/approveGuardianDeniedAction` when this denial is operator-overrideable.
   */
  approvalEvent?: Record<string, unknown>;
};

export type AppServerThreadImageGenerationDetail = {
  status: string;
  revisedPrompt?: string;
  savedPath?: string;
  transparentBackground?: boolean;
  failureMessage?: string;
};

export type AppServerThreadArtifactChange =
  | "created"
  | "updated"
  | "unchanged"
  | "read"
  | "opened"
  | "deleted"
  | "touched";

export type AppServerThreadArtifactDetail = {
  id?: string;
  url: string;
  title?: string;
  version?: string;
  change: AppServerThreadArtifactChange;
  pageName?: string;
};

/**
 * Entry-level artifact ref carried on an activity entry so turn-end artifact
 * cards and Details › Changes › Artifacts stay complete even when collapsed
 * history arrives with `detailsRef` and no inline details.
 */
export type AppServerThreadArtifactRef = AppServerThreadArtifactDetail & {
  touchedAt?: number;
};

export type AppServerResourceOwner = {
  server: string;
  /** Environment on the originating native Codex MCP call. */
  environmentId?: string;
  /** Distinguishes server-local resources when the upstream owner cannot be verified. */
  sourceKey?: string;
  /** Older transcripts used the requested gateway connection as a deduplication key. */
  connectionId?: string;
};

export type AppServerThreadOutputFile =
  | (AppServerResourceOwner & { kind: "resource"; uri: string; name: string; mimeType?: string; title?: string })
  | { kind: "projectDocument"; documentId: string; name: string };

/**
 * Marks a Codex `sleep` item. The duration is what the agent asked for, not
 * time measured on a clock: an interrupted sleep ends before it.
 */
export type AppServerThreadSleepDetail = {
  requestedDurationMs?: number;
  /**
   * Built from a history read, which has no item lifecycle: it shows the
   * sleep was requested, not how it ended. A live start, end, or
   * cancellation outranks it.
   */
  replayed?: true;
};

export type AppServerThreadActivityDetail = AppServerItemTimes & {
  hookRunId?: string;
  id: string;
  kind: "read" | "write" | "command";
  label: string;
  images?: AppServerThreadImagePart[];
  markdown?: string;
  path?: string;
  url?: string;
  status?: AppServerThreadActivityStatus;
  command?: AppServerThreadCommandDetail;
  fileDiff?: AppServerThreadFileDiff;
  mcpAppResourceUri?: string;
  browserUse?: AppServerThreadBrowserUseDetail;
  guardianReview?: AppServerThreadGuardianReviewDetail;
  imageGeneration?: AppServerThreadImageGenerationDetail;
  artifact?: AppServerThreadArtifactDetail;
  sleep?: AppServerThreadSleepDetail;
  /** Origin of Claude output metadata, retained for task notifications after a resume. */
  outputSource?: AppServerResourceOwner | "project_write";
  outputFiles?: AppServerThreadOutputFile[];
};

export type AppServerThreadActivityEntry = AppServerItemTimes & {
  hookPrompt?: true;
  type: "activity";
  id: string;
  summary: string;
  createdAt?: number;
  tone?: "warning";
  status?: AppServerThreadActivityStatus;
  details: AppServerThreadActivityDetail[];
  /** Artifact refs touched by this activity; survives collapsed `detailsRef`. */
  artifacts?: AppServerThreadArtifactRef[];
  /** Enriched Codex Browser Use presentation for transcript rendering. */
  browserUse?: AppServerThreadBrowserUsePresentation;
  /** Exact provider item IDs for a group that can be reloaded independently. */
  itemIds?: string[];
  /** Owner-prepared collapsed history; resolve before expanding its details. */
  detailsRef?: {
    backend: AppServerBackendKind;
    threadId: string;
    turnId: string;
    entryId: string;
    revision: string;
    itemIds?: string[];
  };
  turn?: AppServerThreadTurnMetadata;
  usageLine?: ThreadUsageLineRecord;
};

export type GetThreadFileDiffRequest = {
  ref: AppServerThreadFileDiffRef;
};

export type GetThreadFileDiffResponse = {
  diff?: string;
  omittedReason?: string;
};

export type AppServerThreadPlanStepStatus =
  | "pending"
  | "in_progress"
  | "completed";

export type AppServerThreadPlanStep = {
  step: string;
  status: AppServerThreadPlanStepStatus;
};

export type AppServerThreadPlanEntry = AppServerItemTimes & {
  type: "plan";
  id: string;
  createdAt?: number;
  explanation?: string;
  markdown?: string;
  steps: AppServerThreadPlanStep[];
  turn?: AppServerThreadTurnMetadata;
};

export type PinnedBranchReviewVerdict = "clear" | "findings" | "inconclusive";

export type AppServerThreadReviewEntry = AppServerItemTimes & {
  type: "review";
  id: string;
  createdAt?: number;
  status?: AppServerThreadActivityStatus;
  review: string;
  displayText?: string;
  /**
   * The provider runtime that produced this review. Reviews may run on a
   * different provider than their parent thread, so this belongs to the
   * review artifact rather than to the thread's ambient settings.
   */
  reviewer?: {
    backend: AppServerBackendKind;
    model?: string;
    reasoningEffort?: string;
  };
  /**
   * Workspace, branch, and pull request this review was about, frozen at
   * start. Absent on reviews that predate the capture — render nothing rather
   * than an "unknown" row on every historical card.
   */
  context?: AppServerReviewContext;
  output?: AppServerReviewOutput;
  /** Set instead of `output` when the reviewer could not review. */
  couldNotRun?: AppServerReviewCouldNotRun;
  /** Owner proof paired with the terminal artifact for restart recovery. */
  pinnedBranchReview?: { attemptId: string; verdict: PinnedBranchReviewVerdict };
  turn?: AppServerThreadTurnMetadata;
};

export type AppServerThreadReasoningBodyRef = {
  backend: AppServerBackendKind;
  threadId: string;
  turnId?: string;
  entryId: string;
  revision: string;
};

export type AppServerThreadReasoningEntry = AppServerItemTimes & {
  type: "reasoning";
  id: string;
  createdAt?: number;
  completedAt?: number;
  durationMs?: number;
  status?: AppServerThreadActivityStatus;
  summary: string[];
  content: string[];
  /** Bounded 1-line preview (<= 96 chars) supplied when the full body is deferred. */
  preview?: string;
  /** True when `summary` and `content` were stripped on the owner side and hydrate on expand. */
  bodyDeferred?: boolean;
  /** Owner-prepared collapsed reasoning history; resolve before expanding its body. */
  bodyRef?: AppServerThreadReasoningBodyRef;
  turn?: AppServerThreadTurnMetadata;
};

export type AppServerThreadEntry =
  | AppServerThreadMessageEntry
  | AppServerThreadActivityEntry
  | AppServerThreadPlanEntry
  | AppServerThreadReviewEntry
  | AppServerThreadReasoningEntry;

export type AppServerThreadReplayPagination = {
  supportsPagination: boolean;
  hasPreviousPage: boolean;
  previousCursor?: string;
  /** A bounded remote view. Only full replay supplies detailed rows and media. */
  window?: {
    membership: string;
    deferred: boolean;
    /** Local handles for checking individual messages without moving the live page. */
    points?: { id: string; turnId: string; cursor: string }[];
    fragments: { id: string; turnId: string; bytes: number; trailingBytes: number; partial: boolean }[];
  };
};

export type AppServerThreadReplay = {
  /** A compact status read can carry a failure without loading transcript items. */
  lastError?: import("../turn-error").ThreadTurnError;
  /** Latest context occupancy; separate from billed token totals. */
  contextWindow?: {
    usedTokens: number;
    modelContextWindow: number;
    cost?: { amount: number; currency: string };
  };
  entries: AppServerThreadEntry[];
  messages: AppServerThreadMessage[];
  /** Native Codex nickname when a replay belongs to a delegated sub-agent. */
  agentName?: string;
  lastUserMessage?: string;
  lastAssistantMessage?: string;
  pagination: AppServerThreadReplayPagination;
  threadStatus?: AppServerThreadStatus;
};

export type AppServerListThreadsRequest = {
  backend?: AppServerBackendKind;
  archived?: boolean;
  federationTarget?: FederationTarget;
  filter?: string;
};

export type AppServerListThreadsResponse = {
  backend: AppServerBackendScope;
  fetchedAt: number;
  threads: AppServerThreadSummary[];
  workspaceRoots?: string[];
};

export type ResolveThreadRequest = {
  backend?: AppServerBackendKind;
  threadId: ThreadIdentifier;
};

export type ResolveThreadResponse = {
  thread?: AppServerThreadSummary;
};

/**
 * Git has a worktree locked by someone other than PwrAgent (an operator, a
 * script or another tool), so PwrAgent kept it. PwrAgent's own drive lock
 * never produces this. `lockReason` is the text of Git's lock, trimmed: ""
 * when the lock has no reason. Pass it back as `approvedLockReason` to unlock
 * and remove the worktree; a lock that says anything else by then keeps it.
 */
export type WorktreeLockedKept = {
  reason: "worktree-locked";
  worktreePath: string;
  lockReason: string;
};

/** Text Git and older owners use when a lock stops a removal. */
export const WORKTREE_LOCKED_SKIP_REASON = "Locked worktree";

export type ArchiveThreadCleanupResult = {
  worktreePath?: string;
  /** Confirmed folder presence at cleanup, independent of other thread worktrees. */
  worktreeState?: "present" | "absent";
  /** Missing repository of a retained checkout, when confirmed by the owner. */
  repositoryPath?: string;
  branch?: string;
  removedWorktree: boolean;
  deletedBranch: boolean;
  skippedReason?: string;
  error?: string;
  /** Kept because Git has it locked by someone else. Older owners report an `error` instead. */
  kept?: WorktreeLockedKept;
  /** Active users on the cleanup owner's instance. A remote viewer qualifies that owner. */
  blockingThreads?: Array<{ backend: AppServerBackendKind; threadId: ThreadIdentifier; title?: string }>;
  /**
   * A retry of a deferred checkout ended as the previous attempt did: the
   * same blocking threads still hold it. Nothing new to report. Owners that
   * predate the field never set it, so a viewer reports their retries.
   */
  unchanged?: boolean;
};

/** Cleanup jobs an owner runs at once. The progress notice draws one row
 * for each, so the owner's queue and the notice read the same number. */
export const ARCHIVE_CLEANUP_CONCURRENCY = 4;

export type ArchiveCleanupProgress = {
  batchId: string;
  /** Jobs running now. `threadTitle` is the archived thread's title as the
   * owner's cache held it, so a viewer can name a thread it never loaded. */
  active: Array<{ backend: AppServerBackendKind; threadId: string; worktreePath?: string; threadTitle?: string }>;
  queued: number;
  completed: number;
  total: number;
};

export type ArchiveThreadRequest = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  federationTarget?: FederationTarget;
  /** Viewer-local mount recovery for sidebar archives. Never sent to the owner. */
  captureViewerMount?: true;
  /** Return after archival; cleanup completion arrives as thread/archiveCleanup/completed. */
  backgroundCleanup?: boolean;
  /** Group archive admission revalidates the exact persisted parent before mutation. */
  expectedParent?: { threadId: ThreadIdentifier; backend: AppServerBackendKind; instanceId?: FederationInstanceId } | null;
  /**
   * The caller reads `refusal` from the response. Without it, an owner that
   * refuses a busy thread fails the request, so an older viewer that never
   * reads `refusal` does not take a refused archive for a done one.
   */
  acceptsRefusal?: true;
};

/**
 * Why the owner holds an operation back from a thread: a turn or its
 * sub-agents or background tasks are running, a send is queued, or a thread
 * in its tray is doing either.
 */
export type ThreadBusyRefusal = "running" | "queued" | "subthread-working";

export type ArchiveThreadResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /** 0 with `refusal`: nothing was archived. */
  archivedAt: number;
  /** The owner refused to archive a busy thread; nothing changed. */
  refusal?: ThreadBusyRefusal;
  cleanup: ArchiveThreadCleanupResult[];
  cleanupPending?: boolean;
  /** The viewer mount removed for this archive, if capture was requested. */
  viewerMount?: RemoteThreadPin | null;
  /** The archived thread's title, as cleanup read it. A viewer cannot look
   * an archived thread up among its loaded rows. */
  threadTitle?: string;
};

/**
 * Answers a `codex/missingThreads/updated` confirmation prompt. `archive`
 * tombstones the threads Codex lost; `keep` leaves them in place and stops
 * PwrAgent from re-asking for the rest of the session, which is the right
 * answer when this PwrAgent profile is pointed at the wrong Codex profile.
 */
export type ResolveMissingCodexThreadsRequest = {
  action: "archive" | "keep";
  threadIds: ThreadIdentifier[];
};

export type ResolveMissingCodexThreadsResponse = {
  action: "archive" | "keep";
  archivedThreadIds: ThreadIdentifier[];
  failedThreadIds: ThreadIdentifier[];
};

export const ARCHIVE_UNDO_SUPERSEDED_MESSAGE = "This archive was already undone or the thread was archived again.";

export type RestoreThreadRequest = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  federationTarget?: FederationTarget;
  /** Undo may only restore the archive that created its entry. */
  expectedArchivedAt?: number;
};

export type RestoreThreadWorktreeResult = {
  worktreePath: string;
  repositoryPath?: string;
  snapshotRef?: string;
  restored: boolean;
  snapshot?: WorktreeSnapshotSummary;
  skippedReason?: string;
  error?: string;
};

export type RestoreThreadResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  restoredAt: number;
  worktrees?: RestoreThreadWorktreeResult[];
};

export type ArchiveWorktreeRequest = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  worktreePath: string;
  repositoryPath?: string;
};

export type ArchiveWorktreeResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  archivedAt: number;
  snapshot: WorktreeSnapshotSummary;
};

export const THREAD_WORKSPACE_HANDOFF_DIRECTIONS = [
  "local-to-worktree",
  "worktree-to-local",
  /** From a worktree into a new worktree of the same repository. */
  "worktree-to-worktree",
  "to-project",
] as const;

export type ThreadWorkspaceHandoffDirection =
  (typeof THREAD_WORKSPACE_HANDOFF_DIRECTIONS)[number];

export const THREAD_WORKSPACE_HANDOFF_STRATEGIES = [
  "move-branch",
  "detached-changes",
  "new-branch",
] as const;

export type ThreadWorkspaceHandoffStrategy =
  (typeof THREAD_WORKSPACE_HANDOFF_STRATEGIES)[number];

/**
 * What a viewer hears when the owning instance predates moves into a new
 * worktree from a worktree or from a base branch. Nothing moved.
 */
export const HANDOFF_TO_NEW_WORKTREE_UNSUPPORTED_MESSAGE =
  "The PwrAgent that owns this thread is too old for this move. Update PwrAgent there. Nothing moved.";

export type ThreadWorkspaceHandoffStashSummary = {
  ref?: string;
  message: string;
  path: string;
  applied: boolean;
  dropped: boolean;
};

export type HandoffThreadWorkspaceRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  direction: ThreadWorkspaceHandoffDirection;
  /** Existing destination project directory for to-project; no files are transferred. */
  targetPath?: string;
  strategy?: ThreadWorkspaceHandoffStrategy;
  /** Repository/local checkout path that owns the worktree relationship. */
  repositoryPath?: string;
  /**
   * Current workspace path before handoff: local path for Local, worktreePath
   * for Worktree.
   */
  sourcePath?: string;
  sourceBranch?: string;
  leaveLocalBranch?: string;
  /**
   * worktree-to-worktree `move-branch` only: what the old worktree checks
   * out when it stays on disk because another thread or someone outside
   * PwrAgent still uses it. A local branch, or `"HEAD"` (the default) for a
   * detached HEAD at the moved commit. Ignored when the old worktree is
   * archived. Older owners ignore it and refuse a shared worktree.
   */
  leaveSourceBranch?: string;
  newBranchName?: string;
  /**
   * For a handoff into a new worktree: start it at this ref (such as
   * `origin/main`) instead of the current commit. Uncommitted changes stay in
   * the source, which is left as it is. A source worktree the thread created
   * stays on disk until the thread is archived.
   */
  baseRef?: string;
  /**
   * The operator chose to unlock and archive the source worktree, which Git
   * had locked by someone else with exactly this text (`lockReason` from
   * `readThreadWorktreeLock`). Without it, or when the lock says anything
   * else by then, the handoff completes and keeps the worktree on disk, still
   * locked. Older owners ignore it.
   */
  approvedLockReason?: string;
};

export type HandoffThreadWorkspaceResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  direction: ThreadWorkspaceHandoffDirection;
  strategy?: ThreadWorkspaceHandoffStrategy;
  workMode: "local" | "worktree";
  branch?: string;
  baseSha?: string;
  repositoryPath: string;
  targetPath: string;
  linkedDirectory: LinkedDirectorySummary;
  archivedSourceWorktree?: WorktreeSnapshotSummary;
  /** The source worktree stayed on disk because Git has it locked by someone else. */
  keptSourceWorktree?: WorktreeLockedKept;
  sourceStash?: ThreadWorkspaceHandoffStashSummary;
  destinationStash?: ThreadWorkspaceHandoffStashSummary;
  warnings: string[];
  completedAt: number;
};

export type RestoreWorktreeRequest = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  worktreePath: string;
  repositoryPath?: string;
  snapshotRef?: string;
};

export type RestoreWorktreeResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  restoredAt: number;
  snapshot: WorktreeSnapshotSummary;
};

/**
 * A thread whose recorded worktree folder no longer exists, as its owner saw
 * it while serving the thread's detail. Computed per read and never stored.
 */
export type ThreadMissingWorkspace = {
  /** The recorded worktree folder that is gone. */
  worktreePath: string;
  /** The main checkout the worktree belonged to. */
  repositoryPath: string;
  /** False when the main checkout is gone too. */
  repositoryAvailable: boolean;
  /** Branch the worktree last had checked out, when known. */
  branch?: string;
  /** Branch the main checkout is on now. Moving there leaves it on this branch. */
  mainCheckoutBranch?: string;
  /** Checkpoint PwrAgent kept when it archived this worktree. */
  checkpoint?: {
    snapshotRef: string;
    snapshotCommit: string;
    sourceHead?: string;
    archivedAt?: number;
  };
};

export type WorktreeRecoveryStepId =
  | "check-path"
  | "clear-record"
  | "find-checkpoint"
  | "add-worktree"
  | "apply-checkpoint";

export type WorktreeRecoveryStep = {
  id: WorktreeRecoveryStepId;
  status: "done" | "skipped" | "failed";
  detail?: string;
};

/** A hibernated checkout: removed while idle, restored on the next send. */
export type ThreadHibernatedWorkspace = {
  worktreePath: string;
  repositoryPath: string;
  hibernatedAt: number;
  branch?: string;
  /** Uncommitted files the snapshot holds, and their size. */
  changedFileCount?: number;
  changedBytes?: number;
  /** Ignored output folders, such as node_modules, removed with the checkout. */
  removedOutput?: string[];
  /** A restore is running now. */
  restoring?: boolean;
  /** How far the running restore is: putting the checkout back, then the
   * project environment setup. */
  restorePhase?: "checkout" | "setup";
  /** The restore runs the project environment setup after the checkout. */
  runsSetup?: boolean;
  /** The operator exempted this thread from hibernation. */
  keepAwake?: boolean;
};

export type WorktreeRecoveryFailureReason =
  | "repository-missing"
  /** The branch no longer points at the commit the checkout was saved on. */
  | "branch-moved"
  | "path-occupied"
  | "record-locked"
  | "checkpoint-missing"
  | "branch-missing"
  | "branch-checked-out";

export type RecreateThreadWorktreeRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  /** The missing folder the operator saw. The owner refuses any other. */
  worktreePath: string;
  /** Go ahead after the checkpoint turned out to be gone. */
  skipCheckpoint?: boolean;
  /** Add the worktree on a detached HEAD instead of its branch. */
  detached?: boolean;
};

export type RecreateThreadWorktreeResponse =
  | {
      status: "recreated";
      backend: AppServerBackendKind;
      threadId: ThreadIdentifier;
      worktreePath: string;
      /** Undefined when the worktree was added on a detached HEAD. */
      branch?: string;
      steps: WorktreeRecoveryStep[];
      checkpoint?: {
        snapshotCommit: string;
        /** False when the checkpoint conflicted and nothing was applied. */
        restored: boolean;
        changedFileCount?: number;
      };
      warnings: string[];
      completedAt: number;
    }
  | {
      status: "failed";
      backend: AppServerBackendKind;
      threadId: ThreadIdentifier;
      worktreePath: string;
      reason: WorktreeRecoveryFailureReason;
      message: string;
      steps: WorktreeRecoveryStep[];
      branch?: string;
      /** Where the branch is checked out, for `branch-checked-out`. */
      branchCheckedOutAt?: string;
    };

/**
 * Move a worktree thread to its main checkout without switching that
 * checkout's branch. A present, thread-owned worktree is archived with a
 * checkpoint; a missing one only has Git's record of it cleared.
 */
export type MoveThreadToMainCheckoutRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  /** The worktree the thread is leaving. The owner refuses any other. */
  worktreePath: string;
  /**
   * The operator chose to unlock and archive the worktree, which Git
   * had locked by someone else with exactly this text (`lockReason` from
   * `readThreadWorktreeLock`). Without it, or when the lock says anything
   * else by then, the thread still moves and the worktree stays on disk,
   * still locked. Older owners ignore it.
   */
  approvedLockReason?: string;
};

export type MoveThreadToMainCheckoutResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  repositoryPath: string;
  /** The branch the main checkout is on, unchanged. */
  branch?: string;
  /** The thread's workspace now, as its selected detail will show it. */
  linkedDirectory: LinkedDirectorySummary;
  archivedWorktree?: WorktreeSnapshotSummary;
  /** The worktree stayed on disk because Git has it locked by someone else. */
  keptWorktree?: WorktreeLockedKept;
  warnings: string[];
  completedAt: number;
};

/**
 * Reads Git's lock on one of a thread's worktrees, so the operator can be
 * asked before it is removed: one file read, plus three Git reads for
 * `recentBranches`. `lock` is present only for someone else's lock:
 * PwrAgent's own drive lock is cleared without asking.
 */
export type ReadThreadWorktreeLockRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  /** One of the thread's worktrees. The owner refuses any other. */
  worktreePath: string;
};

export type ReadThreadWorktreeLockResponse = {
  worktreePath: string;
  lock?: WorktreeLockedKept;
  /**
   * Local branches this worktree had checked out before, newest first, from
   * its own HEAD reflog. Only ones it could check out again: they exist and
   * no worktree holds them. Older owners omit it.
   */
  recentBranches?: string[];
};

/**
 * One archived thread's worktree to unlock and remove: it was kept because
 * Git has it locked by someone else. It is checkpointed first, as archive
 * would have. Only from the operator's explicit choice.
 */
export type RemoveLockedThreadWorktreeRequest = {
  backend: AppServerBackendKind;
  /** The archived thread the operator saw it under. A checkout another
   * thread owns by now is kept. */
  threadId: ThreadIdentifier;
  worktreePath: string;
  /** The lock text the operator saw. A lock that says anything else keeps the worktree. */
  approvedLockReason: string;
};

/** One worktree's outcome. */
export type RemoveLockedThreadWorktreeResponse =
  | { status: "removed"; worktreePath: string }
  /** Still on disk: `kept` when the lock changed, or another keep reason. */
  | { status: "kept"; worktreePath: string; reason: string; kept?: WorktreeLockedKept }
  | { status: "failed"; worktreePath: string; message: string };

/**
 * Unlock and Remove for several worktrees on one owner, in one pass over its
 * archived checkouts. Each worktree is still admitted, checkpointed and
 * unlocked on its own.
 */
export type RemoveLockedThreadWorktreesRequest = {
  federationTarget?: FederationTarget;
  worktrees: RemoveLockedThreadWorktreeRequest[];
};

/** One result per requested worktree, in request order. */
export type RemoveLockedThreadWorktreesResponse = {
  results: RemoveLockedThreadWorktreeResponse[];
};

export type RenameThreadRequest = {
  backend: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  name: string;
  /** Refuse an Undo if the owning thread no longer has this title. */
  expectedName?: string;
};

/**
 * The refusal for a stale `expectedName`. The renderer matches it to tell a
 * permanent refusal, which no retry can fix, from a transient failure.
 */
export const RENAME_THREAD_EXPECTED_NAME_MISMATCH =
  "The thread title has changed. Undo was not applied.";

export type RenameThreadResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  renamedAt: number;
};

/**
 * Request bounds for display reads. A viewer refresh can ask for every
 * loaded turn or row at once. Owners without the `thread_display_bulk_reads` federation
 * capability accept only the legacy bounds; a larger `limit` is clamped there,
 * and more than 256 accounting turns is rejected.
 */
export const THREAD_DISPLAY_MAX_ACCOUNTING_TURNS = 4_096;
export const THREAD_DISPLAY_LEGACY_MAX_ACCOUNTING_TURNS = 256;
export const THREAD_DISPLAY_MAX_PAGE_ROWS = 1_000;
export const THREAD_DISPLAY_LEGACY_MAX_PAGE_ROWS = 50;

/** Display resources have independent pages. Transcript loads never carry accounting ledgers. */
export type ThreadDisplayRead = {
  subAgentLens?: SubAgentLens;
  resource: "transcript" | "activity" | "reasoning" | "accounting" | "pricing" | "native-usage" | "tools" | "incident" | "subagents" | "subagent";
  /** Opt in only when the viewer supports resolving collapsed activity details. */
  deferActivityDetails?: boolean;
  /** Accept native command-output references on bounded transcript reads. */
  deferCommandOutput?: boolean;
  /** Opt in only when the viewer supports resolving collapsed reasoning bodies on expand. */
  deferReasoningBodies?: boolean;
  /** New viewers load folded Pricing gate cards only on expansion. */
  deferPricingGates?: boolean;
  pricingGateGroup?: { usageLineId: string; filter: "primary" | "small" };
  activity?: {
    turnId: string;
    entryId: string;
    itemIds?: string[];
    /** Returns toolInvocationDetails only; the invocation's transcript group is unknown. */
    invocationItemId?: string;
  };
  /** Targeted single-entry reasoning body hydration (`resource: "reasoning"`). */
  reasoning?: {
    turnId?: string;
    entryId: string;
  };
  firstWarningAt?: number;
  largeOutputThresholdChars?: number;
  monitorId?: string;
  cursor?: string;
  limit?: number;
  /** Loaded transcript turns whose finalized usage activities need refreshing. */
  turns?: AppServerThreadTurnMetadata[];
};

export type ThreadDisplayData = {
  subAgentLens?: SubAgentLens;
  subAgentCounts?: Record<SubAgentLens, number>;
  subAgents?: ThreadSubAgentSummary[];
  subAgent?: ThreadSubAgentSummary;
  incident?: ThreadIncidentSummary;
  /** The accounting resource carries an empty summary and returns usage activities in replay. */
  pricing: Omit<ThreadPricingDisplay, "rows" | "spendByModel">;
  pricingPage?: ThreadPricingDisplay & {
    /** The owner can serve native usage independently of the recorded ledger. */
    nativeUsageDeferred?: true;
  };
  toolsPage?: ThreadToolAccounting;
  toolTotals?: ToolAccountingTotals;
  nextCursor?: string;
  revision: string;
};

/** Opaque hash of a transcript page prefix (`entries[0..count-1]`) for delta revalidation. */
export type ThreadReplayPrefixCheckpoint = {
  count: number;
  lastEntryId: string;
  hash: string;
};

export type AppServerReadThreadRequest = {
  display?: ThreadDisplayRead;
  /** Timer-driven reads opt out of the Codex idle-recycle activity clock. */
  countsAsActivity?: boolean;
  /**
   * When `false`, reading a thread must not spawn a cold provider process or
   * run a live `session/load` that can start MCP servers or interactive
   * prompts. Cold ACP sessions serve from memory or local rollout only.
   */
  allowProviderWake?: boolean;
  /** Bounded diagnostic attribution; never transcript content. */
  readReason?: "thread-view" | "star-map-card";
  /** Opt into conditional page revalidation. Empty string requests a first revision. */
  knownRevision?: string;
  /** Prefix checkpoints from a cached `replayRevision` page for delta revalidation. */
  knownPrefixes?: ThreadReplayPrefixCheckpoint[];
  backend?: AppServerBackendKind;
  federationTarget?: FederationTarget;
  threadId: ThreadIdentifier;
  includeTurns?: boolean;
  before?: string;
  limit?: number;
  /**
   * Return every persisted tool invocation instead of the ordinary 200-row
   * thread-snapshot cap. Reserved for the thread-scoped incident explorer,
   * which must agree with explicit full-history analysis coverage.
   */
  includeAllToolInvocations?: boolean;
  /**
   * Reads transcript data without applying PwrAgent's normal selected-thread
   * enrichment writes. Used by inspection-only secondary windows such as the
   * native sub-agent transcript viewer.
   */
  viewOnly?: boolean;
  /**
   * `false` skips the pricing ledger and tool and Token Miser accounting; the
   * response then has no `pricing` or `toolAccounting`. For callers that read
   * transcript content only. Each part rescans the whole thread, so on a long
   * thread it is most of a read's main-process time.
   */
  includeAccounting?: boolean;
};

/** The thread owner's transient auto-compaction state. */
export type AppServerThreadAutoCompactionStatus = {
  threadId: string;
  phase: "armed" | "due" | "steering" | "starting" | "compacting" | "resume" | "verifying" | "held";
  /** The live turn carrying the compaction, when known. */
  turnId?: string;
  triggerTokens?: number;
  effectiveContextWindow?: number;
  reportedContextWindow?: number;
  via?: "steer" | "start";
  /** The fill when PwrAgent asked for the compaction. */
  dispatchedAtTokens?: number;
  heldReason?: "no-shrink" | "refused" | "unsupported";
};

export type AppServerReadThreadResponse = {
  /** Most recent known failure. A later turn may already be active or have succeeded. */
  lastError?: import("../turn-error").ThreadTurnError;
  /** Isolated invocation bodies; never a transcript page or a complete activity group. */
  toolInvocationDetails?: { turnId: string; itemId: string; details: AppServerThreadActivityDetail[] };
  display?: ThreadDisplayData;
  /** Transcript read: null if the owner tracks no compaction state. */
  autoCompaction?: AppServerThreadAutoCompactionStatus | null;
  /** Transcript read: null if the owner tracks no active turn-recovery state. */
  turnRecovery?: AppServerThreadTurnRecoveryStatus | null;
  /** Opaque hash of the complete owner response, excluding observation timings. */
  replayRevision?: string;
  /** Opaque prefix checkpoints of `replay.entries` for stateless delta revalidation. */
  replayPrefixCheckpoints?: ThreadReplayPrefixCheckpoint[];
  /** Only in response to `knownPrefixes`. Prepend the cached prefix (`0..preservedPrefixCount-1`) before `replay.entries`. */
  replayDelta?: {
    preservedPrefixCount: number;
    prefixHash: string;
  };
  /** Only in response to knownRevision. Reuse that exact cached response, not this empty replay. */
  unchanged?: boolean;
  backend: AppServerBackendKind;
  fetchedAt: number;
  /**
   * Wall-clock time spent by the owning backend registry producing this
   * thread read. Renderers may retain the first successful value in memory as
   * the thread's initial-load duration.
   */
  readDurationMs?: number;
  threadId: ThreadIdentifier;
  /** Effective Token Miser state after applying the owning profile's gate and default. */
  tokenMiserEnabled?: boolean;
  /** Persisted per-thread Token Miser override; absent follows the default. */
  tokenMiserOverride?: boolean;
  /** Persisted monitor suggestion override; absent follows the profile default. */
  monitorJobSuggestionsEnabled?: boolean;
  replay: AppServerThreadReplay;
  /**
   * A server request still awaiting an operator response. This lets a freshly
   * loaded renderer recover an input or approval prompt that arrived while it
   * was restarting or disconnected from main-process events.
   */
  pendingRequest?: AppServerPendingRequestNotification;
  pricing?: {
    /** Whole-thread estimate input; never added to observed ledger totals. */
    snapshot?: import("../token-usage-pricing").ThreadPricingSnapshot;
    /** Observed context compactions, oldest first. */
    compactions?: ThreadCompactionRecord[];
    /** Read-time count of native Antigravity sub-agents omitted upstream, even before parent summaries exist. */
    omittedSubAgentCount?: number;
    lines: ThreadUsageLineRecord[];
    summaries: ThreadPricingSummary[];
  };
  toolAccounting?: ThreadToolAccounting;
  threadStatus?: AppServerThreadStatus;
};

export type ThreadToolInvocationCategory =
  | "build-test"
  | "file-io"
  | "git"
  | "mcp"
  | "package-manager"
  | "polling"
  | "search"
  | "shell"
  | "sub-agent"
  | "unknown";

export type ThreadToolInvocationStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "cancelled";

export type ThreadToolInvocationSource = "history" | "live";

export type ThreadToolInvocationOutputState =
  | "available"
  | "compacted"
  | "truncated"
  | "unavailable";

/**
 * One observed context compaction.
 *
 * Compaction is the boundary that ends a preserved tool payload's replay life,
 * and the first request after it re-sends the whole surviving context uncached.
 * The replay fold already classifies that request as a cold replay, but a cold
 * replay can equally be prompt-cache expiry or a long gap between turns — the
 * `cold*` fields exist to name the ones compaction actually caused.
 */
export type ThreadCompactionRecord = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  turnId?: string;
  /** Compaction marker item, when the backend reports one. */
  itemId?: string;
  compactionId: string;
  observedAt: number;
  /** The first priced request observed after this compaction, once it lands. */
  coldUsageLineId?: string;
  coldUncachedTokens?: number;
  coldCostMicros?: number;
  updatedAt: number;
};

export type ThreadToolInvocationRecord = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  turnId?: string;
  itemId: string;
  invocationId: string;
  /** Stable finding identity. Historical IDs are deterministic across rescans. */
  findingId?: string;
  toolName: string;
  normalizedCommand?: string;
  category: ThreadToolInvocationCategory;
  status: ThreadToolInvocationStatus;
  startedAt?: number;
  completedAt?: number;
  observedAt: number;
  updatedAt: number;
  sessionId?: string;
  processId?: string;
  exitCode?: number;
  outputChars: number;
  outputLines: number;
  estimatedOutputTokens: number;
  warningLines: number;
  errorLines: number;
  infoLines: number;
  debugLines: number;
  outputTruncated: boolean;
  outputState?: ThreadToolInvocationOutputState;
  source?: ThreadToolInvocationSource;
  /** Distinct later completions, including calls omitted from incident history. */
  laterTripCount?: number;
  noisy: boolean;
  noisyReason?: string;
  suggestedPrompt?: string;
};

export type ThreadToolInvocationSummary = {
  category: ThreadToolInvocationCategory;
  toolName: string;
  invocationCount: number;
  outputChars: number;
  outputLines: number;
  estimatedOutputTokens: number;
  warningLines: number;
  errorLines: number;
  infoLines: number;
  debugLines: number;
  noisyInvocationCount: number;
  lastObservedAt: number;
};

export type ThreadToolInvocationAlert = {
  alertId: string;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  turnId?: string;
  kind: "large-output" | "noisy-polling";
  severity: "warning" | "critical";
  toolName: string;
  sessionId?: string;
  processId?: string;
  firstObservedAt: number;
  lastObservedAt: number;
  invocationCount: number;
  invocationIds?: string[];
  totalOutputChars: number;
  estimatedOutputTokens: number;
  worstInvocationId?: string;
  worstOutputChars?: number;
  averageIntervalMs?: number;
  message: string;
  suggestedPrompt: string;
  createdAt: number;
  updatedAt: number;
};

export type ThreadToolAnalysisCoverage = {
  analyzerVersion: string;
  analyzedAt: number;
  completeness: "complete" | "partial";
  entryCount: number;
  invocationCount: number;
  missingOutputCount: number;
  pageCount: number;
  scannedThrough?: string;
  explanation?: string;
};

/**
 * Thread-level dollar accounting for the gate, aggregated from the same
 * per-gate terms the Pricing rail shows so the two views cannot disagree.
 *
 * A gate is only priced once its own usage line lands and the parent turn has a
 * known model and rate, so `pricedGateCount` can trail `gateCount` — the token
 * counts are always available, the dollars are not.
 */
export type ThreadTokenMiserSavings = {
  currency: "USD";
  /** Gates whose dollar terms are complete; the rest contribute tokens only. */
  pricedGateCount: number;
  gateCount: number;
  /** Decisions that deliberately returned the ordinary original result. */
  passThroughCount?: number;
  policyPassThroughCount?: number;
  helperPassThroughCount?: number;
  helperDecisionCount?: number;
  /** 1 — the gated payloads at parent rates, uncached once plus later replays. */
  withoutGateCostMicros: number;
  /** 2 — what the helper actually charged. */
  gateCostMicros: number;
  /** 3 — summaries, retrievals and replays, plus full cached prompts on retrieval requests. */
  revealedCostMicros: number;
  /** 1 − 2 − 3. Negative when the gate cost more than it saved. */
  savingsMicros: number;
  /** Replays counted at an observed request boundary. */
  directlyObservedReplayCount: number;
  /**
   * Replays inferred from later tool invocations on pre-v2 gates. Cannot see
   * cross-turn replays or compaction boundaries, so it is a floor, not a count.
   */
  reconstructedReplayCount: number;
  gateModel?: string;
  parentModel?: string;
};

export type ThreadTokenMiserAccounting = {
  savings?: ThreadTokenMiserSavings;
  suppressSavings?: true;
  interceptionCount: number;
  boundedCaptureCount?: number;
  passThroughCount?: number;
  policyPassThroughCount?: number;
  helperPassThroughCount?: number;
  helperDecisionCount?: number;
  originalCharacters: number;
  baselineParentTokens: number;
  replacementTokens: number;
  retrievedTokens: number;
  estimatedParentTokensSaved: number;
  cachedReplayCount?: number;
  cachedBaselineTokens?: number;
  cachedRevealedTokens?: number;
  estimatedCachedReplayTokensSaved?: number;
  interceptions?: ThreadTokenMiserInterceptionAccounting[];
  codeMode?: ThreadTokenMiserCodeModeAccounting;
};

export type ThreadTokenMiserCodeModeObservation = {
  observationId: string;
  turnId: string;
  callId: string;
  cellId: string;
  createdAt: number;
  outputCharacters: number;
  outputPreview?: string;
  outputPreviewTruncated?: boolean;
  maxOutputTokens: number;
  scriptStatus: string;
  script?: string;
  retrieval: boolean;
  /** Null means the runtime supplied no nested invocation capture. */
  capturedNestedInvocationCount: number | null;
  capturedCommandInvocationCount?: number;
  capturedPollingInvocationCount?: number;
  capturedPatchInvocationCount?: number;
  capturedOtherInvocationCount?: number;
  disposition: "direct" | "summarized" | "passed_through" | "retrieval";
};

export type ThreadTokenMiserCodeModeAccounting = {
  /** Cells without nested capture; classification counts cover only captured cells. */
  unclassifiedCellCount?: number;
  callCount: number;
  commandCellCount: number | null;
  directCommandCellCount: number | null;
  dispatchClusterCount: number | null;
  multiInvocationClusterCount: number | null;
  largestDispatchCluster: number | null;
  nestedCommandInvocationCount: number | null;
  patchCellCount: number | null;
  otherCellCount: number | null;
  pollingCellCount: number | null;
  directCount: number;
  summarizedCount: number;
  passThroughCount: number;
  retrievalCount: number;
  /** Null means the runtime supplied no nested invocation capture. */
  capturedNestedInvocationCount: number | null;
  observations: ThreadTokenMiserCodeModeObservation[];
};

export type ThreadTokenMiserInterceptionAccounting = {
  objectId: string;
  boundedCapture?: true;
  /** Owner-process snapshot; retained until the next turn, eviction, archive or restart. */
  originalOutputAvailable?: boolean;
  /** Legacy peers may still report a fixed expiry deadline. */
  originalOutputAvailableUntil?: number;
  turnId: string;
  toolUseId: string;
  toolName: string;
  createdAt: number;
  originalCharacters: number;
  baselineParentTokens: number;
  /** Exact replacement size delivered to Codex before token estimation. */
  replacementCharacters?: number;
  replacementTokens: number;
  /** Exact later retrieval size delivered to the parent. */
  retrievedCharacters?: number;
  retrievedTokens: number;
  estimatedParentTokensSaved: number;
  cachedReplayCount?: number;
  cachedBaselineTokens?: number;
  cachedRevealedTokens?: number;
  estimatedCachedReplayTokensSaved?: number;
  replayTrackingVersion?: 2;
  disposition?: "summarized" | "passed_through";
  /** Whether Luna evaluated this decision or deterministic policy selected it. */
  decisionSource?: "helper" | "policy";
  /** Nested Code Mode calls represented by this outer reducer decision. */
  groupMembers?: Array<{
    objectId: string;
    toolCallId: string;
    toolName: string;
    summary: string;
  }>;
  /**
   * Fixed accounting decision note. Original helper text is not retained.
   */
  summary?: {
    summary: string;
    usefulDetails: string[];
    suggestedNextStep?: string;
  };
};

export type ThreadToolAccounting = {
  analysis?: ThreadToolAnalysisCoverage;
  alerts: ThreadToolInvocationAlert[];
  invocations: ThreadToolInvocationRecord[];
  summaries: ThreadToolInvocationSummary[];
  /** Actual Token Miser gate activity for this thread, not raw-output risk. */
  tokenMiser?: ThreadTokenMiserAccounting;
};

export type PersistThreadUsageActivityRequest = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  activity: AppServerThreadActivityEntry;
};

export type PersistThreadUsageActivityResponse = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  activityId: string;
  persisted: boolean;
};

export type AppServerListSkillsRequest = {
  backend?: AppServerBackendKind;
  /** Request a fresh provider skill listing when available. */
  refresh?: boolean;
  /** Antigravity can read either catalog independently. Omit for both. */
  catalog?: "skills" | "commands";
  cwd?: string;
  cwds?: string[];
  federationTarget?: FederationTarget;
  threadId?: ThreadIdentifier;
};

export type AppServerListSkillsResponse = {
  backend: AppServerBackendKind;
  fetchedAt: number;
  /** Owner-local profiles. Older Federation peers omit this field. */
  codexSkillProfiles?: CodexSkillProfile[];
  /**
   * This machine's PwrAgent bundled skill root, as configured and with
   * symlinks resolved, for `classifySkillOrigin`. Set only on a local
   * listing; a peer's listing never carries it, since its paths are on the
   * peer's machine.
   */
  bundledSkillRoots?: string[];
  data: Array<{
    commands?: AppServerAvailableCommandSummary[];
    cwd?: string;
    errors?: string[];
    skills: AppServerSkillSummary[];
  }>;
};

/**
 * Owner-local structured risk signals attached by PwrAgent's ACP/Claude
 * adapters before classification. Stripped from untrusted inputs and never
 * serialized over Federation.
 */
export type PendingRequestApprovalSignals = {
  commandSource?: "structured" | "title";
  matchedAskRule?: boolean;
  destructiveHint?: boolean;
  readOnlyHint?: boolean;
};

export type AppServerPendingRequestNotification = {
  /** Local-only, non-enumerable acknowledgement. Never put on the wire. */
  responseFlushed?: Promise<void>;
  method: string;
  params: {
    threadId: string;
    turnId?: string | null;
    requestId: string;
    prompt?: string;
    /** True when the agent explicitly requested execution outside its sandbox. */
    bypassSandbox?: boolean;
    /** File or directory path outside allowed roots that triggered the permission request. */
    blockedPath?: string;
    /** Explicit security or risk warning surfaced alongside the request. */
    securityWarning?: string;
    /** Explicit reason or justification separate from a generic lead-in prompt. */
    justification?: string;
    /** Owner-local structured risk signals for mid-turn approval classification. */
    approvalSignals?: PendingRequestApprovalSignals;
    /** One-line reason why a prompt still paused during mid-turn Full Access. */
    midTurnHoldReason?: string;
    /** Display name of an MCP tool approval target. Display metadata only, never a grant key. */
    acpMcpToolName?: string;
    /** Redacted, bounded invocation detail (such as formatted arguments) for an MCP tool approval. */
    acpMcpToolDetail?: string;
    options?: string[];
    /** The sub-agent that asked, when the request waits on the thread that owns it. */
    subAgent?: PendingRequestSubAgentOrigin;
    [key: string]: unknown;
  };
};

/**
 * Which sub-agent raised a request that waits on its owning thread. Display
 * metadata only: the answer goes back through the request id, never through
 * these fields.
 */
export type PendingRequestSubAgentOrigin = {
  kind: "codex-native" | "claude";
  /**
   * A Codex worker's own thread id, readable with `thread/read`, so the
   * card can open its transcript. Claude sub-agents have none.
   */
  threadId?: string;
  /** The worker's nickname, or the task a Claude sub-agent was given. */
  label?: string;
  /** The worker's role, or a Claude sub-agent's type. */
  role?: string;
};

export type AppServerToolRequestUserInputOption = {
  label: string;
  description: string;
  preview?: string;
};

export type AppServerToolRequestUserInputQuestion = {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options: AppServerToolRequestUserInputOption[] | null;
  /** The form uses the same field for a choice and an Other answer. */
  otherAnswerExclusive?: true;
  /**
   * The operator may pick any number of `options`. Codex never sets it; ACP
   * forms, Grok's ask_user_question, and Claude's AskUserQuestion can. A
   * surface that cannot show it still lets the operator pick one option.
   */
  multiSelect?: boolean;
};

/**
 * Each entry is an option's `label`, or the operator's own text when the
 * question `isOther`. A multi-select answer lists every chosen label.
 */
export type AppServerToolRequestUserInputAnswer = {
  answers: string[];
  /** For an exclusive Other answer, these strings are literal text even if one matches an option label. */
  kind?: "text";
};

export type AppServerToolRequestUserInputResponse = {
  answers: Record<string, AppServerToolRequestUserInputAnswer | undefined>;
};

export type AppServerToolRequestUserInputNotification = {
  method: "item/tool/requestUserInput";
  params: AppServerPendingRequestNotification["params"] & {
    turnId?: string;
    itemId?: string;
    questions: AppServerToolRequestUserInputQuestion[];
  };
};

export type FederationPeerStatusChangedNotification = {
  method: "federation/peerStatus/changed";
  params: {
    instanceId: string;
    status: FederationConnectionState;
    unavailableReason?: string;
  };
};

export type FederationEventStreamChangedNotification = {
  method: "federation/eventStream/changed";
  params: {
    instanceId: string;
    epoch: string;
    threadId?: string;
    navigationContinuous?: true;
    /** Local acknowledgement covers all of this owner's navigation markers, including queue changes. */
    fullNavigationContinuous?: true;
  };
};

export type FederationCelestialIconsChangedNotification = {
  method: "federation/celestialIcons/changed";
  params: {
    assignments: CelestialIconAssignment[];
  };
};

/** The short-name map changed; surfaces re-read federation health. */
export type FederationShortNamesChangedNotification = {
  method: "federation/shortNames/changed";
  params: Record<string, never>;
};

export type StarMapArrangementChangedNotification = {
  method: "starMap/arrangement/changed";
  params: {
    entries: StarMapArrangementEntry[];
  };
};

export type StarMapIntakeStatusNotification = {
  method: "starMap/intake/status";
  params: {
    requestId: string;
    phase: StarMapIntakePhase;
    message?: string;
    backend?: string;
    threadId?: string;
  };
};

/**
 * A Factory review-coverage Decision Model answer that a board read reported
 * as pending has settled. Local Factory windows re-read that project's
 * inventory without waiting for a manual refresh.
 */
export type FactoryReviewCoverageUpdatedNotification = {
  method: "factory/reviewCoverage/updated";
  params: {
    projectKey: string;
    prKey: string;
    prNumber: number;
  };
};

export type AppServerMcpElicitationAction = "accept" | "decline" | "cancel";

export type AppServerMcpElicitationSchema = {
  type: "object";
  properties?: Record<string, unknown>;
  required?: string[];
  [key: string]: unknown;
};

export type AppServerMcpElicitationResponse = {
  action: AppServerMcpElicitationAction;
  content: Record<string, unknown> | null;
  _meta: Record<string, unknown> | null;
};

export type AppServerMcpElicitationRequestNotification = {
  method: "mcpServer/elicitation/request";
  params: AppServerPendingRequestNotification["params"] & {
    /** Set only by the owner for a workflow gate independent of the provider turn. */
    workflowApproval?: true;
    turnId: string | null;
    serverName: string;
    mode: "form" | "url";
    _meta: Record<string, unknown> | null;
    message: string;
    requestedSchema?: AppServerMcpElicitationSchema;
    url?: string;
    elicitationId?: string;
  };
};

export type AppServerPendingThreadStartPhase = "starting" | "setup" | "landed" | "ended";

/**
 * What a list needs to draw a start in the slot its thread will take. The
 * owner fills it from the start request; nothing here comes from the thread,
 * which does not exist yet.
 */
export type AppServerPendingThreadStart = {
  /** A unique id for this attempt, shared by every phase. */
  startId: string;
  title: string;
  submittedAt: number;
  /** The submitted message shown while the thread is starting. */
  prompt?: string;
  backend: AppServerBackendKind;
  model?: string;
  workMode?: LaunchpadWorkMode;
  /** The checkout the start begins from. A top-level start lands in its project. */
  cwd?: string;
  /** The project row the start files under, when the caller knows it. */
  directoryKey?: string;
  directoryLabel?: string;
  parentThreadId?: string;
  parentThreadBackend?: AppServerBackendKind;
  parentThreadInstanceId?: string;
  /**
   * The thread on this machine whose view reports the start's progress, such
   * as the thread holding the to-do card. Selecting the row opens it until
   * the new thread lands.
   */
  progressThread?: { backend: AppServerBackendKind; threadId: string };
};

export type AppServerPendingThreadStartReport = {
  start: AppServerPendingThreadStart;
  phase: AppServerPendingThreadStartPhase;
  createdThreadId?: string;
  /** The steps begun so far, in order. */
  stages?: import("./agent").ThreadStartupStage[];
  /** Latest setup state, with bounded cumulative output. */
  setupProgress?: import("./agent").CodexEnvironmentSetupProgressEvent;
  setupFailure?: import("./agent").CodexEnvironmentStartupFailure;
};

export type AppServerNotification =
  | { method: "thread/operatorQuestions/changed"; params: { backend: AppServerBackendKind; threadId: string } }
  | { method: "thread/operatorRequests/changed" | "thread/operatorRequestDetails/changed"; params: import("./operator-requests").OperatorRequestsChangedEvent }
  | { method: "thread/todos/changed" | "thread/todoDetails/changed"; params: import("./thread-todos").ThreadTodosChangedEvent }
  | { method: "thread/todos/delta"; params: import("./thread-todos").ThreadTodoFeedDelta }
  /** See `THREAD_TODO_FEED_ACKNOWLEDGED_METHOD`. */
  | { method: "thread/todos/feedAcknowledged"; params: { reason: "subscribed" } }
  | {
      /**
       * A thread's Research runs or pending request changed on the owning
       * instance. Viewers sync incremental changes from that owner.
       */
      method: "thread/research/changed";
      params: { backend: AppServerBackendKind; threadId: string; runId?: string; revision?: number };
    }
  | {
      method: "thread/dependencies/updated";
      params: { threadId: string; dependencyId: string };
    }
  | {
      /**
       * A thread's PR watches changed: one was armed, stopped, woke the
       * thread, gave up, moved to a new head, or lost its baseline. Readers
       * re-list watches; the event carries no watch rows.
       */
      method: "thread/prWatches/updated";
      params: {
        backend: AppServerBackendKind;
        threadId: string;
        prKey?: string;
        /** Auto-fix changed without a change to the row's CI watch marks. */
        ciWatchMarksChanged?: false;
      };
    }
  | NavigationDirectoryGitStatusUpdatedNotification
  | NavigationThreadGitWorkingStateUpdatedNotification
  | {
      /**
       * A reviewer reported outcomes for findings of a review it already
       * completed. `reviewId` is the review entry's id in the transcript.
       */
      method: "thread/review/outcomesReported";
      params: {
        threadId: string;
        turnId: string;
        reviewId: string;
        outcomes: AppServerReviewFindingOutcome[];
      };
    }
  | {
      method: "error";
      params: {
        threadId: string;
        turnId: string;
        willRetry: boolean;
        error: {
          message: string;
          codexErrorInfo?: unknown;
          additionalDetails?: string | null;
          /** Set when the provider refused the response, not a transport fault. */
          block?: ProviderResponseBlock;
        };
      };
    }
  | {
      method: "warning";
      params: {
        threadId?: string | null;
        message: string;
        /** Keep routine notices in the transcript without a global toast. */
        presentation?: "activity-only";
        /**
         * The transcript row that records this warning, when the backend
         * stores one. The live transcript shows this row under its own id, so
         * a later read replaces it instead of showing the warning twice.
         */
        entry?: AppServerThreadActivityEntry;
      };
    }
  | {
      method: "turn/started";
      params: {
        threadId: string;
        turnId?: string;
        turn: {
          id: string;
          /** Attribution only; never a permission or consent source. */
          rootTurnId?: string | null;
          status?: string;
          startedAt?: number | null;
          completedAt?: number | null;
          durationMs?: number | null;
        };
      };
    }
  | {
      method: "item/agentMessage/delta";
      params: {
        startedAtMs?: number;
        threadId: string;
        turnId?: string;
        itemId: string;
        delta: string;
        phase?: AppServerTranscriptPhase;
        stream?: "stdout" | "stderr";
        bytes?: number;
      };
    }
  | {
      method: "item/transientMessage/updated";
      params: {
        threadId: string;
        turnId?: string;
        itemId: string;
        role: AppServerThreadMessage["role"];
        /** Full replacement text; an empty value clears the active segment. */
        text: string;
        phase?: AppServerTranscriptPhase;
      };
    }
  | {
      method: "turn/completed";
      params: {
        threadId: string;
        turnId: string;
        /** An ACP compaction request finished. Ordinary fill must still verify shrink. */
        completedAcpCompactionRequest?: true;
        turn: {
          id: string;
          /** Attribution only; never a permission or consent source. */
          rootTurnId?: string | null;
          status: "completed" | "interrupted" | "cancelled";
          startedAt?: number | null;
          completedAt?: number | null;
          durationMs?: number | null;
          output: Array<{
            type: "text";
            text: string;
          }>;
        };
      };
    }
  | {
      /**
       * The provider is holding this turn's output for a safety review.
       * `buffering: false` ends the review. `fasterModel` is the provider's
       * hint about a quicker model; it is informational and never changes the
       * thread's model or retries the turn.
       */
      method: "turn/safetyBuffering/updated";
      params: {
        threadId: string;
        turnId: string;
        model: string;
        buffering: boolean;
        fasterModel?: string;
      };
    }
  | {
      /**
       * The provider answered this turn with a different model than the one
       * requested. The thread's selected model is unchanged.
       */
      method: "turn/modelRerouted";
      params: {
        threadId: string;
        turnId: string;
        fromModel: string;
        toModel: string;
        /** Provider reason id, such as `highRiskCyberActivity`. */
        reason: string;
      };
    }
  | {
      /**
       * The provider recommends additional account verification, such as
       * `trustedAccessForCyber`. Nothing in the turn waits on it.
       */
      method: "turn/verificationRequested";
      params: {
        threadId: string;
        turnId: string;
        verifications: string[];
      };
    }
  | {
      /**
       * The model answered again after the backend reported a retry
       * (`error` with `willRetry`). ACP backends send this because their
       * first answer can be output the transcript hides, such as Grok's
       * thoughts.
       */
      method: "turn/recovered";
      params: {
        threadId: string;
        turnId: string;
      };
    }
  | {
      method: "turn/failed";
      params: {
        threadId: string;
        turnId: string;
        turn: {
          id: string;
          /** Attribution only; never a permission or consent source. */
          rootTurnId?: string | null;
          status: "failed";
          startedAt?: number | null;
          completedAt?: number | null;
          durationMs?: number | null;
          error: {
            message: string;
            /** This refusal installed a timed account hold for queued work. */
            quotaHeldUntil?: number;
            /** Explicit rate-limit reset epoch ms reported by the provider protocol. */
            rateLimitResetAt?: number;
            /** Sanitized Codex protocol error info for structured failure classification. */
            codexErrorInfo?: unknown;
            /** Structured HTTP status code when surfaced by the backend protocol. */
            httpStatusCode?: number;
            /** Structured backend error code or result subtype (e.g. Claude subtype or JSON-RPC code). */
            errorCode?: string | number;
            /**
             * A way forward the client can offer.
             * `claudeSessionGone` resumes the thread in a new session.
             * `claudeSignIn` means the owner can renew the account this turn used.
             * `codexHardwareKeySignIn` means Codex withheld the response until
             * the account signs in again with a hardware key; the message is
             * the provider's instruction. A later successful sign-in proves
             * only ordinary account authentication, not the hardware key.
             */
            recovery?: "claudeSessionGone" | "claudeSignIn" | "codexHardwareKeySignIn";
            /** Set when the provider refused the response, not a transport fault. */
            block?: ProviderResponseBlock;
          };
        };
      };
    }
  | {
      method: "thread/codexInvalidIdRecovery/updated";
      params: {
        threadId: string;
        turnId?: string;
        /**
         * `waiting`: the repair must stop the Codex app-server, so it waits
         * for the turns running on other threads (`waitingForThreadIds`)
         * to finish rather than killing them.
         */
        status: "waiting" | "repairing" | "succeeded" | "failed";
        failureMessage: string;
        recoveryError?: string;
        removedMessageIdCount?: number;
        backupPath?: string;
        waitingForThreadIds?: string[];
      };
    }
  | {
      /**
       * Codex reported `thread not found` for threads that its `thread/list`
       * still returns. `archived` reports the cleanup PwrAgent already
       * performed; `confirmationRequired` means the missing share was large
       * enough to look like a Codex profile mismatch, so the operator decides.
       */
      method: "codex/missingThreads/updated";
      params: {
        status: "archived" | "confirmationRequired";
        threadIds: string[];
        missingCount: number;
        totalCount: number;
        /** Active PwrAgent profile, so the prompt can name what is affected. */
        profileName: string;
        archivedCount?: number;
        failedCount?: number;
        failures?: { threadId: string; error: string }[];
      };
    }
  | {
      method: "turn/cancelled";
      params: {
        threadId: string;
        turnId: string;
        /** ACP accepted the stop, and its prompt result can still report usage. */
        acpPromptSettling?: true;
        turn: {
          id: string;
          /** Attribution only; never a permission or consent source. */
          rootTurnId?: string | null;
          status: "cancelled";
          startedAt?: number | null;
          completedAt?: number | null;
          durationMs?: number | null;
        };
      };
    }
  | {
      method: "item/started" | "item/completed";
      params: {
        startedAtMs?: number;
        completedAtMs?: number;
        threadId: string;
        turnId?: string;
        /** Server- or owner-correlated root turn ID when this item runs inside a child turn (e.g. inline Codex review). */
        rootTurnId?: string | null;
        item: {
          id: string;
          type: string;
          text?: string;
          startedAtMs?: number | null;
          completedAtMs?: number | null;
          memoryCitation?: AppServerMemoryCitation | null;
          fragments?: Array<{ hookRunId: string; text: string }>;
          origin?: AppServerThreadMessageOrigin;
          /**
           * A `userMessage` the owner accepted into a turn that was already
           * running. It joins that turn rather than opening it, so it never
           * stands in for the message that started the turn.
           */
          steered?: boolean;
          review?: string;
          command?: string;
          commandAction?: AppServerCommandAction;
          toolName?: string;
          success?: boolean;
          arguments?: Record<string, unknown>;
          data?: Record<string, unknown>;
          sources?: AppServerSource[];
        };
      };
    }
  | {
      method: "item/plan/delta";
      params: {
        threadId: string;
        turnId?: string;
        item: {
          id: string;
          type: "plan";
        };
        delta: string;
      };
    }
  | {
      method: "turn/plan/updated";
      params: {
        threadId: string;
        turnId: string;
        plan: {
          explanation?: string;
          steps: Array<{
            step: string;
            status: "pending" | "in_progress" | "completed";
          }>;
        };
      };
    }
  | {
      method: "turn/diff/updated";
      params: {
        threadId: string;
        turnId?: string;
        diff: string;
      };
    }
  | {
      method: "item/fileChange/patchUpdated";
      params: {
        threadId: string;
        turnId: string;
        itemId: string;
        changes: Array<{
          path: string;
          kind: unknown;
          diff: string;
        }>;
      };
    }
  | {
      method: "item/reasoning/textDelta";
      params: {
        threadId: string;
        turnId: string;
        itemId: string;
        delta: string;
        contentIndex: number;
      };
    }
  | {
      method: "item/reasoning/summaryTextDelta";
      params: {
        threadId: string;
        turnId: string;
        itemId: string;
        delta: string;
        summaryIndex: number;
      };
    }
  | {
      method: "item/reasoning/summaryPartAdded";
      params: {
        threadId: string;
        turnId: string;
        itemId: string;
        summaryIndex: number;
      };
    }
  | {
      method: "hook/started" | "hook/completed";
      params: {
        threadId: string;
        turnId?: string | null;
        run: {
          id: string;
          eventName: string;
          handlerType?: string;
          executionMode?: string;
          scope?: string;
          sourcePath?: string;
          source?: string;
          status: string;
          statusMessage?: string | null;
          durationMs?: number | bigint | null;
          entries?: Array<{
            kind: string;
            text: string;
          }>;
        };
      };
    }
  | {
      method: "turn/requestApproval" | "review/requestApproval";
      params: AppServerPendingRequestNotification["params"];
    }
  | AppServerToolRequestUserInputNotification
  | AppServerMcpElicitationRequestNotification
  | {
      method: "thread/status/changed";
      params: {
        threadId: string;
        status: {
          type: string;
        };
      };
    }
  | {
      method: "thread/archived";
      params: {
        threadId: string;
      };
    }
  | {
      method: "thread/unarchived";
      params: {
        threadId: string;
      };
    }
  | {
      method: "archiveCleanup/progress";
      params: ArchiveCleanupProgress;
    }
  | {
      method: "thread/archiveCleanup/completed";
      params: {
        threadId: string;
        archivedAt: number;
        /** Recovery and released references report together, without archive action toasts. */
        reporting?: "background";
        cleanup: ArchiveThreadCleanupResult[];
        error?: string;
        /** The archived thread's title. Older owners omit it. */
        threadTitle?: string;
      };
    }
  | {
      method: "thread/deleted";
      params: {
        threadId: string;
      };
    }
  | {
      method: "serverRequest/resolved";
      params: {
        threadId: string;
        turnId?: string;
        requestId: string;
      };
    }
  | {
      method: "mcpServer/elicitation/complete";
      params: {
        threadId: string;
        serverName?: string;
        elicitationId: string;
        requestId?: string;
      };
    }
  | {
      method: "thread/questionnaireActivity/updated";
      params: {
        threadId: string;
        requestId: string;
      };
    }
  | {
      method: "thread/launchedThreads/updated";
      params: {
        threadId: string;
        launchId: string;
      };
    }
  | {
      method: "thread/tokenUsage/updated";
      params: {
        threadId: string;
        turnId?: string;
        model?: string;
        tokenUsage: unknown;
      };
    }
  | {
      /**
       * How full a thread's context window is, with no token breakdown. ACP
       * `usage_update` reports only this. It is not usage: nothing here can
       * be priced or folded into turn totals, so it must never travel as
       * `thread/tokenUsage/updated`.
       */
      method: "thread/contextWindow/updated";
      params: {
        threadId: string;
        turnId?: string;
        usedTokens: number;
        modelContextWindow: number;
        /** Optional provider-reported cumulative session cost (e.g. ACP `usage_update.cost`). */
        cost?: { amount: number; currency: string };
        /** Ordinary live model calls omit this. Session readings may be cached. */
        source?: "compaction" | "session";
      };
    }
  | {
      /** Sent when the owner's transient compaction status changes. */
      method: "thread/autoCompaction/updated";
      params: AppServerThreadAutoCompactionStatus;
    }
  | {
      /** Sent when the owner's transient turn-recovery status changes. */
      method: "thread/turnRecovery/updated";
      params: AppServerThreadTurnRecoveryStatus;
    }
  | {
      /** Sent when the owner stores a finished turn's usage row, which its transcript shows. */
      method: "thread/usageActivity/recorded";
      params: { threadId: string; turnId?: string };
    }
  | {
      method: "thread/pricing/updated";
      params: {
        /** Owner listeners may receive changed turn lines. Viewers refetch their selected display. */
        /** Transcript accounting turns to refresh. An absent list invalidates all loaded turns. */
        changedTurnIds?: string[];
        /** A change requires a full transcript accounting refresh, even when turn IDs are known. */
        pricingHistoryRevision?: string;
        displayInvalidated?: true;
        threadId: string;
        pricing: {
          /** Observed context compactions, oldest first. */
          compactions?: ThreadCompactionRecord[];
          lines: ThreadUsageLineRecord[];
          summaries: ThreadPricingSummary[];
        };
        triggeredSpendAlerts?: ThreadSpendAlert[];
      };
    }
  | {
      method: "thread/toolAccounting/updated";
      params: {
        incidentSummary?: ThreadIncidentSummary;
        displayInvalidated?: true;
        threadId: string;
        toolAccounting: ThreadToolAccounting;
        /**
         * The operator's persisted disposition for this thread's incident
         * card. Carried here so a renderer that just launched knows what was
         * dismissed or muted before it existed, without a per-thread read.
         */
        incidentNotice?: ThreadToolIncidentNoticeState;
        triggeredAlerts?: ThreadToolInvocationAlert[];
      };
    }
  | {
      method: "account/rateLimits/updated";
      params: {
        rateLimits: unknown;
      };
    }
  | {
      method: "account/updated";
      params: {
        account?: unknown;
      };
    }
  | {
      method: "backend/acpRuntimeCapabilities/updated";
      params: {
        backend: AppServerBackendKind;
      };
    }
  | {
      method: "backend/providerStatus/updated";
      params: {
        backend: AppServerBackendKind;
      };
    }
  | {
      method: "navigation/invalidated";
      params: {
        sourceMethod: string;
        /** A PR watch notice that only changes Auto-fix detail. */
        ciWatchMarksChanged?: false;
        directoryKey?: string;
        directoryGitRevisions?: NavigationDirectoryGitRevisions;
        /** Complete Git-only delta of one provider's reconciled inventory. */
        directoryGitBackend?: AppServerBackendScope;
        directoryGitChanges?: readonly { key: string; revisions: NavigationDirectoryGitRevisions }[];
        /** Complete delta of one provider's reconciled inventory, when no thread changed groups. */
        reconciledRows?: import("../navigation-query-events").NavigationReconciledRows;
        /** Complete delta of one provider's reconciled inventory when directory activity or launchpads changed without membership changes. */
        reconciledDirectories?: import("../navigation-query-events").NavigationReconciledDirectories;
        /** Capture-only reconciliation correlation. Never used as a navigation proof. */
        reconciliationDiagnostic?: import("../navigation-reconciliation-diagnostics").NavigationReconciliationDiagnostic;
        threadId?: string;
        threadIds?: string[];
        settled?: boolean;
        sidebarEnrichmentRows?: readonly NavigationIdentity[];
        automationId?: string;
        runId?: string;
      };
    }
  | {
      method: "navigation/sidebarEnrichment/updated";
      params: { sidebarEnrichmentRows?: readonly NavigationIdentity[] };
    }
  | {
      method: "navigation/providerThreads/refreshed";
      params: {
        backend?: AppServerBackendKind;
        failedProviders: number;
      };
    }
  | {
      method: "backend/acpUpdateStatus/updated";
      params: {
        backend: AppServerBackendKind;
      };
    }
  | {
      method: "item/commandExecution/outputDelta";
      params: {
        threadId: string;
        turnId?: string;
        itemId: string;
        delta: string;
      };
    }
  | {
      method: "item/commandExecution/terminalInteraction";
      params: {
        threadId: string;
        turnId?: string;
        itemId: string;
        processId?: string;
        stdin?: string;
      };
    }
  | {
      method: "item/fileChange/outputDelta";
      params: {
        threadId: string;
        turnId?: string;
        itemId: string;
        delta: string;
        /** UTF-16 lengths of the original records in a batched delivery. */
        deltaLengths?: number[];
      };
    }
  | {
      method: "item/mcpToolCall/progress";
      params: {
        threadId: string;
        turnId: string;
        itemId: string;
        message: string;
      };
    }
  | {
      method: "mcpServer/startupStatus/updated";
      params: {
        name?: string;
        serverName?: string;
        status?: "starting" | "ready" | "failed" | "cancelled";
        error?: string | null;
        [key: string]: unknown;
      };
    }
  | {
      method: "mcpServer/oauthLogin/completed";
      params: {
        name?: string;
        serverName?: string;
        success?: boolean;
        error?: string;
        [key: string]: unknown;
      };
    }
  | {
      method: "thread/started";
      params: {
        /** The owner already has this Codex thread in its complete navigation inventory. */
        navigationChanged?: false;
        threadId?: string;
        thread?: Record<string, unknown>;
      };
    }
  | {
      /**
       * A start that prepares a workspace before its thread exists, such as
       * a to-do card's new worktree and its environment setup. Each start
       * reports `starting` before any workspace work, `landed` once the
       * provider names the thread and before the owner announces it, and
       * `ended` exactly once, last, after any rollback.
       */
      method: "thread/start/pending";
      params: AppServerPendingThreadStartReport;
    }
  | {
      method: "warning";
      params: {
        threadId?: string;
        message: string;
        presentation?: "activity-only";
        entry?: AppServerThreadActivityEntry;
      };
    }
  | {
      method: "configWarning";
      params: {
        summary: string;
        details?: string | null;
        path?: string;
        range?: unknown;
        trustedProjectPath?: string;
        configPath?: string;
      };
    }
  | { method: "thread/goal/updated"; params: { threadId: string; turnId?: string; goal: ThreadGoalView } }
  | { method: "thread/goal/cleared"; params: { threadId: string } }
  | { method: "thread/goal/controlChanged"; params: { threadId: string; state: ThreadGoalState } }
  | {
      method: "thread/name/updated";
      params: {
        threadId: string;
        threadName?: string;
        /**
         * Where the new name came from, when the emitter knows. A rename
         * carries no provenance of its own, so a recorder that guesses calls
         * every generated title an operator rename. Optional because a
         * provider-forwarded or federated rename genuinely does not know;
         * absent means "assume an operator", which is what every consumer
         * assumed before this existed. Read it with
         * `normalizeRenamedTitleSource` — the type is a compile-time contract
         * and a federated payload is another instance's JSON.
         */
        titleSource?: AppServerRenamedTitleSource;
        /** Host-attributed Agent tool rename, shown in the notification rail. */
        renameOrigin?: "agent_tool";
        /** Previous title, when known, for an in-window Undo action. */
        previousThreadName?: string;
      };
    }
  | {
      method: "thread/compacted";
      params: {
        threadId: string;
        itemId?: string;
      };
    }
  | {
      method: "thread/claudeSession/recovered";
      params: { threadId: string };
    }
  | {
      method: "thread/rewound";
      params: {
        threadId: string;
        /** ACP prompt index the rewind removed from; absent for other providers. */
        targetPromptIndex?: number;
        updatedAt: number;
      };
    }
  | {
      method: "thread/executionMode/updated";
      params: {
        threadId: string;
        executionMode: ThreadExecutionMode;
      };
    }
  | {
      method: "thread/executionMode/queued";
      params: {
        threadId: string;
        queuedExecutionMode: ThreadExecutionMode;
        queuedAt: number;
        queuedNativeMode?: string;
        fromLabel?: string;
        toLabel?: string;
      };
    }
  | {
      /** A thread's checkout hibernated, began or advanced a restore, came
       * back, or its Keep it awake setting changed. `workspace` is the
       * hibernated checkout as the thread card shows it, null once the
       * checkout is awake, and absent when only `keepAwake` changed. */
      method: "thread/checkoutHibernation/updated";
      params: {
        threadId: string;
        workspace?: ThreadHibernatedWorkspace | null;
        keepAwake?: boolean;
        /** Sent once with `workspace: null` when the checkout came back on a
         * detached HEAD instead of its branch. */
        restoredDetached?: {
          worktreePath: string;
          detachedFrom: NonNullable<WorktreeSnapshotSummary["detachedFrom"]>;
        };
      };
    }
  | {
      method: "thread/executionMode/queueCleared";
      params: {
        threadId: string;
        reason: "applied" | "cancelled";
      };
    }
  | {
      method: "thread/reviewStart/updated";
      params: {
        threadId: string;
        pendingReviewId: string;
        status: "started" | "cancelled" | "failed";
        reviewThreadId?: string;
        reviewTurnId?: string;
        error?: string;
      };
    }
  | {
      method: "thread/modelSettings/updated";
      params: {
        threadId: string;
        model?: string;
        fastMode?: boolean;
        /** null explicitly removes the override across JSON transports. */
        cyberAccessProgram?: CyberAccessProgram | null;
        reasoningEffort?: string;
        serviceTier?: string;
      };
    }
  | {
      method: "thread/mcpConnections/updated";
      params: {
        threadId: string;
        connectionIds: string[];
        providerServersEnabled: boolean;
      };
    }
  | {
      method: "thread/prAutoDispatch/updated";
      params: {
        threadId: string;
        enabled: boolean;
      };
    }
  | {
      method: "thread/prAutoDispatch/pendingUpdated";
      params: {
        threadId: string;
        pending: ThreadPrAutoDispatchPending | null;
      };
    }
  | {
      method: "thread/codexSettings/observed";
      params: {
        threadId: string;
        model?: string;
        fastMode?: boolean;
        reasoningEffort?: string;
        serviceTier?: string | null;
        rawServiceTier?: string | null;
      };
    }
  | {
      method: "thread/acpRuntime/updated";
      params: {
        threadId: string;
        acpRuntime?: AppServerAcpSessionRuntimeState;
      };
    }
  | {
      method: "thread/availableCommands/updated";
      params: {
        threadId: string;
        commands: AppServerAvailableCommandSummary[];
        /** Full skill replacement when the provider identifies skills in the advertisement. */
        skills?: AppServerSkillSummary[];
        /** Workspace where this command list was observed, when known. */
        cwd?: string;
      };
    }
  | {
      method: "skills/changed";
      params: {
        cwd?: string;
        cwds?: string[];
        reason?: string;
        [key: string]: unknown;
      };
    }
  | {
      method: "thread/codexEnvironment/updated";
      params: {
        threadId: string;
        codexEnvironmentRuntime?: CodexThreadEnvironmentRuntime;
      };
    }
  | {
      method: "thread/agent/updated";
      params: {
        threadId: string;
      };
    }
  | {
      method: "navigation/threadDirectories/updated";
      params: {
        reason: "selected-thread" | "full-reconcile" | "thread-created";
        threadIds: string[];
      };
    }
  | {
      method: "thread/automations/updated";
      params: {
        threadId: string;
      };
    }
  | {
      /**
       * A decisions_invoke batch on this thread started, finished another
       * tenth of its items, or ended. Local windows read the batch from the
       * owner's decisions service; nothing about it is persisted.
       */
      method: "thread/decisionBatches/updated";
      params: {
        threadId: string;
        batchId: string;
        status: "running" | "success" | "failed" | "cancelled";
      };
    }
  | {
      /**
       * What the thread's running sub-agents are doing now, keyed by their
       * Sub-agents card (`monitorId`): one line such as "Reading app.css".
       * Carries only changes (`SubAgentActivityChanges`): lines that started
       * or changed, and the cards whose line ended. A window that missed an
       * event shows a line from the sub-agent's next tool call on, and shows
       * none once its card stops running. Live only: never persisted, and it
       * changes with every tool call a sub-agent makes, so it never
       * invalidates navigation.
       */
      method: "thread/subAgentActivity/updated";
      params: { threadId: string } & import("../sub-agent-activity-lines").SubAgentActivityChanges;
    }
  | {
      /**
       * The full set of commands and sub-agents a backend reports running for
       * the thread. Replaces the previous set. Claude publishes its task set.
       * Codex has no such event, so the desktop registry publishes a Codex
       * thread's background terminals whenever their membership changes.
       */
      method: "thread/backgroundTasks/updated";
      params: {
        threadId: string;
        tasks: AppServerBackgroundTask[];
      };
    }
  | {
      /**
       * The set of turns a backend scheduled in its own session changed.
       * Claude reports it at each turn's end and after each wake tool.
       */
      method: "thread/sessionWakes/updated";
      params: {
        threadId: string;
        /** Omitted for an invalidation. Read pending wakes on demand. */
        wakes?: AppServerBackendWake[];
        /** The owner's compact scheduled return also changed, including a clear. */
        navigationChanged?: boolean;
      };
    }
  | {
      method: "thread/taskMonitorWakeGuard/updated";
      params: { threadId: string; trippedGeneration?: number };
    }
  | {
      method: "thread/subAgents/updated";
      params: {
        threadId: string;
        /** False only for producer-proven detail/accounting changes. */
        navigationChanged?: false;
        /** Owner-correlated inner turn -> outer review root turn ID for inline native Codex reviews. */
        correlatedTurn?: {
          turnId: string;
          rootTurnId: string;
        };
        subAgents?: ThreadSubAgentSummary[];
      };
    }
  | {
      method: "thread/subAgentFailures/dismissed";
      params: { threadId: string };
    }
  | {
      method: "automation/run/updated";
      params: {
        threadId: string;
        automationId: string;
        automationName?: string;
        /** The run's error, for a bound conversation's failure notice. */
        errorMessage?: string;
        failureReason?: AutomationRunFailureReason;
        finalText?: string;
        outputDecision?: AutomationRunOutputDecision;
        runId: string;
        status:
          | "pending"
          | "queued"
          | "running"
          | "completed"
          | "failed"
          | "cancelled"
          | "skipped";
      };
    }
  | {
      method: "automation/run/transcript/updated";
      params: {
        runId: string;
      };
    }
  | {
      method: "thread/incomingWork";
      params: {
        threadId: string;
        turnId: string;
        deliveryId: string;
        incomingWork: ThreadIncomingWorkSummary;
      };
    }
  | {
      method: "thread/turnQueue/updated";
      params: {
        threadId: string;
        queueEntryId: string;
        /** The queue withdrew an unsent wake for its owner to re-evaluate. */
        recheck?: true;
        /** More terminal receipts for this same delivery follow. */
        moreMembers?: true;
        /** Owner-clock creation time for ordering against navigation snapshots. */
        queueEntryCreatedAt?: number;
        messageOrigin?: AppServerThreadMessageOrigin;
        incomingWork?: ThreadIncomingWorkSummary;
        origin: "manual" | "automation" | "messaging" | "scheduled";
        status:
          | "queued"
          | "started"
          | "blocked"
          | "held"
          | "failed"
          | "cancelled"
          | "terminal";
        /**
         * Truncated first text of the queued input on "queued" events, so
         * windows that did not submit the entry can mirror a chip without
         * waiting for the next navigation snapshot.
         */
        displayText?: string;
        /** Explicit model override on the queued entry. */
        model?: string;
        /** The owner replaced pending input, so existing previews must refresh. */
        inputUpdated?: boolean;
        /**
         * Generated display title. Sent on a refresh once the helper answers;
         * an `inputUpdated` refresh without one clears the previous title.
         */
        title?: string;
        position?: number;
        turnId?: string;
        automationRunId?: string;
        automationName?: string;
        errorMessage?: string;
        manualReleaseRequired?: boolean;
        /**
         * On "queued" and "held" events: the operator paused the entry.
         * Owners that predate pausing never send it.
         */
        paused?: boolean;
        /** See `ThreadQueuedTurnSummary.pauseRevision`. */
        pauseRevision?: number;
        finalText?: string;
        terminalStatus?: string;
      };
    }
  | {
      /** The operator moved a waiting entry; the FIFO now runs in this order. */
      method: "thread/turnQueue/reordered";
      params: {
        threadId: string;
        queueEntryIds: string[];
      };
    }
  | {
      method: "thread/scheduledAction/updated";
      params: {
        action: ScheduledThreadAction;
      };
    }
  | {
      /**
       * The owner's agent notices changed: one was delivered, dismissed,
       * scheduled or cancelled. Windows re-read the snapshot.
       */
      method: "agentNotifications/updated";
      params: { threadId?: string };
    }
  | {
      /**
       * The owner's Setup Proposals changed: one was requested, decided,
       * refreshed, expired, or recovered. Viewers re-read the owner's list.
       */
      method: "setupProposals/updated";
      params: { proposalId?: string; threadId?: string };
    }
  | {
      method: "thread/reactions/updated";
      params: {
        threadId: string;
        /** Complete reaction set, ordered by insertion. */
        reactions: string[];
      };
    }
  | {
      method: "thread/lock/updated";
      params: {
        threadId: string;
        /** Absent once the thread is unlocked. */
        lock?: ThreadLock;
      };
    }
  | {
      method: "thread/pin/added";
      params: {
        threadId: string;
        pinnedRank: string;
      };
    }
  | {
      method: "thread/pin/removed";
      params: {
        threadId: string;
      };
    }
  | {
      /** Settle or Unsettle, including the unsettle any turn start makes. */
      method: "thread/settled/updated";
      params: {
        threadId: string;
        /** Absent once the thread is unsettled. */
        settledAt?: number;
        /**
         * One commit that changed several threads the same way, such as
         * Settle Unpinned… or a turn start un-settling a tray, is announced
         * once: every changed thread, `threadId` first.
         */
        threadIds?: string[];
      };
    }
  | {
      /** Snooze or early Unsnooze (including operator reply unsnooze). */
      method: "thread/snooze/updated";
      params: {
        threadId: string;
        /** Absent once the thread is unsnoozed. */
        snoozedUntil?: number;
        snoozedAt?: number;
        threadIds?: string[];
      };
    }
  | {
      method: "thread/pin/reordered";
      params: {
        pinnedRanks: Record<string, string>;
      };
    }
  | {
      method: "navigation/remoteThreadPins/changed";
      params: {
        /** Instance the pinned/unpinned thread lives on. */
        instanceId: string;
        /**
         * Absent for instance-wide changes: a background pinned-summary
         * refresh landing, or peer-revocation pin cleanup.
         */
        threadId?: string;
        pinned?: boolean;
        /** Whether the saved mount set changed, independent of pin rank or snapshot updates. */
        membershipChanged?: boolean;
        /** Correlates a completed explicit mount with its IPC reply. */
        publicationId?: string;
        /** All departing root anchors when the mount also ranks a companion. */
        anchorChanges?: NavigationIdentity[];
        /** Complete changed-row set from a published summary refresh whose
         * membership and placement are unchanged. Absent for pin mutations,
         * discovery, archive proofs and availability transitions. Only complete
         * child collections may use it as an exclusion proof. */
        rowChanges?: Array<{ backend: AppServerBackendKind; threadId: string; ownerInstanceId: string }>;
      };
    }
  | {
      method: "thread/parent/set";
      params: {
        threadId: string;
        parentThreadId: string;
        parentThreadBackend?: AppServerBackendKind;
        parentThreadInstanceId?: string;
      };
    }
  | {
      method: "thread/parent/cleared";
      params: {
        threadId: string;
      };
    }
  | {
      method: "thread/subthreadOrder/updated";
      params: {
        parentThreadId: string;
        threadIds?: string[];
      };
    }
  | {
      method: "thread/subthreadsCollapsed/updated";
      params: {
        parentThreadId: string;
        collapsed: boolean;
      };
    }
  | {
      method: "thread/pullRequests/updated";
      params: {
        threadId: string;
        prs: PrSummary[];
      };
    }
  | {
      method: "pullRequest/status/updated";
      params: {
        prKey: string;
        pr: PrSummary;
      };
    }
  /**
   * Directory pin lifecycle — mirror of `thread/pin/*` minus the
   * implicit per-backend dimension (directories are
   * backend-agnostic, so pin order is global). Emitted by the IPC
   * handlers in `app-server.ts` after the overlay store write
   * succeeds. The renderer's `useThreadNavigation` listens for these
   * and patches the local snapshot in place so cross-window pin
   * mutations propagate within one bus tick.
   * See plan: 2026-05-09-002-feat-directory-pinning-plan.md Unit F.
   */
  | {
      method: "navigation/thread/seen";
      params: { threadId: string; seenUpdatedAt?: number };
    }
  | {
      method: "thread/stackHold/updated";
      params: { threadId: string; opId: string; held: boolean };
    }
  | {
      method: "navigation/directory/seen";
      params: { directoryKey: string; changedCount: number };
    }
  | {
      method: "navigation/directory/removed";
      params: { directoryKey: string };
    }
  /** See `NAVIGATION_DIRECTORY_SET_CHANGED_METHOD`. */
  | {
      method: "navigation/directorySet/changed";
      params: { reason: "changed" | "subscribed" };
    }
  | {
      method: "directory/pin/added";
      params: {
        directoryKey: string;
        pinnedRank: string;
      };
    }
  | {
      method: "directory/pin/removed";
      params: {
        directoryKey: string;
      };
    }
  | {
      method: "directory/pin/reordered";
      params: {
        pinnedRanks: Record<string, string>;
      };
    }
  | {
      method: "directory/threadsCollapsed/updated";
      params: {
        directoryKey: string;
        collapsed: boolean;
      };
    }
  | {
      method: "directory/settledCollapsed/updated";
      params: {
        directoryKey: string;
        collapsed: boolean;
      };
    }
  | {
      method: "directory/snoozedCollapsed/updated";
      params: {
        directoryKey: string;
        collapsed: boolean;
      };
    }
  | {
      method: "directory/forgeAutomation/updated";
      params: {
        directoryKey: string;
        /** Null when the project is back to the defaults. */
        automation: ProjectForgeAutomation | null;
      };
    }
  | { method: "federation/shutdown/changed"; params: { notices: FederationPeerShutdown[] } }
  | { method: "federation/health/changed"; params: Record<string, never> }
  | FederationPeerStatusChangedNotification
  | FederationEventStreamChangedNotification
  | FederationCelestialIconsChangedNotification
  | FederationShortNamesChangedNotification
  | StarMapArrangementChangedNotification
  | StarMapIntakeStatusNotification
  | FactoryReviewCoverageUpdatedNotification
  | AppServerPendingRequestNotification;

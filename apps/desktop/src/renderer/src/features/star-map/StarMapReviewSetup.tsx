import { ReviewAutoFixSwitch } from "../composer/ReviewAutoFixSwitch";
import { REVIEW_NEXT_STEP_OPEN_FINDINGS, reviewNextStepError, ReviewNextStepField, suggestsPullRequest } from "../composer/ReviewNextStepField";
import { resolveReviewRunMode } from "../../lib/review-run-mode";
import { ReviewLocationDropdown } from "../composer/ReviewLocationDropdown";
import { reviewThreadForWorkspace } from "../../../../shared/pull-request-review";
import type { NavigationDirectoryView as NavigationDirectorySummary } from "../../lib/navigation-loaded-rows";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { buildReviewBranchOptions, findPreferredReviewWorkspaceCwd } from "@pwragent/shared/review-branches";
import { type AppServerReviewTarget } from "@pwragent/shared/contracts/normalized-app-server";
import { type BackendSummary } from "@pwragent/shared/contracts/backend";
import { type ReviewAfterAction, type ReviewRunMode } from "@pwragent/shared/contracts/agent";
import { type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";

type ReviewTargetChoice = AppServerReviewTarget["type"];
type ReviewDirectory = Pick<NavigationDirectorySummary, "key" | "path"> & {
  gitStatus?: Partial<NonNullable<NavigationDirectorySummary["gitStatus"]>>;
};

export type StarMapReviewRequest = {
  runMode?: ReviewRunMode;
  afterReview?: ReviewAfterAction;
  continuation?: string;
  cwd?: string;
  target: AppServerReviewTarget;
};

type StarMapReviewSetupProps = {
  busy: boolean;
  backend?: BackendSummary;
  directories: readonly ReviewDirectory[];
  error?: string;
  onCancel: () => void;
  onSubmit: (request: StarMapReviewRequest) => void;
  /** Settings -> General -> Reviews. The switch starts here and still changes one review. */
  reviewAutoFixDefault?: boolean;
  /** False for a thread another machine owns: Federation does not carry a next step. */
  nextStepSupported?: boolean;
  submitting: boolean;
  thread: NavigationThreadSummary;
};

type ReviewWorkspaceOption = {
  cwd: string;
  key: string;
  label: string;
};

const REVIEW_TARGET_OPTIONS: Array<{
  description: string;
  label: string;
  target: ReviewTargetChoice;
}> = [
  {
    target: "baseBranch",
    label: "Base branch",
    description: "Compare this branch with a base branch",
  },
  {
    target: "uncommittedChanges",
    label: "Current changes",
    description: "Review staged, unstaged, and untracked files",
  },
  {
    target: "commit",
    label: "Commit",
    description: "Review one commit by SHA",
  },
  {
    target: "custom",
    label: "Custom",
    description: "Review using custom instructions",
  },
];

function buildReviewWorkspaceOptions(
  thread: NavigationThreadSummary,
): ReviewWorkspaceOption[] {
  const options: ReviewWorkspaceOption[] = [];
  const seen = new Set<string>();
  for (const directory of thread.linkedDirectories) {
    const cwd = (directory.worktreePath ?? directory.path).trim();
    if (!cwd || seen.has(cwd)) continue;
    seen.add(cwd);
    options.push({
      cwd,
      key: `${directory.id}:${cwd}`,
      label: directory.label.trim() || cwd,
    });
  }
  return options;
}

function normalizeWorkspacePath(value?: string): string | undefined {
  const normalized = value?.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized || undefined;
}

function workspaceMatches(left?: string, right?: string): boolean {
  const normalizedLeft = normalizeWorkspacePath(left);
  const normalizedRight = normalizeWorkspacePath(right);
  return Boolean(
    normalizedLeft
    && normalizedRight
    && normalizedLeft === normalizedRight,
  );
}

function findReviewDirectory(
  directories: readonly ReviewDirectory[],
  thread: NavigationThreadSummary,
  workspaceCwd?: string,
): ReviewDirectory | undefined {
  const linkedDirectory = thread.linkedDirectories.find((directory) =>
    workspaceMatches(directory.worktreePath, workspaceCwd)
    || workspaceMatches(directory.path, workspaceCwd)
  );
  return directories.find((directory) =>
    workspaceMatches(directory.path, workspaceCwd)
    || workspaceMatches(directory.path, linkedDirectory?.path)
    || workspaceMatches(directory.path, linkedDirectory?.worktreePath)
    || workspaceMatches(
      directory.key.startsWith("directory:")
        ? directory.key.slice("directory:".length)
        : directory.key,
      workspaceCwd,
    )
  );
}

function buildReviewRequest(params: {
  branch: string;
  commit: string;
  customInstructions: string;
  runMode?: ReviewRunMode;
  target: ReviewTargetChoice;
  workspaceCwd?: string;
}): StarMapReviewRequest | undefined {
  const cwd = params.workspaceCwd?.trim() || undefined;
  if (params.target === "uncommittedChanges") {
    return {
      ...(cwd ? { cwd } : {}),
      runMode: params.runMode,
      target: { type: "uncommittedChanges" },
    };
  }
  if (params.target === "baseBranch") {
    const branch = params.branch.trim();
    return branch
      ? {
          ...(cwd ? { cwd } : {}),
          runMode: params.runMode,
          target: { type: "baseBranch", branch },
        }
      : undefined;
  }
  if (params.target === "commit") {
    const sha = params.commit.trim();
    return sha
      ? {
          ...(cwd ? { cwd } : {}),
          runMode: params.runMode,
          target: { type: "commit", sha, title: null },
        }
      : undefined;
  }
  const instructions = params.customInstructions.trim();
  return instructions
    ? {
        ...(cwd ? { cwd } : {}),
        runMode: params.runMode,
        target: { type: "custom", instructions },
      }
    : undefined;
}

export function StarMapReviewSetup(props: StarMapReviewSetupProps) {
  const { busy, onCancel, onSubmit, submitting } = props;
  const workspaceOptions = useMemo(
    () => buildReviewWorkspaceOptions(props.thread),
    [props.thread],
  );
  const preferredWorkspace = findPreferredReviewWorkspaceCwd(props.thread);
  const initialWorkspace =
    preferredWorkspace
    ?? (workspaceOptions.length === 1 ? workspaceOptions[0]?.cwd : undefined);
  const [workspaceCwd, setWorkspaceCwd] = useState(initialWorkspace);
  const selectedDirectory = useMemo(
    () => findReviewDirectory(props.directories, props.thread, workspaceCwd),
    [props.directories, props.thread, workspaceCwd],
  );
  const branchOptions = useMemo(
    () => buildReviewBranchOptions({
      directory: selectedDirectory,
      thread: reviewThreadForWorkspace({
        cwd: workspaceCwd,
        directory: selectedDirectory,
        thread: props.thread,
      }),
    }),
    [props.thread, selectedDirectory, workspaceCwd],
  );
  const [target, setTarget] = useState<ReviewTargetChoice>("baseBranch");
  const [branch, setBranch] = useState(branchOptions[0] ?? "main");
  const [branchEdited, setBranchEdited] = useState(false);
  const [commit, setCommit] = useState("");
  const [customInstructions, setCustomInstructions] = useState("");
  const [runMode, setRunMode] = useState<ReviewRunMode>();
  const targetRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const dialogRef = useRef<HTMLElement | null>(null);
  const branchListId = useId();
  const commitListId = useId();

  useEffect(() => {
    // The compact editor also synchronizes editability when this mounts and
    // can reclaim focus during that transaction. Focus one frame later, as
    // the main review composer does, so keyboard commands land in the setup.
    const frame = requestAnimationFrame(() => {
      targetRefs.current[0]?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    if (!branchEdited && branchOptions[0]) {
      setBranch(branchOptions[0]);
    }
  }, [branchEdited, branchOptions]);

  // Follows the Settings default until the operator clicks, as the composer
  // panel does, so a setting that loads after the card opens still applies.
  // A click lasts for this one review.
  const [autoFixChoice, setAutoFixChoice] = useState<boolean>();
  const autoFix = autoFixChoice ?? props.reviewAutoFixDefault !== false;
  const autoFixSupported = props.backend?.capabilities.reviewAutoFix === true;
  const afterReview: ReviewAfterAction | undefined = autoFixSupported
    ? autoFix ? "auto-fix" : "wait"
    : undefined;
  const [nextStep, setNextStep] = useState("");
  const continuation = nextStep.trim();
  const stepError = reviewNextStepError(props.nextStepSupported, continuation);
  const stepBlocked = Boolean(stepError);
  const reviewRunModeDecision = resolveReviewRunMode({
    ownerSummary: props.backend,
    requestedRunMode: runMode,
    reviewerBackend: props.thread.source,
    reviewerSummary: props.backend,
    cyberAccessProgram: props.thread.source === "codex" ? props.thread.cyberAccessProgram : undefined,
    thread: props.thread,
    workspaceCwd,
  });
  const request = useMemo(
    () => buildReviewRequest({
      branch,
      commit,
      customInstructions,
      runMode: reviewRunModeDecision.explicitRunModeSupported
        ? reviewRunModeDecision.runMode : undefined,
      target,
      workspaceCwd,
    }),
    [
      branch,
      commit,
      customInstructions,
      reviewRunModeDecision.runMode,
      reviewRunModeDecision.explicitRunModeSupported,
      target,
      workspaceCwd,
    ],
  );
  const workspaceSelectionRequired = workspaceOptions.length > 1;
  const canSubmit = Boolean(
    request
    && (!workspaceSelectionRequired || workspaceCwd)
    && !busy
    && !submitting
    && !stepBlocked
    && !reviewRunModeDecision.submissionUnavailable
  );

  const submitRequest = (): void => {
    if (canSubmit && request) {
      onSubmit({ ...request, ...(afterReview ? { afterReview } : {}), ...(continuation ? { continuation } : {}) });
    }
  };
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    submitRequest();
  };

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      // An input method's own Enter and Escape are not the card's.
      if (event.isComposing || event.keyCode === 229) return;
      const dialog = dialogRef.current;
      const targetNode = event.target;
      if (!dialog || !(targetNode instanceof Node)) return;
      const ownerCard = dialog.closest(".star-map-chat-card");
      if (!ownerCard?.contains(targetNode)) return;
      const targetElement =
        targetNode instanceof HTMLElement ? targetNode : undefined;

      if (event.key === "Escape" && !submitting) {
        if (targetElement?.closest(".composer-dropdown--open")) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onCancel();
        return;
      }
      if (
        event.key !== "Enter"
        || event.shiftKey
        || event.altKey
        || event.metaKey
        || event.ctrlKey
      ) {
        return;
      }

      const insideDialog = dialog.contains(targetNode);
      const insideDisabledComposer = Boolean(
        targetElement?.closest(".compact-composer"),
      );
      if (!insideDialog && !insideDisabledComposer) return;
      if (
        targetElement?.closest("textarea, select")
        || targetElement?.closest(".composer-dropdown")
        || targetElement?.closest("[data-review-dismiss], [data-review-suggestion]")
      ) {
        return;
      }

      const requestedTarget = targetElement
        ?.closest<HTMLElement>("[data-review-target]")
        ?.dataset.reviewTarget as ReviewTargetChoice | undefined;
      const nextRequest = requestedTarget
        ? buildReviewRequest({
            branch,
            commit,
            customInstructions,
            runMode: reviewRunModeDecision.explicitRunModeSupported
              ? reviewRunModeDecision.runMode : undefined,
            target: requestedTarget,
            workspaceCwd,
          })
        : request;
      if (
        !nextRequest
        || (workspaceSelectionRequired && !workspaceCwd)
        || busy
        || submitting
        || stepBlocked
        || reviewRunModeDecision.submissionUnavailable
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onSubmit({ ...nextRequest, ...(afterReview ? { afterReview } : {}), ...(continuation ? { continuation } : {}) });
    };

    // Capture is intentional: the Star Map layer owns Escape at its root,
    // while the disabled editor can retain focus underneath this sibling.
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [
    afterReview,
    branch,
    busy,
    commit,
    continuation,
    stepBlocked,
    customInstructions,
    onCancel,
    onSubmit,
    request,
    reviewRunModeDecision.runMode,
    reviewRunModeDecision.submissionUnavailable,
    reviewRunModeDecision.explicitRunModeSupported,
    submitting,
    workspaceCwd,
    workspaceSelectionRequired,
  ]);

  return (
    <section
      aria-label={`Start review for ${props.thread.title}`}
      className="star-map-review-setup"
      ref={dialogRef}
      role="dialog"
    >
      <header className="star-map-review-setup__header">
        <div>
          <span className="star-map-review-setup__eyebrow">Review target</span>
          <h2>Start review</h2>
        </div>
        <button
          aria-label="Close review setup"
          className="star-map-review-setup__close"
          data-review-dismiss
          disabled={props.submitting}
          onClick={props.onCancel}
          type="button"
        >
          ×
        </button>
      </header>

      <form className="star-map-review-setup__form" onSubmit={submit}>
        <div className="star-map-review-setup__content">
          {workspaceSelectionRequired ? (
            <label className="composer__review-field">
              <span>Project</span>
              <select
                aria-label="Review project"
                className="composer__review-input"
                value={workspaceCwd ?? ""}
                onChange={(event) => {
                  setWorkspaceCwd(event.target.value);
                  setBranchEdited(false);
                }}
              >
                <option disabled value="">Choose project</option>
                {workspaceOptions.map((option) => (
                  <option key={option.key} value={option.cwd}>
                    {option.label} — {option.cwd}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          <div className="composer__review-options">
            {REVIEW_TARGET_OPTIONS.map((option, index) => (
              <button
                aria-pressed={target === option.target}
                className={`composer__review-option${
                  target === option.target ? " is-active" : ""
                }`}
                data-review-target={option.target}
                key={option.target}
                onClick={() => setTarget(option.target)}
                ref={(node) => {
                  targetRefs.current[index] = node;
                }}
                type="button"
              >
                <span>{option.label}</span>
                <small>{option.description}</small>
              </button>
            ))}
          </div>

          {target === "baseBranch" ? (
            <label className="composer__review-field">
              <span>Base branch</span>
              <input
                aria-label="Base branch"
                className="composer__review-input"
                list={branchListId}
                onChange={(event) => {
                  setBranch(event.target.value);
                  setBranchEdited(true);
                }}
                value={branch}
              />
              <datalist id={branchListId}>
                {branchOptions.map((option) => (
                  <option key={option} value={option} />
                ))}
              </datalist>
            </label>
          ) : null}

          {target === "commit" ? (
            <label className="composer__review-field">
              <span>Commit SHA</span>
              <input
                aria-label="Commit SHA"
                className="composer__review-input"
                list={commitListId}
                onChange={(event) => setCommit(event.target.value)}
                placeholder="abc1234"
                value={commit}
              />
              <datalist id={commitListId}>
                {(selectedDirectory?.gitStatus?.recentCommits ?? []).map(
                  (option) => (
                    <option key={option.sha} value={option.sha}>
                      {option.subject}
                    </option>
                  ),
                )}
              </datalist>
            </label>
          ) : null}

          {target === "custom" ? (
            <label className="composer__review-field">
              <span>Instructions</span>
              <textarea
                aria-label="Review instructions"
                className="composer__review-input composer__review-input--textarea"
                onChange={(event) => setCustomInstructions(event.target.value)}
                value={customInstructions}
              />
            </label>
          ) : null}

          <div className="composer__review-field composer__review-reviewer">
            <span>Reviewer</span>
            <div className="composer__review-reviewer-chips">
              <ReviewLocationDropdown
                decision={reviewRunModeDecision}
                onChange={setRunMode}
              />
            </div>
          </div>

          {continuation && !stepBlocked && afterReview !== "auto-fix" ? (
            <p aria-hidden="true" className="composer__review-note">{REVIEW_NEXT_STEP_OPEN_FINDINGS}</p>
          ) : null}
          {props.busy ? (
            <p className="star-map-review-setup__message" role="status">
              This review can start when the current turn finishes.
            </p>
          ) : null}
        </div>

        <footer className="star-map-review-setup__actions">
          {autoFixSupported ? (
            <ReviewAutoFixSwitch
              checked={autoFix}
              disabled={props.submitting}
              onToggle={() => setAutoFixChoice(!autoFix)}
            />
          ) : null}
          {props.nextStepSupported || stepBlocked ? (
            <ReviewNextStepField
              value={nextStep}
              autoFix={afterReview === "auto-fix"}
              disabled={props.submitting}
              suggestPullRequest={suggestsPullRequest(props.thread.prs)}
              onChange={(value) => {
                if (!props.nextStepSupported && stepBlocked && !value.trim()) {
                  requestAnimationFrame(() => (dialogRef.current?.querySelector<HTMLButtonElement>("button[type=submit]:enabled")
                    ?? targetRefs.current[0])?.focus());
                }
                setNextStep(value);
              }}
              onSubmit={submitRequest}
            />
          ) : null}
          <div className="composer__review-action-buttons">
            <button
              className="composer__secondary-action"
              data-review-dismiss
              disabled={props.submitting}
              onClick={props.onCancel}
              type="button"
            >
              Cancel
            </button>
            <button
              className="composer__primary-action"
              disabled={!canSubmit}
              type="submit"
            >
              {props.submitting ? "Starting…" : "Start review"}
            </button>
          </div>
          {stepError ? <p role="alert" className="composer__review-note">{stepError}</p> : null}
          {props.error ? (
            <p className="star-map-review-setup__error" role="alert">
              {props.error}
            </p>
          ) : null}
        </footer>
      </form>
    </section>
  );
}

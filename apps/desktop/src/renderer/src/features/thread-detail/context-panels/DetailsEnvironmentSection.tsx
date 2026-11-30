import { useEffect, useState } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { CodexEnvironmentActionRun } from "@pwragent/shared/contracts/normalized-app-server";
import { Select } from "../../../components/Select";
import { PlayIcon, SettingsIcon } from "../../../icons";
import type { DesktopApi } from "../../../lib/desktop-api";
import { readRendererFederationTarget } from "../../../lib/federation-window";
import { ipcErrorMessage } from "../../../lib/open-path-failure";
import { getThreadWorkspace } from "../../composer/thread-workspace";
import { DetailsSection } from "./DetailsSection";
import {
  deriveEnvironmentChoice,
  deriveThreadEnvironmentModel,
  latestRunByAction,
  resolveEnvironmentActionId,
  type EnvironmentSelection,
} from "./details-model";

export type DetailsEnvironmentSectionProps = {
  thread: NavigationThreadSummary;
  desktopApi?: DesktopApi;
  actionRuns: readonly CodexEnvironmentActionRun[];
  onStopEnvActionRun?: (run: CodexEnvironmentActionRun, mode: "stop" | "terminate") => void;
  onRefreshNavigation?: () => Promise<void>;
  workspaceActionsBlocked?: boolean;
  onEditEnvironments?: (workspacePath: string) => void;
  /** A setup streaming for this thread, and the environment it sets up. */
  environmentSetup?: { environmentId?: string };
  /** The thread's configuration has not loaded: nothing here may change it. */
  configurationReadOnly?: boolean;
};

/** Run and error state outlives a thread switch; it shows on its own thread only. */
type ThreadScoped<T> = { threadKey: string; value: T };

/**
 * Details › Thread › Environment: the thread's environment picker, then each
 * command with its own ▶ and the state of its latest run. The composer's Run
 * split reads the same model and in-flight rule (`details-model`).
 */
export function DetailsEnvironmentSection(props: DetailsEnvironmentSectionProps) {
  const { thread } = props;
  const threadKey = `${thread.source}:${thread.id}`;
  const [selection, setSelection] = useState<EnvironmentSelection>();
  const [startingState, setStarting] = useState<ThreadScoped<string>>();
  const [errorState, setError] = useState<ThreadScoped<string>>();
  const starting = startingState?.threadKey === threadKey ? startingState.value : undefined;
  const error = errorState?.threadKey === threadKey ? errorState.value : undefined;
  const model = deriveThreadEnvironmentModel(thread);
  const choice = deriveEnvironmentChoice({
    thread,
    selection,
    runtimeEnvironmentId: thread.codexEnvironmentRuntime?.environmentId,
    runningSetup: props.environmentSetup,
  });
  // A settled choice is dropped, so a later runtime change (another window
  // returning the thread to its old environment) is not read as this choice
  // still catching up. Another thread's choice is kept: it may still be in
  // flight when its thread is shown again.
  const pending = choice.pending;
  const selectionOnScreen = selection?.backend === thread.source && selection.threadId === thread.id;
  useEffect(() => {
    if (selection && selectionOnScreen && !pending) {
      setSelection((current) => current === selection ? undefined : current);
    }
  }, [pending, selection, selectionOnScreen]);
  const runs = latestRunByAction(props.actionRuns);
  const setEnvironment = props.desktopApi?.setCodexThreadEnvironment;
  const runAction = props.desktopApi?.runCodexEnvironmentAction;
  if (model.options.length === 0 && !thread.codexEnvironmentRuntime) return null;
  const federationTarget = thread.federation?.ref.target ?? readRendererFederationTarget();
  const busy = choice.busy || props.configurationReadOnly === true;
  const workspacePath = props.workspaceActionsBlocked ? undefined : getThreadWorkspace(thread)?.sourcePath;
  // Environments are edited on the machine that runs them.
  const editPath = props.onEditEnvironments
    && federationTarget?.scope !== "remote"
    && thread.codexEnvironmentRuntime?.executionTarget !== "remote"
    ? thread.codexEnvironmentRuntime?.cwd ?? workspacePath
    : undefined;
  const select = async (value: string): Promise<void> => {
    if (!setEnvironment) return;
    const environmentId = value || undefined;
    const environment = model.options.find((option) => option.id === environmentId);
    const next: EnvironmentSelection = {
      backend: thread.source,
      threadId: thread.id,
      environmentId,
      previousEnvironmentId: thread.codexEnvironmentRuntime?.environmentId,
    };
    setSelection(next);
    setError(undefined);
    try {
      await setEnvironment({
        backend: thread.source,
        federationTarget,
        threadId: thread.id,
        environmentId,
        actionId: resolveEnvironmentActionId(
          environment,
          undefined,
          thread.codexEnvironmentRuntime?.selectedActionIdByEnvironmentId,
        ),
      });
      // Only this call's own choice: a later one owns the picker now.
      setSelection((current) => current === next ? { ...next, applied: true } : current);
      await props.onRefreshNavigation?.();
    } catch (reason) {
      setSelection((current) => current === next ? undefined : current);
      setError({ threadKey, value: ipcErrorMessage(reason) });
    }
  };
  const run = async (actionId: string): Promise<void> => {
    if (!runAction) return;
    const runStarting = { threadKey, value: actionId };
    setStarting(runStarting);
    setError(undefined);
    try {
      await runAction({
        backend: thread.source,
        federationTarget,
        threadId: thread.id,
        actionId,
        ...(workspacePath ? { cwd: workspacePath } : {}),
      });
      await props.onRefreshNavigation?.();
    } catch (reason) {
      setError({ threadKey, value: ipcErrorMessage(reason) });
    } finally {
      setStarting((current) => current === runStarting ? undefined : current);
    }
  };
  const onEdit = props.onEditEnvironments;
  return (
    <DetailsSection
      title="Environment"
      action={editPath && onEdit ? (
        <button
          type="button"
          className="details-row__more"
          aria-label="Edit environments"
          onClick={() => onEdit(editPath)}
        >
          <SettingsIcon size={13} aria-hidden="true" />
        </button>
      ) : undefined}
    >
      <Select
        aria-label="Environment"
        className="settings-select details-select"
        disabled={busy || !setEnvironment}
        value={choice.environmentId ?? ""}
        options={[
          { value: "", label: "No environment" },
          ...model.options.map((environment) => ({
            value: environment.id,
            label: environment.name,
            ...(model.missingIds.has(environment.id)
              ? { description: "Not found in this workspace", disabled: true }
              : {}),
          })),
        ]}
        onChange={(value) => { void select(value); }}
      />
      {model.actions.length > 0 ? (
        <ul className="details-rows" aria-label="Environment commands">
          {model.actions.map((action) => {
            const latest = runs.get(action.id);
            const running = latest?.status === "started";
            const isStarting = starting === action.id;
            return (
              <li key={action.id} className="details-row">
                <button
                  type="button"
                  className={`details-row__run${running ? " is-running" : ""}`}
                  aria-label={`Run ${action.name}`}
                  aria-busy={isStarting || undefined}
                  disabled={isStarting || busy || !runAction || running}
                  onClick={() => { void run(action.id); }}
                >
                  <PlayIcon size={11} aria-hidden="true" />
                </button>
                <span className="details-row__text">
                  <span className="details-row__title">{action.name}</span>
                  <small className="details-row__subtitle">{action.command}</small>
                </span>
                <span className={`details-row__meta${running ? " details-row__meta--running" : latest?.status === "failed" ? " details-row__meta--failed" : ""}`}>
                  {isStarting ? "starting" : describeRun(latest)}
                </span>
                {latest && running && props.onStopEnvActionRun ? (
                  <button
                    type="button"
                    className="context-list__action"
                    aria-label={`Stop ${action.name}`}
                    disabled={latest.terminationMode !== undefined}
                    onClick={() => props.onStopEnvActionRun?.(latest, "stop")}
                  >
                    Stop
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {error ? <p className="context-empty context-empty--error" role="alert">{error}</p> : null}
    </DetailsSection>
  );
}

function describeRun(run: CodexEnvironmentActionRun | undefined): string {
  if (!run) return "";
  if (run.status === "started") return run.terminationMode ? "stopping" : "running";
  if (run.status === "failed") return run.exitCode !== undefined ? `failed · exit ${run.exitCode}` : "failed";
  return run.exitCode !== undefined && run.exitCode !== 0 ? `exit ${run.exitCode}` : "done";
}

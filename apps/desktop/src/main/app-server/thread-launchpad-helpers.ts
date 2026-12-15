import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  isRemoteLaunchpadStorageKey,
  isSubthreadLaunchpadKey,
  projectNavigationLaunchpadProviderSettings,
  hasAgentDraftMcpSelection,
  parseRemoteLaunchpadStorageKey,
} from "@pwragent/shared/contracts/navigation";
import { SCRATCH_WORKSPACE_LABEL } from "@pwragent/shared/directory-navigation";
import path from "node:path";
import { createCodexEnvironmentHydrationStorage } from "../storage/desktop-runtime-storage";
import type { OverlayStoreLike } from "../storage/desktop-overlay-store";
import {
  type AppServerThreadReplay,
  type CodexThreadEnvironmentRuntime,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  type CodexEnvironmentOption,
  type NavigationLaunchpadDraft,
  type NavigationLaunchpadDefaults,
} from "@pwragent/shared/contracts/navigation";
import { type EnsureDirectoryLaunchpadRequest } from "@pwragent/shared/contracts/agent";
import { withCodexEnvironmentOptions } from "./codex-environment-config";
import { type CodexEnvironmentSelection } from "./codex-environment-runtime";
import { type CodexEnvironmentHydrationStore } from "../storage/codex-environment-hydration-store";



/** Same connections, in any order; two absent selections are the same. */
export function sameMcpConnectionIds(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.length === b.length && a.every((id) => b.includes(id));
}

export function isEmptyDirectoryLaunchpadDraft(launchpad: NavigationLaunchpadDraft): boolean {
  return (
    launchpad.prompt.trim().length === 0 &&
    (launchpad.imageAttachments?.length ?? 0) === 0 &&
    launchpad.settingsTouchedAt === undefined
  );
}

export function defaultLaunchpadWorkMode(
  request: Pick<EnsureDirectoryLaunchpadRequest, "directoryKind" | "directoryPath">,
  defaults: NavigationLaunchpadDefaults
): NavigationLaunchpadDraft["workMode"] {
  return request.directoryKind === "directory" && request.directoryPath
    ? defaults.workMode ?? "local"
    : "local";
}

export function fallbackLaunchpadIdentity(
  storageKey: string,
): Pick<
  EnsureDirectoryLaunchpadRequest,
  "directoryKind" | "directoryLabel" | "directoryPath"
> {
  const directoryKey =
    parseRemoteLaunchpadStorageKey(storageKey)?.directoryKey ?? storageKey;
  if (directoryKey.startsWith("directory:")) {
    const directoryPath = directoryKey.slice("directory:".length);
    if (directoryPath.length > 0) {
      return {
        directoryKind: "directory",
        directoryLabel: path.basename(directoryPath) || directoryPath,
        directoryPath,
      };
    }
  }

  return {
    directoryKind: directoryKey.startsWith("workspace:") ? "workspace" : "directory",
    directoryLabel: directoryKey.startsWith("workspace:")
      ? SCRATCH_WORKSPACE_LABEL
      : directoryKey,
  };
}

export function resolveCodexEnvironmentSelection(
  launchpad: NavigationLaunchpadDraft,
  options: CodexEnvironmentOption[],
): CodexEnvironmentSelection | undefined {
  if (!launchpad.codexEnvironmentId) {
    return undefined;
  }

  const environment = options.find(
    (candidate) => candidate.id === launchpad.codexEnvironmentId,
  );
  if (!environment) {
    return undefined;
  }

  return {
    environment,
    executionTarget: launchpad.codexEnvironmentExecutionTarget ?? "local",
    runSetup: Boolean(environment.setupScript),
  };
}

function persistedDraftFields(draft: NavigationLaunchpadDraft) {
  const {
    registeredAt: _registeredAt,
    hiddenFromDirectoryList: _hidden,
    updatedAt: _updatedAt,
    codexEnvironmentOptions: _options,
    imageAttachments,
    fileAttachments,
    ...fields
  } = projectNavigationLaunchpadProviderSettings(draft);
  // Match the persisted JSON representation (optional fields can be explicitly undefined).
  return JSON.parse(JSON.stringify({
    ...fields,
    codexEnvironmentExecutionTarget: fields.codexEnvironmentExecutionTarget ?? "local",
    imageAttachments: imageAttachments ?? [],
    fileAttachments: fileAttachments ?? [],
  })) as Record<string, unknown>;
}

function sameDraftContents(left: NavigationLaunchpadDraft, right: NavigationLaunchpadDraft): boolean {
  return isDeepStrictEqual(persistedDraftFields(left), persistedDraftFields(right));
}

function isNewerDraft(current: NavigationLaunchpadDraft, submitted: NavigationLaunchpadDraft): boolean {
  if (current.updatedAt < submitted.updatedAt) return false;
  const displayed = submitted.codexEnvironmentOptions
    ? withCodexEnvironmentOptions(current, submitted.codexEnvironmentOptions)
    : current;
  if (!sameDraftContents(displayed, submitted)) return true;
  // Registering an existing folder can advance updatedAt to the registration time.
  return current.updatedAt > submitted.updatedAt && current.updatedAt !== current.registeredAt;
}

type LaunchpadMutationStore = Pick<OverlayStoreLike, "mutateDirectoryLaunchpad">;

/** Re-read under the write lock after asynchronous owner-side resolution. */
export async function saveResolvedLaunchpad(
  store: LaunchpadMutationStore,
  observed: NavigationLaunchpadDraft | undefined,
  next: NavigationLaunchpadDraft,
): Promise<NavigationLaunchpadDraft | undefined> {
  let saved = false;
  const result = await store.mutateDirectoryLaunchpad(next.directoryKey, (current) => {
    if (current?.registeredAt !== observed?.registeredAt || current?.updatedAt !== observed?.updatedAt
      || current?.hiddenFromDirectoryList !== observed?.hiddenFromDirectoryList
      || (current && observed && !sameDraftContents(current, observed))) return current;
    saved = true;
    return next.registeredAt === undefined ? next : { ...next, hiddenFromDirectoryList: undefined };
  });
  return saved ? result : undefined;
}

export async function resetLaunchpadAfterMaterialize(params: {
  defaultPrAutoDispatchEnabled: boolean;
  resolveDefaults: () => Promise<NavigationLaunchpadDefaults>;
  launchpad: NavigationLaunchpadDraft;
  overlayStore: LaunchpadMutationStore;
  lateSave?: boolean;
  retainedEnvironment?: NavigationLaunchpadDraft;
  clearSettingsTouched?: boolean;
}) {
  const { defaultPrAutoDispatchEnabled, launchpad, overlayStore } = params;
  const environment = params.retainedEnvironment ?? launchpad;
  const isRemoteDraft = isRemoteLaunchpadStorageKey(launchpad.directoryKey);
  const isOwnerDirectoryLaunchpad =
    !params.clearSettingsTouched
    && !isSubthreadLaunchpadKey(launchpad.directoryKey)
    && !isRemoteDraft;
  let hiddenAtRelease: true | undefined;
  let consumed = false;
  let needsDefaults = false;
  const reset = (defaults?: NavigationLaunchpadDefaults) => overlayStore.mutateDirectoryLaunchpad(launchpad.directoryKey, (current) => {
    if (params.lateSave && current?.prompt !== launchpad.prompt) return current;
    const sameEdit = launchpad.draftEditId !== undefined && current?.draftEditId === launchpad.draftEditId
      && current.prompt === launchpad.prompt;
    if (params.lateSave && current?.draftEditId !== launchpad.draftEditId) return current;
    if (!sameEdit && current && isNewerDraft(current, launchpad)) return current;
    const retainOwnerSticky =
      isOwnerDirectoryLaunchpad
      && current !== undefined
      && (current.settingsTouchedAt !== undefined
        || launchpad.settingsTouchedAt !== undefined
        || (launchpad.directoryKind === "directory" && (current.branchName !== undefined || launchpad.branchName !== undefined)));
    const retainRemoteEnvironment =
      isRemoteDraft
      && current !== undefined
      && Boolean(environment.codexEnvironmentId || launchpad.messagingToolUpdateMode);
    if (
      !isRemoteDraft
      && current?.registeredAt === undefined
      && !retainOwnerSticky
      && !defaults
      && (environment.codexEnvironmentId || launchpad.messagingToolUpdateMode)
    ) {
      needsDefaults = true;
      return current;
    }
    consumed = true;
    hiddenAtRelease = current ? current.hiddenFromDirectoryList
      : launchpad.hiddenFromDirectoryList || (launchpad.registeredAt !== undefined ? true : undefined);
    if (current?.registeredAt !== undefined || retainOwnerSticky || retainRemoteEnvironment) {
      // A consumed draft may retain sticky directory settings, but Cyber
      // access belongs to the submitted thread only.
      const base = current!;
      // The user may have switched providers before submitting the draft.
      const codex = base.providerSettings?.codex;
      return {
        ...base,
        cyberAccessProgram: undefined,
        ...(codex?.cyberAccessProgram ? {
          providerSettings: {
            ...base.providerSettings,
            codex: { ...codex, cyberAccessProgram: undefined },
          },
        } : {}),
        prompt: "",
        draftEditId: randomUUID(),
        pendingModelPreference: undefined,
        imageAttachments: [],
        fileAttachments: [],
        editorDocument: undefined,
        agent: undefined,
        ...(hasAgentDraftMcpSelection(launchpad) ? {
          agentPresetId: undefined,
          agentDraftMcpSelection: undefined,
          mcpConnectionIds: undefined,
          mcpConnectionIdsFromDefaults: undefined,
        } : {}),
        ...(params.clearSettingsTouched || isRemoteDraft ? { settingsTouchedAt: undefined } : {}),
        ...(isOwnerDirectoryLaunchpad && base.registeredAt === undefined ? { hiddenFromDirectoryList: true as const } : {}),
        updatedAt: Date.now(),
      };
    }
    if (!defaults) return undefined;
    const now = Date.now();
    return {
      directoryKey: launchpad.directoryKey,
      directoryKind: launchpad.directoryKind,
      directoryLabel: launchpad.directoryLabel,
      directoryPath: launchpad.directoryPath,
      backend: defaults.backend,
      codexModelProviderId: defaults.codexModelProviderId,
      providerSettings: defaults.providerSettings,
      executionMode: defaults.executionMode,
      model: defaults.model,
      reasoningEffort: defaults.reasoningEffort,
      serviceTier: defaults.serviceTier,
      fastMode: defaults.fastMode,
      prAutoDispatchEnabled: defaultPrAutoDispatchEnabled,
      prompt: "",
      workMode: defaultLaunchpadWorkMode(launchpad, defaults),
      branchName: launchpad.branchName,
      messagingToolUpdateMode: launchpad.messagingToolUpdateMode,
      codexEnvironmentId: environment.codexEnvironmentId,
      codexEnvironmentExecutionTarget: environment.codexEnvironmentId
        ? environment.codexEnvironmentExecutionTarget ?? "local"
        : undefined,
      codexEnvironmentActionId: environment.codexEnvironmentActionId,
      createdAt: now,
      updatedAt: now,
      hiddenFromDirectoryList: hiddenAtRelease,
      draftEditId: randomUUID(),
    };
  });
  const initial = await reset();
  // Resolve owner defaults outside the transaction and recheck the draft under the lock.
  const released = needsDefaults ? await reset(await params.resolveDefaults()) : initial;
  return { consumed, released, hiddenAtRelease };
}

export async function restoreReleasedLaunchpad(
  store: LaunchpadMutationStore,
  submitted: NavigationLaunchpadDraft,
  release: Awaited<ReturnType<typeof resetLaunchpadAfterMaterialize>>,
): Promise<void> {
  if (!release.consumed) return;
  await store.mutateDirectoryLaunchpad(submitted.directoryKey, (current) => {
    const sameRelease = Boolean(
      current
      && release.released?.draftEditId !== undefined
      && current.draftEditId === release.released.draftEditId
      && current.settingsTouchedAt === release.released.settingsTouchedAt,
    );
    if (current) {
      // An ensure may refresh defaults on the released row or create a fresh
      // registration after removal. Only an owner edit takes the composer.
      const registrationOnly = !current.draftEditId && current.registeredAt !== undefined
        && current.createdAt === current.registeredAt && current.settingsTouchedAt === undefined;
      if ((!sameRelease && !registrationOnly) || current.prompt || current.imageAttachments?.length
        || current.fileAttachments?.length || current.editorDocument || current.agent || current.agentPresetId) return current;
    }
    const hiddenFromDirectoryList = current
      ? (sameRelease && current.registeredAt === undefined
          ? release.hiddenAtRelease
          : current.hiddenFromDirectoryList)
      : release.hiddenAtRelease || (release.released?.registeredAt !== undefined ? true : undefined);
    return { ...submitted, registeredAt: current?.registeredAt, hiddenFromDirectoryList };
  });
}

export function buildCodexEnvironmentSetupActivity(
  runtime: CodexThreadEnvironmentRuntime | undefined,
): AppServerThreadReplay["entries"][number] | undefined {
  if (!runtime?.setupStatus || !runtime.setupCommand) {
    return undefined;
  }

  const completed = runtime.setupStatus === "completed";
  const failed = runtime.setupStatus === "failed";
  return {
    type: "activity",
    id: `codex-environment-setup-${runtime.environmentId}`,
    createdAt: runtime.setupStartedAt,
    summary: completed
      ? `Environment setup completed: ${runtime.environmentName}`
      : failed
        ? `Environment setup failed: ${runtime.environmentName}`
        : `Environment setup skipped: ${runtime.environmentName}`,
    status: failed ? "failed" : "completed",
    details: [
      {
        id: "setup",
        kind: "command",
        label: "Setup command",
        status: failed ? "failed" : "completed",
        command: {
          displayCommand: runtime.setupCommand,
          rawCommand: runtime.setupCommand,
          cwd: runtime.cwd,
          output: runtime.setupOutput,
          exitCode: runtime.setupExitCode,
          durationMs: runtime.setupDurationMs,
        },
      },
    ],
  };
}

export function appendCodexEnvironmentSetupActivity(params: {
  replay: AppServerThreadReplay;
  runtime?: CodexThreadEnvironmentRuntime;
}): AppServerThreadReplay {
  const activity = buildCodexEnvironmentSetupActivity(params.runtime);
  if (!activity) {
    return params.replay;
  }
  if (params.replay.entries.some((entry) => entry.id === activity.id)) {
    return params.replay;
  }
  return {
    ...params.replay,
    entries: [activity, ...params.replay.entries],
  };
}

export function createDefaultCodexEnvironmentHydrationStore():
  | CodexEnvironmentHydrationStore
  | undefined {
  try {
    return createCodexEnvironmentHydrationStorage();
  } catch {
    return undefined;
  }
}

export function cloneCodexEnvironmentRuntimeForFork(
  runtime: CodexThreadEnvironmentRuntime,
  cwd?: string,
): CodexThreadEnvironmentRuntime {
  const {
    actionRuns: _actionRuns,
    actionId: _actionId,
    actionName: _actionName,
    actionCommand: _actionCommand,
    actionStatus: _actionStatus,
    actionPid: _actionPid,
    actionStartedAt: _actionStartedAt,
    actionExitedAt: _actionExitedAt,
    actionExitCode: _actionExitCode,
    actionExitSignal: _actionExitSignal,
    actionDurationMs: _actionDurationMs,
    actionOutput: _actionOutput,
    selectedActionIdByEnvironmentId,
    ...rest
  } = runtime;
  const inheritedSelectedActionIdByEnvironmentId =
    selectedActionIdByEnvironmentId ??
    (_actionId && runtime.environmentId ? { [runtime.environmentId]: _actionId } : undefined);
  const next: CodexThreadEnvironmentRuntime = {
    ...rest,
    ...(inheritedSelectedActionIdByEnvironmentId
      ? {
          selectedActionIdByEnvironmentId: {
            ...inheritedSelectedActionIdByEnvironmentId,
          },
        }
      : {}),
    ...(runtime.actions
      ? { actions: runtime.actions.map((action) => ({ ...action })) }
      : {}),
    ...(runtime.shellEnvironment
      ? { shellEnvironment: { ...runtime.shellEnvironment } }
      : {}),
  };
  const trimmedCwd = cwd?.trim();
  if (trimmedCwd) {
    next.cwd = trimmedCwd;
  }
  return next;
}

export function readSelectedActionIdByEnvironmentIdForFork(
  runtime: CodexThreadEnvironmentRuntime,
): Record<string, string> | undefined {
  if (runtime.selectedActionIdByEnvironmentId) {
    return { ...runtime.selectedActionIdByEnvironmentId };
  }
  if (runtime.actionId && runtime.environmentId) {
    return { [runtime.environmentId]: runtime.actionId };
  }
  return undefined;
}

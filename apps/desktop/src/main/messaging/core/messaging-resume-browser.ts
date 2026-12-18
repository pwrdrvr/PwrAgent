import type { MessagingBrowsePage } from "./messaging-browse-query-pool";
import type {
  AppServerBackendKind,
  ThreadIdentifier,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { FederatedThreadRef } from "@pwragent/shared/contracts/federation";
import type {
  NavigationDirectorySummary,
  NavigationSnapshot,
  NavigationThreadSummary,
  NavigationRow,
} from "@pwragent/shared/contracts/navigation";
import type {
  MessagingBindingPreferences,
  MessagingBrowseLaunchAction,
  MessagingBrowseMode,
  MessagingBrowseReturnTarget,
  MessagingBrowseSelectedProject,
  MessagingBrowseSessionRecord,
  MessagingJsonValue,
  MessagingProjectPickerIntent,
  MessagingSurfaceAction,
  MessagingThreadPickerIntent,
} from "@pwragent/messaging-interface";
import { buildFederatedThreadRef, federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import { buildThreadIdentityKey, isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { formatDirectoryDisplayLabel, SCRATCH_WORKSPACE_LABEL } from "@pwragent/shared/directory-navigation";
import type { MessagingCapabilityProfile } from "@pwragent/messaging-interface";
import { capabilityProfilePageSize } from "@pwragent/messaging-interface";

export const RESUME_BROWSER_PAGE_SIZE = 8;
const RESUME_BROWSER_NAV_ACTION_COUNT = 6;

export function resumeBrowserPageSize(
  profile?: MessagingCapabilityProfile,
): number {
  if (!profile) {
    return RESUME_BROWSER_PAGE_SIZE;
  }
  return capabilityProfilePageSize(
    profile,
    RESUME_BROWSER_NAV_ACTION_COUNT,
    RESUME_BROWSER_PAGE_SIZE,
  );
}

export type ParsedResumeCommand = {
  mode: MessagingBrowseMode;
  launchAction: MessagingBrowseLaunchAction;
  query?: string;
  cwd?: string;
  preferences?: Omit<MessagingBindingPreferences, "updatedAt">;
  error?: string;
};

export type ResumeBrowserThreadSelection = {
  backend: AppServerBackendKind;
  federatedThread?: FederatedThreadRef;
  threadId: ThreadIdentifier;
};

export type ResumeBrowserProjectSelection = MessagingBrowseSelectedProject;

export function isNewThreadLaunchAction(
  launchAction: MessagingBrowseLaunchAction,
): boolean {
  return (
    launchAction === "start_new_thread" ||
    launchAction === "start_new_agent_thread"
  );
}

export function isNewAgentThreadLaunchAction(
  launchAction: MessagingBrowseLaunchAction,
): boolean {
  return launchAction === "start_new_agent_thread";
}

export function shouldStartNewAgentThreadFromSession(
  session: MessagingBrowseSessionRecord,
): boolean {
  return session.mode === "agents" || session.returnTo?.mode === "agents";
}

export function parseResumeCommandArgs(args: string[]): ParsedResumeCommand {
  const tokens = normalizeOptionDashes(args.join(" "))
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean);
  const queryTokens: string[] = [];
  let mode: MessagingBrowseMode = "recents";
  let launchAction: MessagingBrowseLaunchAction = "resume_thread";
  let cwd: string | undefined;
  const preferences: Omit<MessagingBindingPreferences, "updatedAt"> = {};

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "--projects" || token === "--project" || token === "-p") {
      mode = "projects";
      launchAction = "resume_thread";
      continue;
    }
    if (token === "--new") {
      mode = "new_project";
      launchAction = "start_new_thread";
      continue;
    }
    if (token === "--fast") {
      preferences.fastMode = true;
      continue;
    }
    if (token === "--no-fast") {
      preferences.fastMode = false;
      continue;
    }
    if (token === "--yolo") {
      preferences.executionMode = "full-access";
      preferences.permissionsMode = "full-access";
      continue;
    }
    if (token === "--no-yolo") {
      preferences.executionMode = "default";
      preferences.permissionsMode = "default";
      continue;
    }
    if (token === "--model") {
      const next = tokens[index + 1]?.trim();
      if (!next) {
        return { mode, launchAction, error: "Missing model after --model." };
      }
      preferences.model = next;
      index += 1;
      continue;
    }
    if (token === "--cwd") {
      const next = tokens[index + 1]?.trim();
      if (!next) {
        return { mode, launchAction, error: "Missing path after --cwd." };
      }
      cwd = next;
      index += 1;
      continue;
    }
    queryTokens.push(token);
  }

  return {
    mode,
    launchAction,
    cwd,
    preferences: Object.keys(preferences).length > 0 ? preferences : undefined,
    query: queryTokens.join(" ").trim() || undefined,
  };
}

export function buildResumeIntent(params: {
  createdAt: number;
  id: string;
  navigation: NavigationSnapshot;
  session: MessagingBrowseSessionRecord;
}): MessagingThreadPickerIntent | MessagingProjectPickerIntent {
  const intent = params.session.mode === "projects" || params.session.mode === "new_project"
    ? buildProjectPickerIntent(params)
    : buildThreadPickerIntent(params);
  const progress = params.navigation.federationRefresh;
  const notes = [
    progress?.pendingPeers ? `Still checking ${progress.pendingPeers} Federation instances.` : undefined,
    progress?.failedPeers ? `${progress.failedPeers} Federation instances could not be checked. Results are incomplete.` : undefined,
  ].filter(Boolean).join(" ");
  return notes ? {
    ...intent,
    prompt: `${intent.prompt}\n${notes}`,
    fallbackText: `${intent.fallbackText}\n${notes}`,
  } : intent;
}

/** Shared project-browser presentation for browse and workspace moves. */
export function buildProjectPageIntent(params: {
  id: string;
  bindingId?: string;
  browseSessionId?: string;
  createdAt: number;
  targetSurface?: MessagingProjectPickerIntent["targetSurface"];
  page: MessagingProjectPickerIntent["page"];
  prompt: string;
  itemActions: MessagingSurfaceAction[];
  controls: MessagingSurfaceAction[];
}): MessagingProjectPickerIntent {
  const actions = [...params.itemActions, ...params.controls];
  return {
    id: params.id, kind: "project_picker", bindingId: params.bindingId,
    browseSessionId: params.browseSessionId, createdAt: params.createdAt,
    targetSurface: params.targetSurface,
    delivery: { mode: params.targetSurface ? "update" : "present", fallback: "present_new" },
    navigation: { backend: "all", fetchedAt: params.createdAt, unchanged: false },
    prompt: params.prompt,
    fallbackText: [params.prompt, ...params.itemActions.map((action) => action.label),
      `Reply with a number, or reply ${formatControlList(params.controls.map((action) => action.fallbackText))}.`].join("\n"),
    page: { ...params.page, actions },
  };
}

export function projectPickerPageActions(params: {
  pageIndex: number;
  hasNext: boolean;
  actionId?: string;
}): MessagingSurfaceAction[] {
  return [
    ...(params.pageIndex > 0 ? [{
      id: params.actionId ?? "browse:page:prev", label: "Previous",
      style: "navigation" as const, fallbackText: "back", layout: { row: NAV_ROW },
      ...(params.actionId ? { value: { pageIndex: params.pageIndex - 1 } } : {}),
    }] : []),
    ...(params.hasNext ? [{
      id: params.actionId ?? "browse:page:next", label: "Next",
      style: "navigation" as const, fallbackText: "next", layout: { row: NAV_ROW },
      ...(params.actionId ? { value: { pageIndex: params.pageIndex + 1 } } : {}),
    }] : []),
  ];
}

/** Presentation consumes exactly the bounded page supplied by the owner query merge. */
export function buildBoundedResumeIntent(params: {
  createdAt: number;
  id: string;
  page: MessagingBrowsePage;
  session: MessagingBrowseSessionRecord;
}): MessagingThreadPickerIntent | MessagingProjectPickerIntent {
  const page = params.page;
  const session = { ...params.session, pageIndex: page.pageIndex };
  const projects = session.mode === "projects" || session.mode === "new_project";
  const totalPages = Math.max(1, Math.ceil(page.totalItems / page.pageSize));
  const start = page.pageIndex * page.pageSize;
  const itemActions: MessagingSurfaceAction[] = projects ? page.projects.map((project, index) => {
    const label = isNewThreadLaunchAction(session.launchAction) && project.kind === "workspace"
      ? SCRATCH_WORKSPACE_LABEL
      : formatDirectoryDisplayLabel(project) ?? project.label;
    const owner = project.owner?.target;
    return { id: "browse:select-project", label: `${start + index + 1}. ${owner ? `[${project.owner!.label}] ` : ""}${label} (${project.counts.total})`,
      style: "primary", fallbackText: String(index + 1), value: { directoryKey: project.key, label,
        ...(project.path ? { path: project.path } : {}), ...(owner ? { federationInstanceId: owner.instanceId } : {}) } };
  }) : page.threads.map((thread, index) => ({ id: "browse:select-thread", label: `${start + index + 1}. ${formatThreadLabel(thread)}`,
    style: "primary", fallbackText: String(index + 1), value: { backend: thread.source, threadId: thread.id,
      ...(thread.ref.ownerInstanceId ? { federationInstanceId: thread.ref.ownerInstanceId } : {}) } }));
  const actions = [...itemActions, ...navigationActions(session, page.pageIndex, page.hasNext ? Math.max(totalPages, page.pageIndex + 2) : page.pageIndex + 1)];
  const incomplete = !page.totalItemsComplete;
  const prompt = [projects ? projectPickerPromptText(session, totalPages, incomplete && !page.totalItems ? 1 : page.totalItems)
    : threadPickerPromptText(session, totalPages, incomplete && !page.totalItems ? 1 : page.totalItems),
    ...page.notes, incomplete ? "Results are incomplete; totals cover only the responding owners." : undefined].filter(Boolean).join("\n");
  const common = { id: params.id, bindingId: session.bindingId, browseSessionId: session.id, createdAt: params.createdAt,
    delivery: { mode: session.surface ? "update" as const : "present" as const, fallback: "present_new" as const },
    fallbackText: [prompt, ...itemActions.map((action) => action.label), `Reply with a number, or reply ${formatControlList(actions.slice(itemActions.length).map((action) => action.fallbackText))}.`].join("\n"),
    navigation: { backend: "all" as const, fetchedAt: params.createdAt, unchanged: false },
    prompt, targetSurface: session.surface };
  const metadata = { actions, filter: session.query, pageIndex: page.pageIndex, pageSize: page.pageSize,
    totalItems: page.totalItems, totalItemsComplete: !incomplete };
  return projects ? buildProjectPageIntent({
    ...common, page: { ...metadata, items: page.projects }, itemActions,
    controls: actions.slice(itemActions.length),
  }) : { ...common, kind: "thread_picker", page: { ...metadata, items: page.threads } };
}

export function selectProjectFromValue(
  value: unknown,
): ResumeBrowserProjectSelection | undefined {
  if (!isRecord(value) || typeof value.label !== "string") {
    return undefined;
  }

  return {
    ...(typeof value.federationInstanceId === "string" ? { federationTarget: { scope: "remote" as const, instanceId: value.federationInstanceId } } : {}),
    directoryKey:
      typeof value.directoryKey === "string" ? value.directoryKey : undefined,
    label: value.label,
    path: typeof value.path === "string" ? value.path : undefined,
  };
}

export function selectThreadFromValue(
  value: unknown,
): ResumeBrowserThreadSelection | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (
    typeof value.backend !== "string" ||
    !isAppServerBackendKind(value.backend) ||
    typeof value.threadId !== "string"
  ) {
    return undefined;
  }

  return {
    backend: value.backend,
    ...(typeof value.federationInstanceId === "string"
      ? {
          federatedThread: buildFederatedThreadRef({
            backend: value.backend,
            instanceId: value.federationInstanceId,
            threadId: value.threadId,
          }),
        }
      : {}),
    threadId: value.threadId,
  };
}

export function directoryForProjectSelection(
  navigation: NavigationSnapshot,
  selectedProject: MessagingBrowseSelectedProject,
): NavigationDirectorySummary | undefined {
  if (selectedProject.directoryKey) {
    const keyed = navigation.directories.find((directory) =>
      directory.key === selectedProject.directoryKey
    );
    if (keyed) {
      return keyed;
    }
  }
  if (selectedProject.path) {
    const pathed = navigation.directories.find((directory) =>
      directory.path === selectedProject.path
    );
    if (pathed) {
      return pathed;
    }
  }
  return navigation.directories.find((directory) =>
    directory.label === selectedProject.label
  );
}

function buildThreadPickerIntent(params: {
  createdAt: number;
  id: string;
  navigation: NavigationSnapshot;
  session: MessagingBrowseSessionRecord;
}): MessagingThreadPickerIntent {
  const allThreads = threadsForSession(params.navigation, params.session);
  const page = paginate(allThreads, params.session.pageIndex, params.session.pageSize);
  const actions: MessagingSurfaceAction[] = [
    ...page.items.map((thread, index) => ({
      id: "browse:select-thread",
      label: `${page.startIndex + index + 1}. ${formatThreadLabel(thread)}`,
      style: "primary" as const,
      fallbackText: String(index + 1),
      value: {
        backend: thread.source,
        ...(thread.federation?.ref.target.scope === "remote"
          ? {
              federationInstanceId:
                thread.federation.ref.target.instanceId,
            }
          : {}),
        threadId: thread.id,
      },
    })),
    ...navigationActions(params.session, page.pageIndex, page.totalPages),
  ];

  return {
    id: params.id,
    kind: "thread_picker",
    bindingId: params.session.bindingId,
    browseSessionId: params.session.id,
    createdAt: params.createdAt,
    delivery: {
      mode: params.session.surface ? "update" : "present",
      fallback: "present_new",
    },
    fallbackText: threadPickerFallbackText(params.session, page),
    navigation: {
      backend: params.navigation.backend,
      fetchedAt: params.navigation.fetchedAt,
      unchanged: params.navigation.unchanged,
    },
    page: {
      actions,
      filter: params.session.query,
      items: page.items,
      pageIndex: page.pageIndex,
      pageSize: params.session.pageSize,
      totalItems: page.totalItems,
    },
    prompt: threadPickerPromptText(params.session, page.totalPages, page.totalItems),
    targetSurface: params.session.surface,
  };
}

function buildProjectPickerIntent(params: {
  createdAt: number;
  id: string;
  navigation: NavigationSnapshot;
  session: MessagingBrowseSessionRecord;
}): MessagingProjectPickerIntent {
  const allProjects = projectsForSession(params.navigation, params.session);
  const page = paginate(allProjects, params.session.pageIndex, params.session.pageSize);
  const actions: MessagingSurfaceAction[] = [
    ...page.items.map((project, index) => {
      const projectLabel = formatProjectPickerLabel(project, params.session);
      const value: Record<string, MessagingJsonValue> = {
        directoryKey: project.key,
        label: projectLabel,
      };
      if (typeof project.path === "string") {
        value.path = project.path;
      }

      return {
        id: "browse:select-project",
        label: `${page.startIndex + index + 1}. ${projectLabel} (${project.threadKeys.length})`,
        style: "primary" as const,
        fallbackText: String(index + 1),
        value,
      };
    }),
    ...navigationActions(params.session, page.pageIndex, page.totalPages),
  ];

  return {
    id: params.id,
    kind: "project_picker",
    bindingId: params.session.bindingId,
    browseSessionId: params.session.id,
    createdAt: params.createdAt,
    delivery: {
      mode: params.session.surface ? "update" : "present",
      fallback: "present_new",
    },
    fallbackText: projectPickerFallbackText(params.session, page),
    navigation: {
      backend: params.navigation.backend,
      fetchedAt: params.navigation.fetchedAt,
      unchanged: params.navigation.unchanged,
    },
    page: {
      actions,
      filter: params.session.query,
      items: page.items,
      pageIndex: page.pageIndex,
      pageSize: params.session.pageSize,
      totalItems: page.totalItems,
    },
    prompt: projectPickerPromptText(params.session, page.totalPages, page.totalItems),
    targetSurface: params.session.surface,
  };
}

function threadsForSession(
  navigation: NavigationSnapshot,
  session: MessagingBrowseSessionRecord,
): NavigationThreadSummary[] {
  let threads = navigation.threads;
  if (session.mode === "agents") {
    threads = threads.filter((thread) => Boolean(thread.agent));
  }
  if (session.launchAction === "assign_default_agent") {
    threads = threads.filter((thread) => Boolean(thread.agent));
  }
  const selectedDirectory = session.selectedProject
    ? directoryForProjectSelection(navigation, session.selectedProject)
    : undefined;
  if (selectedDirectory) {
    const threadKeys = new Set(selectedDirectory.threadKeys);
    threads = threads.filter((thread) =>
      threadKeys.has(
        thread.federation
          ? federatedThreadIdentityKey(thread.federation.ref)
          : buildThreadIdentityKey(thread.source, thread.id),
      ),
    );
  }

  const query = session.query?.trim().toLowerCase();
  if (query) {
    threads = threads.filter((thread) =>
      [
        thread.id,
        thread.title,
        thread.summary,
        thread.agent?.name,
        thread.agent?.instructions,
        thread.projectKey,
        ...thread.linkedDirectories.flatMap((directory) => [
          directory.label,
          directory.path,
          directory.worktreePath,
        ]),
      ]
        .filter(Boolean)
        .some((value) => value!.toLowerCase().includes(query)),
    );
  }

  return [...threads].sort(
    (left, right) => (right.updatedAt ?? right.createdAt ?? 0) - (left.updatedAt ?? left.createdAt ?? 0),
  );
}

function projectsForSession(
  navigation: NavigationSnapshot,
  session: MessagingBrowseSessionRecord,
): NavigationDirectorySummary[] {
  const query = session.query?.trim().toLowerCase();
  const directories =
    isNewThreadLaunchAction(session.launchAction)
      ? collapseWorkspaceScratchpadDirectories(navigation.directories)
      : navigation.directories;

  return [...directories]
    .filter((directory) => {
      if (!query) {
        return true;
      }
      return [
        formatProjectPickerLabel(directory, session),
        directory.label,
        directory.path,
        directory.key,
      ]
        .filter(Boolean)
        .some((value) => value!.toLowerCase().includes(query));
    })
    .sort((left, right) => {
      if (isNewThreadLaunchAction(session.launchAction)) {
        const leftRank = isWorkspaceScratchpadDirectory(left) ? 0 : 1;
        const rightRank = isWorkspaceScratchpadDirectory(right) ? 0 : 1;
        if (leftRank !== rightRank) {
          return leftRank - rightRank;
        }
      }
      const updatedDelta = (right.latestUpdatedAt ?? 0) - (left.latestUpdatedAt ?? 0);
      return updatedDelta !== 0 ? updatedDelta : left.label.localeCompare(right.label);
    });
}

function collapseWorkspaceScratchpadDirectories(
  directories: NavigationDirectorySummary[],
): NavigationDirectorySummary[] {
  const scratchpads = directories.filter(isWorkspaceScratchpadDirectory);
  if (scratchpads.length <= 1) {
    return directories;
  }

  const preferred = [...scratchpads].sort(compareWorkspaceScratchpadPreference)[0]!;
  const threadKeys = new Set<string>();
  let needsAttentionCount = 0;
  let latestUpdatedAt = 0;
  for (const scratchpad of scratchpads) {
    for (const threadKey of scratchpad.threadKeys) {
      threadKeys.add(threadKey);
    }
    needsAttentionCount += scratchpad.needsAttentionCount;
    latestUpdatedAt = Math.max(latestUpdatedAt, scratchpad.latestUpdatedAt ?? 0);
  }

  return [
    {
      ...preferred,
      threadKeys: [...threadKeys],
      needsAttentionCount,
      latestUpdatedAt,
    },
    ...directories.filter((directory) => !isWorkspaceScratchpadDirectory(directory)),
  ];
}

function compareWorkspaceScratchpadPreference(
  left: NavigationDirectorySummary,
  right: NavigationDirectorySummary,
): number {
  const updatedDelta = (right.latestUpdatedAt ?? 0) - (left.latestUpdatedAt ?? 0);
  return updatedDelta !== 0 ? updatedDelta : left.key.localeCompare(right.key);
}

function isWorkspaceScratchpadDirectory(directory: NavigationDirectorySummary): boolean {
  return directory.kind === "workspace";
}

function formatProjectPickerLabel(
  project: NavigationDirectorySummary,
  session: MessagingBrowseSessionRecord,
): string {
  return isNewThreadLaunchAction(session.launchAction) &&
    isWorkspaceScratchpadDirectory(project)
    ? SCRATCH_WORKSPACE_LABEL
    : formatDirectoryDisplayLabel(project) ?? project.label;
}

// Explicit row sentinels for the resume browser footer. Items above are
// auto-flowed by the provider (Telegram packs 1/row, Discord packs 5/row),
// then the nav and footer rows pack as many buttons as fit within
// `maxColumns`. Sentinel values just need to be distinct integers; with the
// document-order-aware layout, the relative emit order is determined by
// document position, not by numeric value.
const NAV_ROW = 1;
export const FOOTER_ROW = 2;

function navigationActions(
  session: MessagingBrowseSessionRecord,
  pageIndex: number,
  totalPages: number,
): MessagingSurfaceAction[] {
  const actions = projectPickerPageActions({ pageIndex, hasNext: pageIndex < totalPages - 1 });
  if (session.launchAction === "assign_default_agent") {
    actions.push({
      id: "browse:cancel",
      label: "Cancel",
      style: "secondary",
      fallbackText: "cancel",
      layout: { row: FOOTER_ROW },
    });
    return actions;
  }
  if (session.mode === "new_project") {
    if (session.launchAction === "start_new_thread") {
      if (session.returnTo) {
        actions.push({
          id: "browse:mode:resume",
          label: "Resume",
          style: "navigation",
          fallbackText: "resume",
          layout: { row: FOOTER_ROW },
        });
      }
      actions.push({
        id: "browse:mode:new-agent",
        label: "New Agent",
        style: "secondary",
        fallbackText: "new agent",
        layout: { row: FOOTER_ROW },
      });
    } else if (session.launchAction === "start_new_agent_thread") {
      if (session.returnTo?.mode === "recents") {
        actions.push({
          id: "browse:mode:new-thread",
          label: "Projects",
          style: "navigation",
          fallbackText: "projects",
          layout: { row: FOOTER_ROW },
        });
      } else if (session.returnTo) {
        actions.push({
          id: "browse:mode:resume",
          label: "Resume",
          style: "navigation",
          fallbackText: "resume",
          layout: { row: FOOTER_ROW },
        });
      }
    }
    actions.push({
      id: "browse:cancel",
      label: "Cancel",
      style: "secondary",
      fallbackText: "cancel",
      layout: { row: FOOTER_ROW },
    });
    return actions;
  }
  if (session.mode === "agents") {
    actions.push({
      id: "browse:mode:recents",
      label: "Recent Threads",
      style: "navigation",
      fallbackText: "recent",
      layout: { row: FOOTER_ROW },
    });
    actions.push({
      id: "browse:mode:new",
      label: "New Agent",
      style: "secondary",
      fallbackText: "new",
      layout: { row: FOOTER_ROW },
    });
  } else if (session.mode !== "projects") {
    actions.push({
      id: "browse:mode:projects",
      label: "Projects",
      style: "navigation",
      fallbackText: "projects",
      layout: { row: FOOTER_ROW },
    });
  } else if (session.launchAction === "resume_thread") {
    actions.push({
      id: "browse:mode:recents",
      label: "Recent Threads",
      style: "navigation",
      fallbackText: "recent",
      layout: { row: FOOTER_ROW },
    });
  }
  if (session.mode !== "agents" && session.launchAction === "resume_thread") {
    actions.push({
      id: "browse:mode:agents",
      label: "Agents",
      style: "navigation",
      fallbackText: "agents",
      layout: { row: FOOTER_ROW },
    });
  }
  if (session.mode !== "agents" && !isNewThreadLaunchAction(session.launchAction)) {
    actions.push({
      id: "browse:mode:new",
      label: shouldStartNewAgentThreadFromSession(session) ? "New Agent" : "New",
      style: "secondary",
      fallbackText: "new",
      layout: { row: FOOTER_ROW },
    });
  } else if (session.returnTo) {
    actions.push({
      id: "browse:mode:resume",
      label: "Resume",
      style: "navigation",
      fallbackText: "resume",
      layout: { row: FOOTER_ROW },
    });
  }
  actions.push({
    id: "browse:cancel",
    label: "Cancel",
    style: "secondary",
    fallbackText: "cancel",
    layout: { row: FOOTER_ROW },
  });
  return actions;
}

function threadPickerPromptText(
  session: MessagingBrowseSessionRecord,
  totalPages: number,
  totalItems: number,
): string {
  const pageLabel = `Page ${session.pageIndex + 1}/${totalPages}`;
  const scope =
    session.launchAction === "assign_default_agent"
      ? "Showing eligible PwrAgent Agent threads."
      : session.mode === "agents"
      ? "Showing PwrAgent Agent threads."
      : session.selectedProject
        ? `Showing recent PwrAgent threads for ${session.selectedProject.label}.`
        : "Showing recent PwrAgent threads.";
  return [
    `${scope} ${pageLabel}.`,
    session.launchAction === "assign_default_agent"
      ? "Choose the default Agent for this messaging scope, or Cancel to leave it unchanged."
      : session.mode === "agents"
      ? "Choose an Agent thread to attach. Use Recent Threads to show every thread, or Cancel to close this picker."
      : "Choose a thread to resume. Use Projects to browse by project, New to start a thread, or Cancel to close this picker.",
    totalItems === 0
      ? session.mode === "agents"
        ? "No matching PwrAgent Agent threads found."
        : "No matching PwrAgent threads found."
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function threadPickerFallbackText(
  session: MessagingBrowseSessionRecord,
  page: {
    items: NavigationThreadSummary[];
    pageIndex: number;
    startIndex: number;
    totalItems: number;
    totalPages: number;
  },
): string {
  const controls =
    session.launchAction === "assign_default_agent"
      ? [
          page.pageIndex > 0 ? "previous" : undefined,
          page.pageIndex < page.totalPages - 1 ? "next" : undefined,
          "cancel",
        ].filter(Boolean)
      : [
          page.pageIndex > 0 ? "previous" : undefined,
          page.pageIndex < page.totalPages - 1 ? "next" : undefined,
          session.mode === "agents" ? "recent" : "projects",
          session.mode === "agents" ? undefined : "agents",
          "new",
          "cancel",
        ].filter(Boolean);
  return [
    threadPickerPromptText(session, page.totalPages, page.totalItems),
    ...page.items.map(
      (thread, index) => `${page.startIndex + index + 1}. ${formatThreadLabel(thread)}`,
    ),
    page.totalItems > 0
      ? `Reply with a number, or reply ${formatControlList(controls)}.`
      : `Reply ${formatControlList(controls)}.`,
  ]
    .filter(Boolean)
    .join("\n");
}

function projectPickerPromptText(
  session: MessagingBrowseSessionRecord,
  totalPages: number,
  totalItems: number,
): string {
  const pageLabel = `Page ${session.pageIndex + 1}/${totalPages}`;
  const opening =
    isNewAgentThreadLaunchAction(session.launchAction)
      ? "Choose a project for the new PwrAgent Agent thread."
      : session.launchAction === "start_new_thread"
      ? "Choose a project for the new PwrAgent thread."
      : "Choose a project to filter recent PwrAgent threads.";
  return [
    `${opening} ${pageLabel}.`,
    isNewThreadLaunchAction(session.launchAction)
      ? isNewAgentThreadLaunchAction(session.launchAction)
        ? "Tap a project to start a fresh Agent thread there."
        : "Tap a project to start a fresh thread there."
      : "Tap a project to show only that project's threads.",
    totalItems === 0 ? "No PwrAgent projects found." : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function projectPickerFallbackText(
  session: MessagingBrowseSessionRecord,
  page: {
    items: NavigationDirectorySummary[];
    pageIndex: number;
    startIndex: number;
    totalItems: number;
    totalPages: number;
  },
): string {
  const controls = [
    page.pageIndex > 0 ? "previous" : undefined,
    page.pageIndex < page.totalPages - 1 ? "next" : undefined,
    session.launchAction === "resume_thread" ? "recent" : undefined,
    session.mode === "new_project" && session.launchAction === "start_new_thread"
      ? session.returnTo
        ? "resume"
        : undefined
      : session.mode === "new_project" &&
          session.launchAction === "start_new_agent_thread" &&
          session.returnTo?.mode === "recents"
        ? "projects"
        : session.returnTo
          ? "resume"
          : undefined,
    session.mode === "new_project" && session.launchAction === "start_new_thread"
      ? "new agent"
      : undefined,
    "cancel",
  ].filter(Boolean);
  return [
    projectPickerPromptText(session, page.totalPages, page.totalItems),
    ...page.items.map((project, index) => {
      const projectLabel = formatProjectPickerLabel(project, session);
      return `${page.startIndex + index + 1}. ${projectLabel} (${project.threadKeys.length})`;
    }),
    page.totalItems > 0
      ? `Reply with a number, or reply ${formatControlList(controls)}.`
      : `Reply ${formatControlList(controls)}.`,
  ]
    .filter(Boolean)
    .join("\n");
}

function formatThreadLabel(thread: NavigationThreadSummary | NavigationRow): string {
  const directory = thread.linkedDirectories.find((item) => item.kind === "worktree") ??
    thread.linkedDirectories[0];
  const suffix = directory?.label ? ` (${directory.label})` : "";
  const instancePrefix = thread.federation
    ? `[${thread.federation.instanceLabel}] `
    : "";
  return `${instancePrefix}${thread.title}${suffix}`;
}

function formatControlList(controls: Array<string | undefined>): string {
  const values = controls.filter((value): value is string => Boolean(value));
  if (values.length <= 1) {
    return values[0] ?? "cancel";
  }
  if (values.length === 2) {
    return `${values[0]} or ${values[1]}`;
  }
  return `${values.slice(0, -1).join(", ")}, or ${values.at(-1)}`;
}

function paginate<T>(
  items: T[],
  pageIndex: number,
  pageSize: number,
): {
  items: T[];
  pageIndex: number;
  startIndex: number;
  totalItems: number;
  totalPages: number;
} {
  const totalItems = items.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePageIndex = Math.min(Math.max(0, pageIndex), totalPages - 1);
  const startIndex = safePageIndex * pageSize;
  return {
    items: items.slice(startIndex, startIndex + pageSize),
    pageIndex: safePageIndex,
    startIndex,
    totalItems,
    totalPages,
  };
}

function normalizeOptionDashes(text: string): string {
  return text
    .replace(/(^|\s)[\u2010-\u2015\u2212](?=\S)/g, "$1--")
    .replace(/[\u2010-\u2015\u2212]/g, "-");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function resumeReturnTargetForSession(
  session: MessagingBrowseSessionRecord,
): MessagingBrowseReturnTarget | undefined {
  if (session.launchAction !== "resume_thread") {
    return session.returnTo;
  }
  if (session.mode === "new_project" || session.mode === "new_thread_options") {
    return undefined;
  }

  return {
    launchAction: "resume_thread",
    mode: session.mode,
    pageIndex: session.pageIndex,
    preferences: session.preferences,
    query: session.query,
    directorySelector: session.directorySelector,
    selectedProject: session.selectedProject,
  };
}

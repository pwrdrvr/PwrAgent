import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { FEDERATION_BACKEND_METHOD_CAPABILITIES } from "@pwragent/federation/federation-backend-methods";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import {
  launchpadStorageKey,
  type LaunchpadWorkMode,
  type NavigationDirectoryGitStatus,
  type NavigationLaunchpadDraft,
} from "@pwragent/shared/contracts/navigation";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { hasPersistableLaunchpadState } from "@pwragent/shared/directory-navigation";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { initializeDesktopAppServerService } from "../app-server/desktop-app-server-service";
import { NavigationDetailService } from "../app-server/navigation-detail-service";
import {
  FederationRemoteBackendClient,
  registerFederationBackendHandlers,
  type FederationBackendOperations,
} from "../federation/federation-backend-bridge";
import { registerNavigationBackendHandlers } from "../federation/federation-navigation-handlers";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { MockBackendClient } from "./helpers/backend-registry-fixture";
import { openInMemoryStateDb } from "./sqlite-test-utils";

type ActiveHost = {
  registry?: DesktopBackendRegistry;
  store?: SqliteOverlayStore;
  remoteClient?: FederationRemoteBackendClient;
  gitStatuses?: Record<string, NavigationDirectoryGitStatus>;
};

const activeHost = vi.hoisted((): ActiveHost => ({}));

vi.mock("../log", () => ({
  getMainLogger: vi.fn(() => ({ debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() })),
}));

vi.mock("../acp/acp-instance-discovery", () => ({
  discoverLocalAcpAgentRecords: vi.fn(async () => []),
}));

vi.mock("../app-server/backend-registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app-server/backend-registry")>();
  return {
    ...actual,
    getDesktopBackendRegistry: () => activeHost.registry!,
  };
});

vi.mock("../storage/desktop-overlay-store", () => ({
  getDesktopOverlayStore: () => activeHost.store!,
  getOwnerOverlayStore: () => activeHost.store!,
}));

vi.mock("../federation/federation-runtime", () => ({
  getDesktopFederationRuntime: () => ({
    remoteTargetSupportsCapability: () => true,
    remoteBackend: () => activeHost.remoteClient!,
  }),
}));

vi.mock("../app-server/desktop-directory-git-status", () => ({
  DesktopDirectoryGitStatus: class {
    async refreshLaunchpadDirectoryGitStatus(request: { directoryPath?: string; currentBranch?: string }) {
      const gitStatus = request.directoryPath ? activeHost.gitStatuses?.[request.directoryPath] : undefined;
      return {
        request: {
          ...request,
          currentBranch: gitStatus?.currentBranch ?? request.currentBranch,
        },
        gitStatus,
      };
    }
  },
}));

vi.mock("../app-server/codex-environment-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app-server/codex-environment-config")>();
  return {
    ...actual,
    listCodexEnvironmentOptions: vi.fn(async (directoryPath?: string) => (
      directoryPath === "/Users/fixture/pwrdrvr/PwrAgnt"
        ? [{ id: "pwragent-env", name: "PwrAgent", sourcePath: `${directoryPath}/.codex/environments/environment.toml`, actions: [] }]
        : []
    )),
  };
});

type ActorId = "m2" | "m5" | "m3";
type ProjectId = "pwragnt" | "unregistered" | "other" | "scratch";
type Provider = "codex" | "claude";

const OWNER_TARGET: FederationTarget = { scope: "remote", instanceId: "m2" };
const OWNER_MODELS: Record<Provider, readonly string[]> = {
  codex: ["gpt-6.1-terra", "gpt-6.2-sol"],
  claude: ["opus", "sonnet"],
};
const VIEWER_MODELS: Record<Provider, readonly string[]> = {
  codex: ["viewer-codex-1"],
  claude: ["viewer-claude-1"],
};

const PROJECTS: Record<ProjectId, {
  key: string;
  kind: "directory" | "workspace";
  label: string;
  path?: string;
  registered: boolean;
  branches: string[];
  currentBranch?: string;
}> = {
  pwragnt: {
    key: "directory:/Users/fixture/pwrdrvr/PwrAgnt",
    kind: "directory",
    label: "PwrAgnt",
    path: "/Users/fixture/pwrdrvr/PwrAgnt",
    registered: true,
    branches: ["main", "fix/composer-at-project-pick-height", "release"],
    currentBranch: "fix/composer-at-project-pick-height",
  },
  unregistered: {
    key: "directory:/Users/fixture/pwrdrvr/UnregisteredRepo",
    kind: "directory",
    label: "UnregisteredRepo",
    path: "/Users/fixture/pwrdrvr/UnregisteredRepo",
    registered: false,
    branches: ["main", "feature/wip"],
    currentBranch: "feature/wip",
  },
  other: {
    key: "directory:/Users/fixture/pwrdrvr/OtherProject",
    kind: "directory",
    label: "OtherProject",
    path: "/Users/fixture/pwrdrvr/OtherProject",
    registered: true,
    branches: ["trunk", "dev"],
    currentBranch: "dev",
  },
  scratch: {
    key: "workspace:/Users/fixture/.pwragent/projects",
    kind: "workspace",
    label: "Scratch",
    registered: false,
    branches: [],
  },
};

type StickyProjection = {
  backend: Provider;
  model: string | undefined;
  reasoningEffort: string | undefined;
  executionMode: ThreadExecutionMode;
  workMode: LaunchpadWorkMode;
  branchName: string | undefined;
  codexEnvironmentId: string | undefined;
};

type Command =
  | { kind: "open"; actor: ActorId; project: ProjectId }
  | {
      kind: "edit";
      actor: ActorId;
      project: ProjectId;
      workMode?: LaunchpadWorkMode;
      branchName?: string;
      backend?: Provider;
      modelIndex?: number;
      reasoningEffort?: "low" | "high";
      executionMode?: "auto" | "full-access";
      codexEnvironmentId?: "pwragent-env" | "";
      tokenMiserEnabled?: boolean;
      prompt?: string;
    }
  | {
      kind: "submit";
      actor: ActorId;
      project: ProjectId;
      reject?: boolean;
      subthread?: boolean;
      automated?: boolean;
    }
  | { kind: "reset"; actor: ActorId; project: ProjectId }
  | { kind: "deleteBranch"; project: "pwragnt" | "unregistered" | "other"; branch: string }
  | { kind: "replayLastRemoteSubmit" }
  | { kind: "check" };

function projectSticky(draft: Pick<
  NavigationLaunchpadDraft,
  "backend" | "model" | "reasoningEffort" | "executionMode" | "workMode" | "branchName" | "codexEnvironmentId"
>): StickyProjection {
  return {
    backend: draft.backend as Provider,
    model: draft.model,
    reasoningEffort: draft.reasoningEffort,
    executionMode: draft.executionMode,
    workMode: draft.workMode,
    branchName: draft.branchName,
    codexEnvironmentId: draft.codexEnvironmentId,
  };
}

function buildGitStatus(project: ProjectId, deletedBranches: ReadonlySet<string>): NavigationDirectoryGitStatus | undefined {
  const def = PROJECTS[project];
  if (def.kind !== "directory") return undefined;
  const branches = def.branches.filter((branch) => !deletedBranches.has(`${project}:${branch}`));
  return {
    currentBranch: def.currentBranch,
    defaultBranch: branches[0],
    branches,
    baseBranches: branches,
    worktreeCreationAvailable: true,
    syncState: "in-sync",
  };
}

function makeRegistryFor(params: {
  store: SqliteOverlayStore;
  models: Record<Provider, readonly string[]>;
  failStartRef: { current: boolean };
}) {
  const codexClient = new MockBackendClient({
    models: params.models.codex.map((id) => ({
      id,
      reasoningEfforts: ["low", "high"],
      defaultReasoningEffort: "low",
    })),
  });
  const origStart = codexClient.startThread.bind(codexClient);
  codexClient.startThread = async (req) => {
    if (params.failStartRef.current) throw new Error("Provider refused thread");
    return await origStart(req);
  };
  const registry = createDesktopBackendRegistry({
    codexClient,
    overlayStore: params.store,
    agentToolMcpServer: null,
    pdfToolMcpServer: null,
    threadTitleGenerationService: null,
    claudeBackendOptions: {
      inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in" }),
      discoverModels: async () => params.models.claude.map((id) => ({
        id,
        label: id,
        supportsReasoning: true,
        reasoningEfforts: ["low", "high"],
        defaultReasoningEffort: "low",
      })),
    },
    gitDirectoryService: {
      closeStatusReads: () => {},
      readDirectoryStatus: async (directoryPath: string) => activeHost.gitStatuses?.[directoryPath],
      prepareLaunchpadWorkspace: async (req: { directoryPath?: string; workMode: LaunchpadWorkMode; branchName?: string }) => ({
        cwd: req.workMode === "worktree" ? `/tmp/wt/${crypto.randomUUID()}` : (req.directoryPath ?? "/tmp/scratch"),
        repositoryPath: req.directoryPath,
        workMode: req.workMode,
      }),
    } as never,
  });
  const { claudeBackend } = registry as unknown as {
    claudeBackend: {
      summary: () => { launchpadOptions?: unknown; [key: string]: unknown };
      startThread: (req: { cwd?: string; model?: string; reasoningEffort?: string; executionMode?: ThreadExecutionMode }) => Promise<unknown>;
      startTurn: (req: unknown) => Promise<unknown>;
    };
  };
  const claudeModels = params.models.claude.map((id) => ({
    id,
    label: id,
    supportsReasoning: true,
    reasoningEfforts: ["low", "high"],
    defaultReasoningEffort: "low",
  }));
  const origSummary = claudeBackend.summary.bind(claudeBackend);
  vi.spyOn(claudeBackend, "summary").mockImplementation(() => ({
    ...origSummary(),
    launchpadOptions: { models: claudeModels },
  }));
  vi.spyOn(claudeBackend, "startThread").mockImplementation(async (req) => {
    if (params.failStartRef.current) throw new Error("Provider refused thread");
    const threadId = `claude-${crypto.randomUUID()}`;
    return {
      backend: "claude",
      threadId,
      executionMode: req.executionMode ?? "auto",
      model: req.model ?? params.models.claude[0],
      reasoningEffort: req.reasoningEffort,
      cwd: req.cwd,
    };
  });
  vi.spyOn(claudeBackend, "startTurn").mockImplementation(async () => ({
    turnId: `turn-${crypto.randomUUID()}`,
  }));
  return registry;
}

async function replay(
  commands: Command[],
  options?: {
    viewerAMatchesOwnerDefaults?: boolean;
    onAfterStep?: (ctx: {
      step: number;
      cmd: Command;
      open: (actor: ActorId, project: ProjectId) => Promise<NavigationLaunchpadDraft>;
      ownerStore: SqliteOverlayStore;
      viewerAStore: SqliteOverlayStore;
      viewerA: DesktopBackendRegistry;
    }) => Promise<void>;
  },
) {
  const service = initializeDesktopAppServerService();
  const ownerDb = openInMemoryStateDb();
  const viewerADb = openInMemoryStateDb();
  const viewerBDb = openInMemoryStateDb();
  const ownerStore = new SqliteOverlayStore(ownerDb);
  const viewerAStore = new SqliteOverlayStore(viewerADb);
  const viewerBStore = new SqliteOverlayStore(viewerBDb);
  const ownerFailStart = { current: false };
  const viewerFailStart = { current: false };

  await ownerStore.setLaunchpadDefaults({
    backend: "codex",
    model: OWNER_MODELS.codex[0],
    reasoningEffort: "low",
    executionMode: "auto",
    workMode: "local",
  });
  await viewerAStore.setLaunchpadDefaults(
    options?.viewerAMatchesOwnerDefaults
      ? {
          backend: "codex",
          model: OWNER_MODELS.codex[0],
          reasoningEffort: "low",
          executionMode: "auto",
          workMode: "local",
        }
      : {
          backend: "claude",
          model: VIEWER_MODELS.claude[0],
          reasoningEffort: "high",
          executionMode: "default",
          workMode: "local",
        },
  );
  await viewerBStore.setLaunchpadDefaults({
    backend: "codex",
    model: VIEWER_MODELS.codex[0],
    reasoningEffort: "high",
    executionMode: "default",
    workMode: "local",
  });

  const owner = makeRegistryFor({ store: ownerStore, models: OWNER_MODELS, failStartRef: ownerFailStart });
  const viewerA = makeRegistryFor({
    store: viewerAStore,
    models: options?.viewerAMatchesOwnerDefaults ? OWNER_MODELS : VIEWER_MODELS,
    failStartRef: viewerFailStart,
  });
  const viewerB = makeRegistryFor({ store: viewerBStore, models: VIEWER_MODELS, failStartRef: viewerFailStart });
  const deletedBranches = new Set<string>();
  const ownerGitStatuses = () => Object.fromEntries(
    (Object.keys(PROJECTS) as ProjectId[])
      .filter((id) => PROJECTS[id].path)
      .map((id) => [PROJECTS[id].path!, buildGitStatus(id, deletedBranches)!]),
  );

  for (const id of ["pwragnt", "other"] as const) {
    const def = PROJECTS[id];
    await owner.ensureDirectoryLaunchpad({
      directoryKey: def.key,
      directoryKind: def.kind,
      directoryLabel: def.label,
      directoryPath: def.path,
      currentBranch: def.currentBranch,
      registeredAt: 100,
    });
  }
  const viewerALocalInitial = await viewerA.ensureDirectoryLaunchpad({
    directoryKey: PROJECTS.pwragnt.key,
    directoryKind: "directory",
    directoryLabel: "PwrAgnt",
    directoryPath: PROJECTS.pwragnt.path,
    currentBranch: "viewer-local-branch",
    registeredAt: 100,
  });
  const viewerALocalDefaultsBefore = await viewerAStore.getLaunchpadDefaults();
  const viewerBLocalDefaultsBefore = await viewerBStore.getLaunchpadDefaults();

  const ownerDetail = new NavigationDetailService(owner);
  const router = new FederationRouter({
    localInstanceId: "m2",
    methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
  });
  registerFederationBackendHandlers({
    router,
    backend: {
      ensureDirectoryLaunchpad: async (request) => {
        const res = await owner.ensureDirectoryLaunchpad(request);
        const gitStatus = request.directoryPath ? ownerGitStatuses()[request.directoryPath] : undefined;
        return { ...res, ...(gitStatus ? { gitStatus } : {}) };
      },
      listBackends: (request) => owner.listBackends(request),
      materializeDirectoryLaunchpad: (request, opts) => owner.materializeDirectoryLaunchpad(request, opts),
    } as FederationBackendOperations,
  });
  registerNavigationBackendHandlers({
    router,
    backend: {
      getNavigationLaunchpadConfig: async (request) => {
        const prev = activeHost.store;
        activeHost.store = ownerStore;
        try {
          return await ownerDetail.readLaunchpadConfig(request);
        } finally {
          activeHost.store = prev;
        }
      },
    },
  });

  function connectViewer(peerId: "m5" | "m3") {
    const rpc = new FederationRpcEndpoint({
      localInstanceId: peerId,
      remoteInstanceId: "m2",
      sendEnvelope: (envelope) => {
        void router.routeEnvelope({ envelope: JSON.parse(JSON.stringify(envelope)), sourcePeerId: peerId });
      },
    });
    router.registerConnection({
      peerId,
      capabilities: ["launchpad_metadata", "environment_actions", "thread_detail"],
      sendEnvelope: (envelope) => {
        rpc.receiveEnvelope(JSON.parse(JSON.stringify(envelope)));
      },
    });
    return new FederationRemoteBackendClient(rpc);
  }

  const remoteForM5 = connectViewer("m5");
  const remoteForM3 = connectViewer("m3");

  async function withHost<T>(actor: ActorId, fn: () => Promise<T>): Promise<T> {
    activeHost.registry = actor === "m2" ? owner : actor === "m5" ? viewerA : viewerB;
    activeHost.store = actor === "m2" ? ownerStore : actor === "m5" ? viewerAStore : viewerBStore;
    activeHost.remoteClient = actor === "m5" ? remoteForM5 : actor === "m3" ? remoteForM3 : undefined;
    activeHost.gitStatuses = ownerGitStatuses();
    return await fn();
  }

  const targetFor = (actor: ActorId): FederationTarget | undefined =>
    actor === "m2" ? undefined : OWNER_TARGET;

  const open = async (actor: ActorId, project: ProjectId): Promise<NavigationLaunchpadDraft> => {
    const def = PROJECTS[project];
    return await withHost(actor, async () => {
      const response = await service.ensureDirectoryLaunchpad({
        ...(targetFor(actor) ? { federationTarget: targetFor(actor) } : {}),
        directoryKey: def.key,
        directoryKind: def.kind,
        directoryLabel: def.label,
        directoryPath: def.path,
        ...(def.currentBranch ? { currentBranch: def.currentBranch } : {}),
      });
      return response.launchpad;
    });
  };

  // Oracle state
  let expectedProfileWorkMode: LaunchpadWorkMode = "local";
  let expectedProfileBackend: Provider = "codex";
  // Per-project expected sticky settings when the project was explicitly touched on M2.
  const expectedTouchedProject = new Map<ProjectId, StickyProjection>();
  const expectedOwnerBranch = new Map<ProjectId, string | undefined>([
    ["pwragnt", PROJECTS.pwragnt.currentBranch],
    ["other", PROJECTS.other.currentBranch],
  ]);
  // Track which actors hold an unsubmitted draft with prompt text or local edits.
  const openDrafts = new Map<string, NavigationLaunchpadDraft>();
  const draftKey = (actor: ActorId, project: ProjectId) => `${actor}:${project}`;
  let lastRemoteSubmit:
    | { actor: "m5" | "m3"; operationId: string; directoryKey: string; launchpad: NavigationLaunchpadDraft }
    | undefined;
  let ownerPromptByProject = new Map<ProjectId, string>();

  async function verifyInvariants(stepLabel: string) {
    // 1. Viewer local defaults and viewer local PwrAgnt draft are never mutated by M2 work.
    expect(await viewerAStore.getLaunchpadDefaults(), `${stepLabel}: m5 local defaults`).toEqual(viewerALocalDefaultsBefore);
    expect(await viewerBStore.getLaunchpadDefaults(), `${stepLabel}: m3 local defaults`).toEqual(viewerBLocalDefaultsBefore);
    const viewerALocalNow = await viewerAStore.getDirectoryLaunchpad({ directoryKey: PROJECTS.pwragnt.key });
    expect(viewerALocalNow?.workMode, `${stepLabel}: m5 local PwrAgnt workMode`).toBe(viewerALocalInitial.launchpad.workMode);
    expect(viewerALocalNow?.branchName, `${stepLabel}: m5 local PwrAgnt branchName`).toBe(viewerALocalInitial.launchpad.branchName);

    // 2. Owner profile-wide sticky defaults match oracle.
    const ownerDefaults = await ownerStore.getLaunchpadDefaults();
    expect(ownerDefaults.workMode ?? "local", `${stepLabel}: owner default workMode`).toBe(expectedProfileWorkMode);
    expect(ownerDefaults.backend, `${stepLabel}: owner default backend`).toBe(expectedProfileBackend);

    // 3. Owner unsent local prompt text is preserved across remote submits and never leaks to viewers.
    for (const [project, expectedPrompt] of ownerPromptByProject.entries()) {
      const ownerRow = await ownerStore.getDirectoryLaunchpad({ directoryKey: PROJECTS[project].key });
      expect(ownerRow?.prompt ?? "", `${stepLabel}: owner ${project} prompt preserved`).toBe(expectedPrompt);
    }

    // 4. Cross-actor differential check + touched-project check.
    for (const project of Object.keys(PROJECTS) as ProjectId[]) {
      const ownerOpened = await open("m2", project);
      const ownerSticky = projectSticky(ownerOpened);
      const ownerGit = buildGitStatus(project, deletedBranches);
      const validBranches = new Set(ownerGit?.branches ?? []);
      const expectedTouched = expectedTouchedProject.get(project);
      if (expectedTouched) {
        const expectedBranch =
          PROJECTS[project].kind === "directory"
            ? expectedTouched.branchName && validBranches.has(expectedTouched.branchName)
              ? expectedTouched.branchName
              : ownerGit?.currentBranch
            : undefined;
        // Re-check owner's canonical sticky fields (branchName may fall back if deleted on M2).
        expect(ownerSticky.backend, `${stepLabel}: m2 ${project} backend`).toBe(expectedTouched.backend);
        if (expectedTouched.model !== undefined) {
          expect(ownerSticky.model, `${stepLabel}: m2 ${project} model`).toBe(expectedTouched.model);
        }
        if (expectedTouched.reasoningEffort !== undefined) {
          expect(ownerSticky.reasoningEffort, `${stepLabel}: m2 ${project} reasoningEffort`).toBe(expectedTouched.reasoningEffort);
        }
        expect(ownerSticky.executionMode, `${stepLabel}: m2 ${project} executionMode`).toBe(expectedTouched.executionMode);
        expect(ownerSticky.workMode, `${stepLabel}: m2 ${project} workMode`).toBe(expectedTouched.workMode);
        if (PROJECTS[project].kind === "directory" && expectedTouched.branchName !== undefined && validBranches.has(expectedTouched.branchName)) {
          expect(ownerSticky.branchName, `${stepLabel}: m2 ${project} branchName`).toBe(expectedBranch);
        }
        expect(ownerSticky.codexEnvironmentId, `${stepLabel}: m2 ${project} env`).toBe(expectedTouched.codexEnvironmentId);
      }

      // Check getNavigationLaunchpadConfig on M2 agrees with M2's ensureDirectoryLaunchpad.
      const config = await remoteForM5.getNavigationLaunchpadConfig({ protocol: 2, directoryKey: PROJECTS[project].key });
      expect(config.defaults?.workMode ?? "local", `${stepLabel}: config defaults workMode`).toBe(expectedProfileWorkMode);
      expect(config.defaults?.backend, `${stepLabel}: config defaults backend`).toBe(expectedProfileBackend);
      if (config.launchpad) {
        expect(projectSticky(config.launchpad), `${stepLabel}: config ${project} matches m2`).toEqual(ownerSticky);
      }

      // If M2 itself holds an unsent local prompt on an untouched project, M2's
      // open() returns M2's frozen local draft while remote viewers rightly seed
      // from M2's canonical sticky defaults (never M2's unsent draft).
      const ownerHasUntouchedUnsentPrompt =
        Boolean(ownerPromptByProject.get(project)?.trim())
        && ownerOpened.settingsTouchedAt === undefined;

      // Check every remote viewer: clean viewers agree 100% with M2, while
      // viewers with typed prompt text + edits retain their draft and choices.
      let firstViewerSticky: StickyProjection | undefined;
      for (const viewer of ["m5", "m3"] as const) {
        const active = openDrafts.get(draftKey(viewer, project));
        const hasViewerPrompt = Boolean(active && active.prompt.trim().length > 0);
        const hasUnsyncedViewerEdit = Boolean(active && active.settingsTouchedAt !== undefined);
        if (hasViewerPrompt && hasUnsyncedViewerEdit && active) {
          const protectedDraft = await open(viewer, project);
          expect(protectedDraft.prompt, `${stepLabel}: ${viewer} ${project} typed prompt preserved`).toBe(active.prompt);
          expect(protectedDraft.backend, `${stepLabel}: ${viewer} ${project} typed backend preserved`).toBe(active.backend);
          expect(protectedDraft.workMode, `${stepLabel}: ${viewer} ${project} typed workMode preserved`).toBe(active.workMode);
          expect(protectedDraft.executionMode, `${stepLabel}: ${viewer} ${project} typed executionMode preserved`).toBe(active.executionMode);
          expect(protectedDraft.codexEnvironmentId, `${stepLabel}: ${viewer} ${project} typed env preserved`).toBe(active.codexEnvironmentId);
          if (PROJECTS[project].kind === "directory" && active.branchName && validBranches.has(active.branchName)) {
            expect(protectedDraft.branchName, `${stepLabel}: ${viewer} ${project} typed branch preserved`).toBe(active.branchName);
          }
          continue;
        }
        if (hasViewerPrompt || hasUnsyncedViewerEdit) {
          continue;
        }
        const viewerOpened = await open(viewer, project);
        const viewerSticky = projectSticky(viewerOpened);
        if (ownerHasUntouchedUnsentPrompt) {
          if (firstViewerSticky) {
            expect(viewerSticky, `${stepLabel}: ${viewer} ${project} agrees with other clean viewer`).toEqual(firstViewerSticky);
          } else {
            firstViewerSticky = viewerSticky;
          }
          expect(viewerSticky.backend, `${stepLabel}: ${viewer} ${project} follows owner default backend`).toBe(expectedProfileBackend);
          if (PROJECTS[project].kind === "directory") {
            expect(viewerSticky.workMode, `${stepLabel}: ${viewer} ${project} follows owner default workMode`).toBe(expectedProfileWorkMode);
          }
        } else {
          const expectedForViewer: StickyProjection = {
            ...ownerSticky,
            branchName:
              PROJECTS[project].kind === "directory"
                ? ownerSticky.branchName && validBranches.has(ownerSticky.branchName)
                  ? ownerSticky.branchName
                  : ownerGit?.currentBranch
                : undefined,
          };
          expect(viewerSticky, `${stepLabel}: ${viewer} ${project} matches m2`).toEqual(expectedForViewer);
        }
        // Privacy: M2's prompt never leaks to M5 or M3.
        expect(viewerOpened.prompt, `${stepLabel}: ${viewer} ${project} prompt isolation`).toBe("");
      }
    }
  }

  try {
    for (const [stepIndex, cmd] of commands.entries()) {
      const label = `step ${stepIndex} (${cmd.kind})`;
      if (cmd.kind === "open") {
        const draft = await open(cmd.actor, cmd.project);
        openDrafts.set(draftKey(cmd.actor, cmd.project), draft);
        if (PROJECTS[cmd.project].kind === "directory" && !expectedOwnerBranch.has(cmd.project)) {
          expectedOwnerBranch.set(cmd.project, buildGitStatus(cmd.project, deletedBranches)?.currentBranch);
        }
      } else if (cmd.kind === "edit") {
        const current = openDrafts.get(draftKey(cmd.actor, cmd.project)) ?? (await open(cmd.actor, cmd.project));
        const def = PROJECTS[cmd.project];
        if (def.kind === "directory" && !expectedOwnerBranch.has(cmd.project)) {
          expectedOwnerBranch.set(cmd.project, buildGitStatus(cmd.project, deletedBranches)?.currentBranch);
        }
        const liveBranches = buildGitStatus(cmd.project, deletedBranches)?.branches ?? [];
        const nextBackend = (cmd.backend ?? current.backend) as Provider;
        const catalog = OWNER_MODELS[nextBackend];
        const nextModel = cmd.modelIndex !== undefined ? catalog[cmd.modelIndex % catalog.length] : undefined;
        const envPatch =
          cmd.codexEnvironmentId !== undefined && cmd.project === "pwragnt"
            ? {
                codexEnvironmentId: cmd.codexEnvironmentId || undefined,
                codexEnvironmentExecutionTarget: cmd.codexEnvironmentId ? ("local" as const) : undefined,
                codexEnvironmentActionId: undefined,
              }
            : {};
        const patch: Partial<NavigationLaunchpadDraft> = {
          ...(current.syncedOwnerSettingsKey !== undefined
            ? { syncedOwnerSettingsKey: current.syncedOwnerSettingsKey }
            : {}),
          ...(cmd.workMode && def.kind === "directory" ? { workMode: cmd.workMode } : {}),
          ...(cmd.branchName && def.kind === "directory" && liveBranches.includes(cmd.branchName)
            ? { branchName: cmd.branchName }
            : {}),
          ...(cmd.backend ? { backend: cmd.backend } : {}),
          ...(nextModel ? { model: nextModel } : {}),
          ...(cmd.reasoningEffort ? { reasoningEffort: cmd.reasoningEffort } : {}),
          ...(cmd.executionMode ? { executionMode: cmd.executionMode } : {}),
          ...envPatch,
          ...(cmd.tokenMiserEnabled !== undefined ? { tokenMiserEnabled: cmd.tokenMiserEnabled } : {}),
          ...(cmd.prompt !== undefined ? { prompt: cmd.prompt } : {}),
        };
        const stickySettingsChanged = Boolean(
          patch.workMode || patch.branchName || patch.backend || patch.model
          || patch.reasoningEffort || patch.executionMode || "codexEnvironmentId" in envPatch
          || cmd.tokenMiserEnabled !== undefined,
        );
        const explicitModelSelection = Boolean(patch.model || patch.reasoningEffort);
        const updated = await withHost(cmd.actor, async () =>
          (await service.updateDirectoryLaunchpad({
            ...(targetFor(cmd.actor) ? { federationTarget: targetFor(cmd.actor) } : {}),
            directoryKey: def.key,
            patch,
            stickySettingsChanged,
            explicitModelSelection,
          })).launchpad,
        );
        openDrafts.set(draftKey(cmd.actor, cmd.project), updated);
        if (cmd.actor === "m2") {
          if (cmd.prompt !== undefined) {
            ownerPromptByProject.set(cmd.project, cmd.prompt);
          }
          if (stickySettingsChanged) {
            if (patch.workMode && def.kind === "directory") expectedProfileWorkMode = patch.workMode;
            if (patch.backend) expectedProfileBackend = patch.backend as Provider;
            if (patch.model || patch.reasoningEffort) {
              expectedProfileBackend = updated.backend as Provider;
            }
            if (patch.branchName && def.kind === "directory") {
              expectedOwnerBranch.set(cmd.project, patch.branchName);
            }
            expectedTouchedProject.set(cmd.project, projectSticky(updated));
          }
        }
      } else if (cmd.kind === "submit") {
        const current = openDrafts.get(draftKey(cmd.actor, cmd.project)) ?? (await open(cmd.actor, cmd.project));
        const def = PROJECTS[cmd.project];
        if (def.kind === "directory" && !expectedOwnerBranch.has(cmd.project)) {
          expectedOwnerBranch.set(cmd.project, buildGitStatus(cmd.project, deletedBranches)?.currentBranch);
        }
        const submitKey = cmd.subthread ? `subthread:${current.backend}:parent-1:new-worktree` : def.key;
        const submittedLaunchpad: NavigationLaunchpadDraft = {
          ...current,
          directoryKey: submitKey,
          prompt: current.prompt || "hello world",
        };
        const operationId = crypto.randomUUID();
        ownerFailStart.current = Boolean(cmd.reject);
        try {
          if (cmd.actor === "m2") {
            const localSubmitted: NavigationLaunchpadDraft = cmd.automated
              ? {
                  ...submittedLaunchpad,
                  prompt: "automated prompt",
                  draftEditId: undefined,
                }
              : submittedLaunchpad;
            await owner.materializeDirectoryLaunchpad(
              {
                directoryKey: submitKey,
                launchpad: localSubmitted,
                operationId,
                releaseLaunchpadOnSubmit: !cmd.subthread && !cmd.automated,
              },
              cmd.automated ? { messageOrigin: { kind: "agent" } as never } : undefined,
            );
            if (!cmd.subthread && !cmd.automated) {
              ownerPromptByProject.set(cmd.project, "");
              openDrafts.delete(draftKey("m2", cmd.project));
              if (submittedLaunchpad.settingsTouchedAt !== undefined) {
                expectedTouchedProject.set(cmd.project, projectSticky(submittedLaunchpad));
              }
            }
          } else {
            const remote = cmd.actor === "m5" ? remoteForM5 : remoteForM3;
            if (cmd.automated) {
              await owner.materializeDirectoryLaunchpad(
                {
                  directoryKey: submitKey,
                  launchpad: submittedLaunchpad,
                  operationId,
                },
                { sourceInstanceId: cmd.actor, messageOrigin: { kind: "agent" } as never },
              );
            } else {
              await remote.materializeDirectoryLaunchpad({
                directoryKey: submitKey,
                launchpad: submittedLaunchpad,
                operationId,
              });
            }
            if (!cmd.subthread && !cmd.automated) {
              lastRemoteSubmit = {
                actor: cmd.actor,
                operationId,
                directoryKey: submitKey,
                launchpad: submittedLaunchpad,
              };
            }
            if (!cmd.automated) {
              await withHost(cmd.actor, async () => {
                await service.resetDirectoryLaunchpad({
                  federationTarget: OWNER_TARGET,
                  directoryKey: submitKey,
                  preserveEnvironment: true,
                });
              });
            }
            if (!cmd.subthread && !cmd.automated) {
              openDrafts.delete(draftKey(cmd.actor, cmd.project));
              if (def.kind === "directory") {
                expectedProfileWorkMode = submittedLaunchpad.workMode;
              }
              expectedProfileBackend = submittedLaunchpad.backend as Provider;
              // Derive M2's expected sticky row directly from the submitted
              // launchpad + model state (never by reading ownerStore back).
              const previousTouched = expectedTouchedProject.get(cmd.project);
              const previousBranch = expectedOwnerBranch.get(cmd.project);
              const shouldTouchSettings =
                previousTouched !== undefined
                || submittedLaunchpad.settingsTouchedAt !== undefined
                || (def.kind === "directory"
                  && submittedLaunchpad.branchName !== undefined
                  && submittedLaunchpad.branchName !== previousBranch);
              if (def.kind === "directory") {
                expectedOwnerBranch.set(cmd.project, submittedLaunchpad.branchName ?? previousBranch);
              }
              if (shouldTouchSettings) {
                expectedTouchedProject.set(cmd.project, {
                  backend: submittedLaunchpad.backend as Provider,
                  model: submittedLaunchpad.model,
                  reasoningEffort: submittedLaunchpad.reasoningEffort,
                  executionMode: submittedLaunchpad.executionMode,
                  workMode: def.kind === "directory" ? submittedLaunchpad.workMode : "local",
                  branchName: def.kind === "directory"
                    ? (submittedLaunchpad.branchName ?? previousTouched?.branchName ?? previousBranch)
                    : undefined,
                  codexEnvironmentId: submittedLaunchpad.codexEnvironmentId,
                });
              }
            }
          }
        } catch (error) {
          if (!cmd.reject) throw error;
        } finally {
          ownerFailStart.current = false;
        }
        await verifyInvariants(label);
      } else if (cmd.kind === "reset") {
        const def = PROJECTS[cmd.project];
        await withHost(cmd.actor, async () => {
          await service.resetDirectoryLaunchpad({
            ...(targetFor(cmd.actor) ? { federationTarget: targetFor(cmd.actor) } : {}),
            directoryKey: def.key,
          });
        });
        openDrafts.delete(draftKey(cmd.actor, cmd.project));
        if (cmd.actor === "m2") {
          expectedTouchedProject.delete(cmd.project);
          expectedOwnerBranch.delete(cmd.project);
          ownerPromptByProject.delete(cmd.project);
        }
      } else if (cmd.kind === "deleteBranch") {
        if (PROJECTS[cmd.project].currentBranch !== cmd.branch) {
          deletedBranches.add(`${cmd.project}:${cmd.branch}`);
        }
      } else if (cmd.kind === "replayLastRemoteSubmit") {
        if (lastRemoteSubmit) {
          const remote = lastRemoteSubmit.actor === "m5" ? remoteForM5 : remoteForM3;
          await remote.materializeDirectoryLaunchpad({
            directoryKey: lastRemoteSubmit.directoryKey,
            launchpad: lastRemoteSubmit.launchpad,
            operationId: lastRemoteSubmit.operationId,
          });
          await verifyInvariants(label);
        }
      } else {
        await verifyInvariants(label);
      }
      await options?.onAfterStep?.({ step: stepIndex, cmd, open, ownerStore, viewerAStore, viewerA });
    }
    await verifyInvariants("final");
  } finally {
    await Promise.all([owner.close(), viewerA.close(), viewerB.close()]);
    ownerDb.close();
    viewerADb.close();
    viewerBDb.close();
  }
}

describe("federated launchpad sticky state (MBT)", () => {
  it("remembers M5 -> M2 New worktree + main branch across consecutive remote and local starts (even when viewer defaults match)", () =>
    replay(
      [
        { kind: "open", actor: "m5", project: "pwragnt" },
        { kind: "edit", actor: "m5", project: "pwragnt", workMode: "worktree", branchName: "main", codexEnvironmentId: "pwragent-env" },
        { kind: "submit", actor: "m5", project: "pwragnt" },
        { kind: "check" },
      ],
      {
        viewerAMatchesOwnerDefaults: true,
        onAfterStep: async ({ cmd, open }) => {
          if (cmd.kind !== "submit") return;
          for (const actor of ["m5", "m2", "m3"] as const) {
            const next = await open(actor, "pwragnt");
            expect(next.workMode, `${actor} workMode`).toBe("worktree");
            expect(next.branchName, `${actor} branchName`).toBe("main");
            expect(next.codexEnvironmentId, `${actor} codexEnvironmentId`).toBe("pwragent-env");
          }
          // Untouched project on M2 inherits profile-wide workMode: worktree without borrowing PwrAgnt's branch/env.
          const otherFromM5 = await open("m5", "other");
          expect(otherFromM5.workMode).toBe("worktree");
          expect(otherFromM5.branchName).toBe("dev");
          expect(otherFromM5.codexEnvironmentId).toBeUndefined();
        },
      },
    ),
  );

  it("never leaks viewer-only backend or model into a remote launchpad when viewer defaults differ from owner", () =>
    replay([
      { kind: "open", actor: "m5", project: "pwragnt" },
      { kind: "edit", actor: "m5", project: "pwragnt", workMode: "worktree", branchName: "main" },
      { kind: "submit", actor: "m5", project: "pwragnt" },
      { kind: "check" },
    ]),
  );

  it("preserves M2 local unsent prompt while updating sticky settings from an accepted M5 launch", () =>
    replay(
      [
        { kind: "open", actor: "m2", project: "pwragnt" },
        { kind: "edit", actor: "m2", project: "pwragnt", prompt: "local wip on m2" },
        { kind: "open", actor: "m5", project: "pwragnt" },
        { kind: "edit", actor: "m5", project: "pwragnt", workMode: "worktree", branchName: "main" },
        { kind: "submit", actor: "m5", project: "pwragnt" },
        { kind: "check" },
      ],
      {
        onAfterStep: async ({ cmd, open, ownerStore }) => {
          if (cmd.kind !== "submit") return;
          const ownerRow = await ownerStore.getDirectoryLaunchpad({ directoryKey: PROJECTS.pwragnt.key });
          expect(ownerRow?.prompt).toBe("local wip on m2");
          expect(ownerRow?.workMode).toBe("worktree");
          expect(ownerRow?.branchName).toBe("main");
          const m5Next = await open("m5", "pwragnt");
          expect(m5Next.prompt).toBe("");
          expect(m5Next.workMode).toBe("worktree");
          expect(m5Next.branchName).toBe("main");
        },
      },
    ),
  );

  it("refreshes an empty touched peer draft when the owner moves forward, while protecting a viewer draft with typed text", () =>
    replay(
      [
        { kind: "open", actor: "m5", project: "pwragnt" },
        // M5 edits workMode without typing any prompt, then navigates away.
        { kind: "edit", actor: "m5", project: "pwragnt", workMode: "worktree", branchName: "release" },
        // Meanwhile M3 starts a thread on M2 with local + main.
        { kind: "open", actor: "m3", project: "pwragnt" },
        { kind: "edit", actor: "m3", project: "pwragnt", workMode: "local", branchName: "main" },
        { kind: "submit", actor: "m3", project: "pwragnt" },
        // Now M5 types prompt text and picks worktree + release on the same project.
        { kind: "open", actor: "m5", project: "pwragnt" },
        { kind: "edit", actor: "m5", project: "pwragnt", workMode: "worktree", branchName: "release", prompt: "wip on m5" },
        // Meanwhile M3 advances M2 again with local + main + claude.
        { kind: "open", actor: "m3", project: "pwragnt" },
        { kind: "edit", actor: "m3", project: "pwragnt", workMode: "local", branchName: "main", backend: "claude" },
        { kind: "submit", actor: "m3", project: "pwragnt" },
      ],
      {
        onAfterStep: async ({ step, open }) => {
          if (step === 4) {
            // M5 had NO prompt text, so reopening refreshes to M2's newer canonical sticky state.
            const m5Reopened = await open("m5", "pwragnt");
            expect(m5Reopened.workMode).toBe("local");
            expect(m5Reopened.branchName).toBe("main");
          }
          if (step === 9) {
            // M5 HAD typed prompt text, so reopening preserves M5's draft text and chosen settings.
            const m5Protected = await open("m5", "pwragnt");
            expect(m5Protected.prompt).toBe("wip on m5");
            expect(m5Protected.workMode).toBe("worktree");
            expect(m5Protected.branchName).toBe("release");
            expect(m5Protected.backend).toBe("codex");
          }
        },
      },
    ),
  );

  it("clears stale viewer environment and toggle overrides when owner moves forward with an untouched project", () =>
    replay(
      [
        { kind: "open", actor: "m5", project: "pwragnt" },
        // Viewer sets environment + toggle overrides on an empty draft without submitting.
        { kind: "edit", actor: "m5", project: "pwragnt", codexEnvironmentId: "pwragent-env", tokenMiserEnabled: false },
        // Owner advances profile-wide sticky defaults from another project while pwragnt stays untouched on M2.
        { kind: "open", actor: "m2", project: "other" },
        { kind: "edit", actor: "m2", project: "other", workMode: "worktree" },
        { kind: "submit", actor: "m2", project: "other" },
      ],
      {
        onAfterStep: async ({ step, open }) => {
          if (step !== 4) return;
          const m5Reopened = await open("m5", "pwragnt");
          expect(m5Reopened.workMode).toBe("worktree");
          expect(m5Reopened.codexEnvironmentId).toBeUndefined();
          expect(m5Reopened.tokenMiserEnabled).toBeUndefined();
        },
      },
    ),
  );

  it("preserves viewer setting edits after clearing typed prompt text when owner did not change", () =>
    replay(
      [
        { kind: "open", actor: "m5", project: "pwragnt" },
        // Viewer types prompt text while syncedOwnerSettingsKey is captured, edits workMode, then clears prompt text.
        { kind: "edit", actor: "m5", project: "pwragnt", prompt: "temporary draft" },
        { kind: "open", actor: "m5", project: "pwragnt" },
        { kind: "edit", actor: "m5", project: "pwragnt", workMode: "worktree", branchName: "main" },
        { kind: "edit", actor: "m5", project: "pwragnt", prompt: "" },
      ],
      {
        onAfterStep: async ({ step, open }) => {
          if (step !== 4) return;
          // Owner sticky state did not move forward, so key-order stability must keep M5's edits.
          const m5Reopened = await open("m5", "pwragnt");
          expect(m5Reopened.workMode).toBe("worktree");
          expect(m5Reopened.branchName).toBe("main");
        },
      },
    ),
  );

  it("hides unregistered post-submit sticky launchpad rows from the Directories sidebar and restores visibility on failed start", () =>
    replay(
      [
        // Local failed start on an unregistered directory with typed text keeps it visible on rollback.
        { kind: "open", actor: "m2", project: "unregistered" },
        { kind: "edit", actor: "m2", project: "unregistered", workMode: "worktree", branchName: "main", prompt: "will fail" },
        { kind: "submit", actor: "m2", project: "unregistered", reject: true },
        // Local accepted start retains sticky settings while hiding the unregistered row from the Directories sidebar.
        { kind: "submit", actor: "m2", project: "unregistered" },
        // Remote accepted start on an unregistered directory also keeps it hidden from the Directories sidebar.
        { kind: "open", actor: "m5", project: "unregistered" },
        { kind: "edit", actor: "m5", project: "unregistered", workMode: "local", branchName: "feature/wip" },
        { kind: "submit", actor: "m5", project: "unregistered" },
      ],
      {
        onAfterStep: async ({ step, ownerStore }) => {
          const row = await ownerStore.getDirectoryLaunchpad({ directoryKey: PROJECTS.unregistered.key });
          if (step === 2) {
            expect(row?.prompt).toBe("will fail");
            expect(row?.hiddenFromDirectoryList).toBeUndefined();
            expect(hasPersistableLaunchpadState(row!)).toBe(true);
          } else if (step === 3) {
            expect(row?.workMode).toBe("worktree");
            expect(row?.branchName).toBe("main");
            expect(row?.hiddenFromDirectoryList).toBe(true);
            expect(hasPersistableLaunchpadState(row!)).toBe(false);
          } else if (step === 6) {
            expect(row?.workMode).toBe("local");
            expect(row?.branchName).toBe("feature/wip");
            expect(row?.hiddenFromDirectoryList).toBe(true);
            expect(hasPersistableLaunchpadState(row!)).toBe(false);
          }
        },
      },
    ),
  );

  it("does not resolve or leak viewer-local defaults when resetting a peer draft with preserveEnvironment", () =>
    replay(
      [
        { kind: "open", actor: "m5", project: "pwragnt" },
        { kind: "edit", actor: "m5", project: "pwragnt", workMode: "worktree", branchName: "main", codexEnvironmentId: "pwragent-env" },
        { kind: "submit", actor: "m5", project: "pwragnt" },
      ],
      {
        onAfterStep: async ({ step, viewerAStore }) => {
          if (step !== 2) return;
          const storedPeerDraft = await viewerAStore.getDirectoryLaunchpad({
            directoryKey: launchpadStorageKey(PROJECTS.pwragnt.key, OWNER_TARGET),
          });
          expect(storedPeerDraft).toBeDefined();
          expect(storedPeerDraft?.codexEnvironmentId).toBe("pwragent-env");
          expect(storedPeerDraft?.backend).toBe("codex");
          expect(storedPeerDraft?.model).toBe(OWNER_MODELS.codex[0]);
          expect(storedPeerDraft?.workMode).toBe("worktree");
          expect(storedPeerDraft?.settingsTouchedAt).toBeUndefined();
          expect(storedPeerDraft?.prompt).toBe("");
        },
      },
    ),
  );

  it("retains unregistered directory branch and workMode across local and remote starts without letting Scratch clobber workMode", () =>
    replay(
      [
        { kind: "open", actor: "m5", project: "unregistered" },
        { kind: "edit", actor: "m5", project: "unregistered", workMode: "worktree", branchName: "main" },
        { kind: "submit", actor: "m5", project: "unregistered" },
        { kind: "open", actor: "m5", project: "scratch" },
        { kind: "submit", actor: "m5", project: "scratch" },
        { kind: "check" },
      ],
      {
        onAfterStep: async ({ step, open }) => {
          if (step !== 4) return;
          const m5Next = await open("m5", "unregistered");
          expect(m5Next.workMode).toBe("worktree");
          expect(m5Next.branchName).toBe("main");
          const otherNext = await open("m5", "other");
          expect(otherNext.workMode).toBe("worktree");
        },
      },
    ),
  );

  it("keeps an idempotent retry and rejected or sub-thread starts from corrupting M2 sticky state", () =>
    replay(
      [
        { kind: "open", actor: "m5", project: "pwragnt" },
        { kind: "edit", actor: "m5", project: "pwragnt", workMode: "local", branchName: "release" },
        { kind: "submit", actor: "m5", project: "pwragnt" },
        { kind: "open", actor: "m5", project: "pwragnt" },
        { kind: "edit", actor: "m5", project: "pwragnt", workMode: "worktree", branchName: "main", backend: "claude" },
        { kind: "submit", actor: "m5", project: "pwragnt", reject: true },
        { kind: "submit", actor: "m5", project: "pwragnt", subthread: true },
        { kind: "submit", actor: "m5", project: "pwragnt" },
        { kind: "open", actor: "m3", project: "pwragnt" },
        { kind: "edit", actor: "m3", project: "pwragnt", workMode: "local", branchName: "release", backend: "codex" },
        { kind: "submit", actor: "m3", project: "pwragnt" },
        { kind: "replayLastRemoteSubmit" },
        { kind: "check" },
      ],
      {
        onAfterStep: async ({ step, open }) => {
          if (step === 6) {
            // After rejected + subthread submits, M2 still holds the first accepted launch.
            const m2 = await open("m2", "pwragnt");
            expect(m2.workMode).toBe("local");
            expect(m2.backend).toBe("codex");
          }
        },
      },
    ),
  );

  it("keeps unchanged remote launchpad reopens free of viewer-default ping-pong writes", () =>
    replay(
      [
        { kind: "open", actor: "m5", project: "pwragnt" },
        { kind: "edit", actor: "m5", project: "pwragnt", workMode: "worktree", branchName: "main" },
        { kind: "submit", actor: "m5", project: "pwragnt" },
        { kind: "open", actor: "m5", project: "pwragnt" },
      ],
      {
        onAfterStep: async ({ step, open }) => {
          if (step !== 3) return;
          // Reopening an already-synced peer draft must neither write to viewer SQLite nor change its settings.
          const spy = vi.spyOn(activeHost.store!, "mutateDirectoryLaunchpad");
          try {
            const reopened = await open("m5", "pwragnt");
            expect(reopened.workMode).toBe("worktree");
            expect(reopened.branchName).toBe("main");
            expect(reopened.backend).toBe("codex");
            expect(spy).not.toHaveBeenCalled();
          } finally {
            spy.mockRestore();
          }
        },
      },
    ),
  );

  it("keeps one canonical owner sticky state across M2, M5, and M3", async () => {
    const actor = fc.constantFrom<ActorId>("m2", "m5", "m3");
    const project = fc.constantFrom<ProjectId>("pwragnt", "unregistered", "other", "scratch");
    const command: fc.Arbitrary<Command> = fc.oneof(
      fc.record({ kind: fc.constant("open" as const), actor, project }),
      fc.record({
        kind: fc.constant("edit" as const),
        actor,
        project,
        workMode: fc.option(fc.constantFrom<LaunchpadWorkMode>("local", "worktree"), { nil: undefined }),
        branchName: fc.option(fc.constantFrom("main", "release", "trunk"), { nil: undefined }),
        backend: fc.option(fc.constantFrom<Provider>("codex", "claude"), { nil: undefined }),
        modelIndex: fc.option(fc.nat({ max: 1 }), { nil: undefined }),
        reasoningEffort: fc.option(fc.constantFrom<"low" | "high">("low", "high"), { nil: undefined }),
        executionMode: fc.option(fc.constantFrom<"auto" | "full-access">("auto", "full-access"), { nil: undefined }),
        codexEnvironmentId: fc.option(fc.constantFrom<"pwragent-env" | "">("pwragent-env", ""), { nil: undefined }),
        prompt: fc.option(fc.constantFrom("", "draft text"), { nil: undefined }),
      }),
      fc.record({
        kind: fc.constant("submit" as const),
        actor,
        project,
        reject: fc.boolean(),
        subthread: fc.boolean(),
        automated: fc.boolean(),
      }),
      fc.record({ kind: fc.constant("reset" as const), actor, project }),
      fc.record({
        kind: fc.constant("deleteBranch" as const),
        project: fc.constantFrom<"pwragnt" | "unregistered" | "other">("pwragnt", "unregistered", "other"),
        branch: fc.constantFrom("main", "release", "trunk"),
      }),
      fc.constant({ kind: "replayLastRemoteSubmit" as const }),
      fc.constant({ kind: "check" as const }),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(command, { minLength: 2, maxLength: 16, size: "max" }),
        (commands) => replay(commands),
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 5) },
    );
  });
});

import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { decideThreadAuthority } from "@pwragent/owner-core/thread-origin";
import { ThreadOrigins } from "../federation/pwf3-thread-origins";
import { FEDERATION_BACKEND_METHOD_CAPABILITIES } from "@pwragent/federation/federation-backend-methods";
import { applyNavigationLaunchpadProviderSettingsPatch, type NavigationLaunchpadDraft } from "@pwragent/shared/contracts/navigation";
import type { AppServerPendingThreadStartReport } from "@pwragent/shared/contracts/normalized-app-server";
import { NavigationDetailService } from "../app-server/navigation-detail-service";
import {
  FederationRemoteBackendClient,
  registerFederationBackendHandlers,
  type FederationBackendOperations,
} from "../federation/federation-backend-bridge";
import { registerNavigationBackendHandlers } from "../federation/federation-navigation-handlers";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { StateDb } from "../state/state-db";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTestDesktopBackendRegistry as createDesktopBackendRegistry, createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const stores = vi.hoisted(() => ({ owner: undefined as SqliteOverlayStore | undefined }));
vi.mock("../storage/desktop-overlay-store", () => ({
  getDesktopOverlayStore: () => stores.owner,
  getOwnerOverlayStore: () => stores.owner,
}));
vi.mock("../acp/acp-instance-discovery", () => ({
  discoverLocalAcpAgentRecords: vi.fn(async () => []),
}));

const astra = "gpt-6.3-astra";
const terra = "gpt-6.1-terra";
const sol = "gpt-6.2-sol";
const plain = "gpt-6.0-plain";
const target = { scope: "remote", instanceId: "m2" } as const;
const launchpad = {
  directoryKey: "project",
  directoryKind: "directory",
  directoryLabel: "Project",
  backend: "codex",
  executionMode: "default",
  model: terra,
  reasoningEffort: "low",
  prompt: "",
  workMode: "local",
  createdAt: 1,
  updatedAt: 1,
} satisfies NavigationLaunchpadDraft;

async function setup(options?: { directoryPath?: string; originPolicy?: { full: boolean } }) {
  const fixtureLaunchpad: NavigationLaunchpadDraft = options?.directoryPath
    ? { ...launchpad, directoryPath: options.directoryPath }
    : launchpad;
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const temp = createTempStateDb("federated-launchpad-defaults-");
  const db = StateDb.open(temp.dbPath);
  const store = new SqliteOverlayStore(db);
  stores.owner = store;
  const codexClient = new MockBackendClient({
    models: [
      ...[terra, sol].map((id) => ({ id, reasoningEfforts: ["low", "high"], defaultReasoningEffort: "low" })),
      { id: astra, reasoningEfforts: ["high", "persistent"], defaultReasoningEffort: "high" },
      { id: plain, supportsReasoning: false, reasoningEfforts: [] },
    ],
  });
  const start = vi.spyOn(codexClient, "startThread");
  const prepare = vi.fn(async (req: { workMode: NavigationLaunchpadDraft["workMode"] }) => ({
    cwd: "/fixture/project",
    workMode: req.workMode,
  }));
  const makeRegistry = (overlayStore: SqliteOverlayStore | ReturnType<typeof createOverlayStoreMock>, client: MockBackendClient) =>
    createDesktopBackendRegistry({
      codexClient: client, overlayStore, agentToolMcpServer: null, pdfToolMcpServer: null,
      threadTitleGenerationService: null,
      gitDirectoryService: {
        prepareLaunchpadWorkspace: prepare,
      } as never,
    });
  const owner = makeRegistry(store, codexClient);
  const viewerStore = createOverlayStoreMock();
  const viewer = makeRegistry(viewerStore, new MockBackendClient({ models: [{ id: "viewer-only" }] }));
  onTestFinished(async () => {
    await Promise.all([owner.close(), viewer.close()]);
    db.close();
    removeTempStateDbDir(temp.tempDir);
    stores.owner = undefined;
    vi.unstubAllEnvs();
  });
  const detail = new NavigationDetailService(owner);
  const originRoot = join(temp.tempDir, "origins");
  const origins = new ThreadOrigins(originRoot);
  const bridge = {
    authority: (actor: string) => decideThreadAuthority({
      actor, fullThreadAccess: !!options?.originPolicy?.full, canOperate: true, directAdmin: false,
    }),
  };
  const router = new FederationRouter({
    localInstanceId: target.instanceId, methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    authorizeRequest: options?.originPolicy ? (envelope, _peer, capability) => origins.authorize(bridge, envelope, capability) : undefined,
  });
  registerFederationBackendHandlers({
    router, backend: {
      materializeDirectoryLaunchpad: (request, options) => owner.materializeDirectoryLaunchpad(request, options),
    } as FederationBackendOperations,
  });
  registerNavigationBackendHandlers({ router, backend: { getNavigationLaunchpadConfig: (request) => detail.readLaunchpadConfig(request) } });
  const rpc = new FederationRpcEndpoint({
    localInstanceId: "m5", remoteInstanceId: target.instanceId,
    sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope: JSON.parse(JSON.stringify(envelope)), sourcePeerId: "m5" }); },
  });
  router.registerConnection({
    peerId: "m5", capabilities: ["environment_actions", "thread_detail"],
    sendEnvelope: (envelope) => { rpc.receiveEnvelope(JSON.parse(JSON.stringify(envelope))); },
  });
  const remote = new FederationRemoteBackendClient(rpc);
  const read = async () => (await remote.getNavigationLaunchpadConfig({ protocol: 2, directoryKey: "next-project" })).defaults!;
  await store.setLaunchpadDefaults({ ...pick(terra, "low"), backend: "codex", executionMode: "default" });
  const open = async (model: string, reasoningEffort: string) => {
    await viewer.resetDirectoryLaunchpad({ directoryKey: fixtureLaunchpad.directoryKey }, { owner: target });
    await viewer.ensureDirectoryLaunchpad(fixtureLaunchpad, { owner: target, skipFilesystemInspection: true, skipMcpConnectionDefaults: true });
    return (await viewer.updateDirectoryLaunchpad({ directoryKey: fixtureLaunchpad.directoryKey, patch: { ...pick(model, reasoningEffort), backend: "codex" } }, { owner: target })).launchpad;
  };
  const edit = async (patch: Parameters<typeof viewer.updateDirectoryLaunchpad>[0]["patch"], sticky = true, explicit = sticky) =>
    (await viewer.updateDirectoryLaunchpad({ directoryKey: launchpad.directoryKey, patch, stickySettingsChanged: sticky, explicitModelSelection: explicit }, { owner: target })).launchpad;
  const submit = (draft: NavigationLaunchpadDraft, operationId: string = crypto.randomUUID(), agent = false) =>
    remote.materializeDirectoryLaunchpad({
      directoryKey: draft.directoryKey, launchpad: draft, operationId,
    }, agent ? { messageOrigin: { kind: "agent", sourceThread: { backend: "codex", threadId: "source" } } } : undefined);
  const reported: AppServerPendingThreadStartReport[] = [];
  owner.onEvent(({ notification }) => {
    if (notification.method === "thread/start/pending") reported.push(notification.params as AppServerPendingThreadStartReport);
  });
  await open(terra, "low");
  return { start, store, viewer, viewerStore, read, open, edit, submit, reported, remote, origins, originRoot, prepare };
}

it.each(["split", "stored"])("checks the resolved %s launchpad parent before workspace preparation", async mode => {
  const { remote, store, origins, prepare, start } = await setup({ originPolicy: { full: false } });
  origins.created(decideThreadAuthority({ actor: "m5", directAdmin: false, fullThreadAccess: false, canOperate: false }),
    "codex", "parent");
  const draft = { ...launchpad, directoryPath: "/fixture/project", workMode: "worktree" as const,
    parentThreadId: "parent", parentThreadBackend: "codex" as const };
  if (mode === "stored") await store.upsertDirectoryLaunchpad({ ...draft, parentThreadBackend: "claude" });
  await expect(remote.materializeDirectoryLaunchpad({
    directoryKey: draft.directoryKey, operationId: "check-parent",
    ...(mode === "split" && { launchpad: draft, parentThreadBackend: "claude" as const }),
  })).rejects.toThrow("Thread origin mismatch");
  expect(prepare).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});

it("keeps the first launchpad origin decision when a retry arrives after downgrade", async () => {
  const policy = { full: true };
  const { submit, origins, originRoot, start } = await setup({ originPolicy: policy });
  const record = vi.spyOn(origins, "created");
  const first = await submit(launchpad, "once");
  policy.full = false;
  const retry = await submit(launchpad, "once");
  expect(retry.threadId).toBe(first.threadId);
  expect(start).toHaveBeenCalledOnce();
  expect(record).toHaveBeenCalledOnce();
  for (const state of [origins, new ThreadOrigins(originRoot)]) {
    expect(state.get(first.backend, first.threadId)).toBeUndefined();
  }
});

it.each([true, false])("reports one owner starting row only for a deduplicated agent launch (agent=%s)", async (agent) => {
  const { submit, start, reported } = await setup({ directoryPath: "/fixture/project" });
  const draft = { ...launchpad, directoryPath: "/fixture/project", workMode: "worktree" as const };
  const [first, second] = await Promise.all([submit(draft, "same-operation", agent), submit(draft, "same-operation", agent)]);
  expect(first.threadId).toBe(second.threadId);
  expect(start).toHaveBeenCalledOnce();
  expect(new Set(reported.map(({ start }) => start.startId)).size).toBe(agent ? 1 : 0);
  if (agent) {
    expect(reported[0]?.phase).toBe("starting");
    expect(reported.at(-1)).toMatchObject({ phase: "ended", createdThreadId: first.threadId });
  }
});

function pick(model: string, reasoningEffort: string) {
  return { model, reasoningEffort };
}

it("serves the model and effort from an accepted peer launch to the next composer", async () => {
  const { start, viewerStore, read, open, edit, submit } = await setup();
  const viewerDefaults = await viewerStore.getLaunchpadDefaults();
  await open(terra, "low");
  const draft = await edit(pick(sol, "high"));
  const { result, writes } = await measureSqliteWrites(() => submit(draft, "peer-launch"));
  expect(start).toHaveBeenCalledWith(expect.objectContaining(pick(sol, "high")));
  expect(await read()).toMatchObject(pick(sol, "high"));
  expect(await viewerStore.getLaunchpadDefaults()).toEqual(viewerDefaults);
  expectSqliteWriteBudget({
    scenario: "federated-launchpad-model-defaults",
    note: "One peer launch with an explicit model choice, including ordinary thread creation and one pre-baseline creation record.",
    writes,
  });

  await submit(await edit(pick(terra, "low")), "different-launch");
  expect(await submit(draft, "peer-launch")).toEqual(result);
  expect(await read()).toMatchObject(pick(terra, "low"));
  expect(start).toHaveBeenCalledTimes(2);
});

it("keeps Daybreak and its model on the owner's unconsumed draft after a peer launch", async () => {
  const { store, edit, submit } = await setup();
  const owner = { model: sol, cyberAccessProgram: "daybreakBlue" as const };
  await store.upsertDirectoryLaunchpad({
    ...launchpad, ...owner, prompt: "Owner draft", providerSettings: { codex: owner },
  });
  await submit(await edit(pick(terra, "high")));
  expect(await store.getDirectoryLaunchpad({ directoryKey: launchpad.directoryKey })).toMatchObject({
    ...owner, prompt: "Owner draft", providerSettings: { codex: owner },
  });
});

it("updates owner sticky provider, model, effort, access, workMode, and branch from an accepted peer launch", async () => {
  const { store, viewer, read, open, edit, submit } = await setup({ directoryPath: "/fixture/project" });
  await store.setLaunchpadDefaults({ backend: "claude", model: "opus" });
  await open(terra, "low");
  await edit({ reasoningEffort: "high", workMode: "worktree", branchName: "main" });
  await submit(await edit({ executionMode: "full-access" }));
  const ownerDefaults = await read();
  expect(ownerDefaults).toMatchObject({
    backend: "codex",
    model: terra,
    reasoningEffort: "high",
    executionMode: "full-access",
    workMode: "worktree",
    providerSettings: {
      claude: { model: "opus" },
      codex: { ...pick(terra, "high"), executionMode: "full-access" },
    },
  });
  const ownerProject = await store.getDirectoryLaunchpad({ directoryKey: launchpad.directoryKey });
  expect(ownerProject).toMatchObject({
    backend: "codex",
    model: terra,
    reasoningEffort: "high",
    executionMode: "full-access",
    workMode: "worktree",
    branchName: "main",
    hiddenFromDirectoryList: true,
  });
  await open(sol, "low");
  const fresh = await viewer.updateDirectoryLaunchpad({
    directoryKey: launchpad.directoryKey,
    patch: { backend: "claude", model: "opus" },
  }, { owner: target, ownerProviderSettings: ownerDefaults.providerSettings });
  expect(applyNavigationLaunchpadProviderSettingsPatch(fresh.launchpad, { backend: "codex" }))
    .toMatchObject(pick(terra, "high"));
});

it("does not learn a rejected model or refused thread start", async () => {
  const { start, read, open, edit, submit } = await setup();
  await open(terra, "low");
  await expect(submit(await edit(pick("viewer-only", "high")))).rejects.toThrow("not available");
  start.mockRejectedValueOnce(new Error("Provider refused the thread"));
  await expect(submit(await edit(pick(sol, "high")))).rejects.toThrow("Provider refused the thread");
  expect(await read()).toMatchObject(pick(terra, "low"));
});

it("clears stale reasoningEffort in owner defaults when a peer launches a non-reasoning model", async () => {
  const { store, read, open, edit, submit } = await setup();
  await open(terra, "high");
  await submit(await edit(pick(sol, "high")));
  expect(await read()).toMatchObject(pick(sol, "high"));

  const plainDraft = await edit({ model: plain, reasoningEffort: undefined });
  await submit(plainDraft);
  const ownerDefaults = await read();
  expect(ownerDefaults.model).toBe(plain);
  expect(ownerDefaults.reasoningEffort).toBeUndefined();
  expect(ownerDefaults.providerSettings?.codex?.reasoningEffort).toBeUndefined();
  const ownerProject = await store.getDirectoryLaunchpad({ directoryKey: launchpad.directoryKey });
  expect(ownerProject?.model).toBe(plain);
  expect(ownerProject?.reasoningEffort).toBeUndefined();
});

it("round-trips Persistent and a fixed effort through the owner's catalog and stored defaults", async () => {
  const { start, read, edit, submit, viewerStore } = await setup();
  const before = await viewerStore.getLaunchpadDefaults();
  for (const effort of ["persistent", "high"]) {
    const selection = pick(astra, effort);
    await submit(await edit(selection));
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining(selection));
    expect(await read()).toMatchObject(selection);
  }
  expect(await viewerStore.getLaunchpadDefaults()).toEqual(before);
});

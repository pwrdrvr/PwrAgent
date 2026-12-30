import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FederationRouter } from "@pwragent/federation/federation-router";
import { FEDERATION_BACKEND_METHOD_CAPABILITIES } from "@pwragent/federation/federation-backend-methods";
import { factoryFleetSpendLimit, requireSharedProjectIsolation } from "@pwragent/owner-core/factory-fleet";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import {
  evaluateFactoryRefineryAuthority,
  nextFactoryRefineryEpoch,
  reconcileFactoryRefineryAssignment,
} from "@pwragent/owner-core/factory-refinery";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryRefineryAssignment } from "@pwragent/shared/factory-refinery";
import type { FactoryDeliveryLoopIssueInput, FactoryDeliveryLoopPlannedAction } from "@pwragent/shared/factory-delivery-loop";
import { FACTORY_PR_LATE_SKILLS } from "@pwragent/shared/factory-workflow";
import {
  SqliteFactoryDispatchIntentStore,
  SqliteFactoryDispatchReceiptStore,
  SqliteFactoryWorkHolderStore,
} from "@pwragent/sqlite-storage/factory-dispatch-store";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { buildDeliveryLoopDispatchPrompt } from "../../factory/factory-delivery-loop-wiring";
import { createFactoryDispatchHost } from "../../factory/factory-dispatch-host";
import { createFactoryFederationPlacementService, factoryPeerLoad } from "../../factory/factory-federation-placement";
import { createFactoryFleetCommands } from "../../factory/factory-fleet-command";
import { createDesktopFactoryFleet } from "../../factory/factory-fleet-wiring";
import { createFactoryHeldWork } from "../../factory/factory-held-work";
import { factoryLaunchAuthority } from "../../factory/factory-launch-authority";
import { createFactoryRemoteDispatch } from "../../factory/factory-peer-dispatch";
import type { FactoryModelOptions } from "@pwragent/shared/factory-workflow";
import { factoryModelPlan, operatorProjectSetup, type FactorySetupOwnerPorts } from "../../factory/factory-project-setup";
import {
  FederationRemoteBackendClient,
  registerFederationBackendHandlers,
  type FederationBackendOperations,
} from "../../federation/federation-backend-bridge";
import { FederationRpcEndpoint } from "../../federation/federation-rpc";
import { DesktopConfigStore } from "../../settings/config-store/desktop-config-store";
import { factoryDecisionBinding, type FactorySetupFleetScope } from "../../settings/factory-project-automation";
import { StateDb } from "../../state/state-db";
import { DurableConfigSnapshotStore } from "../../storage/durable-config-snapshot-store";

export const REPO = "github.com/sample/orchard";
export const GIB = 1024 ** 3;
const DAY = 24 * 60 * 60_000;
const V3: FederationCapability[] = [
  "thread_navigation", "turn_control",
  "factory_federation_v1" as FederationCapability, "factory_federation_v2" as FederationCapability,
  "factory_federation_v3" as FederationCapability,
];
const MODELS = { decision: "jev-latest", review: "gpt-6.1-terra", investigation: "gpt-6.1-terra", repair: "gpt-6.1-terra" };
const ACCOUNT = `[models.decision]
jev_api_key_id = "ak_testaccount"
jev_model = "jev-latest"

[[api_keys.keys]]
id = "ak_testaccount"
provider = "typesafe"
name = "Fixture"
fingerprint = "fixture"
value_sha256_prefix = "abcdef12"
allowed_features = ["decision_jev"]
created_at = "2026-01-01"
updated_at = "2026-01-01"
`;

export interface MachineSpec {
  id: string;
  label: string;
  /** The registered checkout. Each machine keeps it at a different path. */
  checkout: string;
  availableGib: number;
  totalGib: number;
  contained?: boolean;
  alwaysOn?: boolean;
  cpus: number;
  /** What this machine lets every caller do. Defaults to all three Factory versions with both grants. */
  capabilities?: FederationCapability[];
}

export interface FleetThread {
  id: string;
  host: string;
  cwd: string;
  busy: boolean;
  prompts: string[];
}

/** An absolute path with one commit. Real Git resolves its HEAD during setup. */
export function tinyCheckout(directory: string): string {
  mkdirSync(directory, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, stdio: "pipe" });
  git("init", "--template=", "-b", "main");
  writeFileSync(path.join(directory, "README.md"), "orchard\n");
  git("add", ".");
  git("-c", "user.name=Factory", "-c", "user.email=factory@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Start");
  return directory;
}

/**
 * Several PwrAgent instances that share one project. Each has its own database, its own
 * `config.toml` and its own checkout path, and reaches the others only through the real
 * federation router, method grants and request validation. The agent backend, GitHub,
 * machine load and the clock are the only stand-ins.
 */
export function createFleetMachines(root: string, specs: readonly MachineSpec[]) {
  const network = {
    threads: [] as FleetThread[],
    /** Methods whose next answer is lost after the owner has acted. */
    loseReplies: [] as string[],
    calls: [] as { from: string; to: string; method: string }[],
    errors: [] as { machine: string; message: string; error: unknown }[],
    clock: Date.now(),
  };
  const machines = new Map<string, Machine>();
  const at = (id: string) => machines.get(id)!;
  const linked = (from: string, to: string) => at(from).online && at(to).online;
  const now = () => network.clock;

  function createMachine(spec: MachineSpec) {
    const { id } = spec;
    const contained = spec.contained === true;
    const dir = path.join(root, id);
    mkdirSync(dir, { recursive: true });
    const projectKey = `directory:${spec.checkout}`;
    const costsKey = `directory:${path.join(dir, "costs")}`;
    const db = StateDb.open(path.join(dir, "state.db"));
    const configPath = path.join(dir, "config.toml");
    const open = () => new DesktopConfigStore({ configPath, storage: new DurableConfigSnapshotStore(db) });
    writeFileSync(configPath, ACCOUNT);
    let config = open();
    const binding = () => factoryDecisionBinding(false, config.read("models"), config.read("apiKeys").keys);
    const modelPlan = (choices: Partial<typeof MODELS>, options?: FactoryModelOptions) => factoryModelPlan(choices, [{
      kind: "codex", available: true, account: { accountId: "fixture", planType: "test" },
      launchpadOptions: { models: [{ id: "gpt-6.1-terra", supportsReasoning: true, reasoningEfforts: ["medium"] }] },
    }], binding(), options);
    // The operator confirmed costs once, for another project on this machine.
    const costs = `
[[factory.projects]]
project_key = ${JSON.stringify(costsKey)}
workflow = "pr-late"
automation_mode = "live"
automation_paused = false
excluded_thread_refs = []
repair_authority = "ask"
merge_authority = "observe"
automation_spend_usd = 40
daily_spend_usd = 40
turn_max_usd = 0.5
jev_max_usd = 0.05
investigation_model = "gpt-6.1-terra"
review_model = "gpt-6.1-terra"
repair_model = "gpt-6.1-terra"
decision_model = "jev-latest"
review_reasoning_effort = "medium"
attested_plan_digest = ${JSON.stringify(modelPlan(MODELS, { review: { reasoningEffort: "medium" } }).digest)}
tracked = true
`;
    config.dispose();
    writeFileSync(configPath, ACCOUNT + costs);
    config = open();

    const factory = () => config.read("factory");
    const write = async (patch: Record<string, unknown>) => { await config.write({ factory: patch } as never, ["factory"]); };
    const state = { leaseHeld: true, onBattery: false, availableGib: spec.availableGib, loadAvg1: 1 };
    const seen = new Map<string, FactoryRefineryAssignment | undefined>();
    /** Unsent work in this machine's own worktrees. */
    const localThreadRefs: string[] = [];
    const checkouts = new Set(contained ? [spec.checkout] : [spec.checkout, path.join(dir, "costs")]);
    const issues = new Map<string, FactoryDeliveryLoopIssueInput>();

    const origin = (key: string) => ({ host: "github.com", owner: "sample", repo: key === projectKey ? "orchard" : "costs" });
    const readProject = async (key: string) => {
      const directory = key.slice("directory:".length);
      if (!checkouts.has(directory)) throw new Error("This project is not registered here.");
      return {
        directory, origin: origin(key),
        ...parseFactoryPolicy(undefined, { ref: "origin/main", commitOid: "b".repeat(40), found: false }, factory().projectPolicies?.[key]),
      };
    };
    const environment = async (key: string) => ({
      owner: { instanceId: id, label: spec.label },
      ownership: { complete: state.leaseHeld, warnings: state.leaseHeld ? [] : ["No owner lease."] },
      localOnly: false, localThreadRefs: key === projectKey ? localThreadRefs : [], config: factory(),
      githubEnabled: true, recoveryEnabled: true,
      repositoryKey: `github.com/sample/${origin(key).repo}`, modelPlan,
      jevModel: binding()?.model, decisionRevision: () => binding()?.accountRevision,
    });
    const saveAssignment = async (
      key: string, assignment: unknown, expectedFactoryRevision: string, operatorTracking?: boolean,
      expectedDecisionRevision?: string, operatorGrants?: unknown, fleetScope?: FactorySetupFleetScope,
    ) => {
      const saved = await config.write({ factory: { projectWorkflow: { projectKey: key, assignment } } } as never, ["factory"], {
        expectedFactoryRevision, operatorTracking, expectedDecisionRevision, operatorGrants, fleetScope,
      } as never);
      return saved.values.factory.workflowLibrary!;
    };
    const setup = async (request: Parameters<typeof operatorProjectSetup>[1]) => await operatorProjectSetup({
      readRegisteredPolicy: readProject, environment, saveAssignment,
    } as FactorySetupOwnerPorts, request);

    const authority = async (repositoryKey: string, options?: { leaseHeld?: boolean }) => evaluateFactoryRefineryAuthority({
      repositoryKey, localInstanceId: id, localInstanceLabel: spec.label,
      localEligible: !contained && (options?.leaseHeld ?? state.leaseHeld), localIsAlwaysOn: spec.alwaysOn === true,
      localAssignment: factory().refineryAssignments?.[repositoryKey],
      peers: specs.filter((peer) => peer.id !== id).map((peer) => ({
        instanceId: peer.id, instanceLabel: peer.label, status: linked(id, peer.id) ? "connected" : "disconnected",
        supportsFactoryV2: true, hasRepository: "yes", refineryEligible: !peer.contained, isAlwaysOn: peer.alwaysOn === true,
        observedAssignment: seen.get(peer.id),
      })),
    });
    const syncAssignment = async (assignment: FactoryRefineryAssignment) => {
      const next = reconcileFactoryRefineryAssignment(factory().refineryAssignments?.[assignment.repositoryKey], assignment);
      if (next.changed) await write({ refineryAssignment: next.assignment });
      return { accepted: next.changed, effectiveAssignment: next.assignment };
    };

    const identity = () => ({
      instanceId: id, machineId: `hw-${id}`, isOutpost: contained, effectiveRole: contained ? "contained" as const : "full" as const,
      isContainedOutpost: contained, isAlwaysOn: spec.alwaysOn === true, isInteractive: !contained,
    });
    const peers = () => specs.filter((peer) => peer.id !== id).map((peer) => ({
      ...at(peer.id).identity(), label: peer.label, status: linked(id, peer.id) ? "connected" as const : "disconnected" as const,
      capabilities: peer.capabilities ?? V3, cpuCount: peer.cpus,
    }));
    const clients = new Map<string, FederationRemoteBackendClient>();
    /** The real client. A machine that is away, or an answer that is lost, looks like a timeout to the caller. */
    const remote = (to: string) => new Proxy({} as FederationRemoteBackendClient, {
      get: (_target, method: string) => async (...args: unknown[]) => {
        const timeout = () => new Error(`Federation request timed out: ${method}`);
        if (!linked(id, to)) throw timeout();
        network.calls.push({ from: id, to, method });
        const client = clients.get(to) as unknown as Record<string, (...input: unknown[]) => Promise<unknown>>;
        const answer = await client[method]!(...args);
        const lost = network.loseReplies.indexOf(method);
        if (lost >= 0) network.loseReplies.splice(lost, 1);
        if (lost >= 0 || !linked(id, to)) throw timeout();
        return answer;
      },
    });
    const load = () => ({
      sampledAt: now(), loadAvg1: state.loadAvg1, loadAvg5: state.loadAvg1, loadAvg15: state.loadAvg1, cpuCount: spec.cpus,
      availableMemoryBytes: state.availableGib * GIB, totalMemoryBytes: spec.totalGib * GIB,
    });

    const own = (threadId: string) => network.threads.find((thread) => thread.id === threadId && thread.host === id);
    const registry = {
      startThread: async ({ cwd }: { cwd: string }) => {
        const thread: FleetThread = { id: `${spec.label.toLowerCase()}-${network.threads.length + 1}`, host: id, cwd, busy: false, prompts: [] };
        network.threads.push(thread);
        return { threadId: thread.id };
      },
      submitTurnIfIdle: async ({ threadId, input }: { threadId: string; input: { text: string }[] }) => {
        const thread = own(threadId);
        if (!thread) throw new Error("no rollout found for thread");
        if (thread.busy) return { status: "busy" };
        thread.busy = true;
        thread.prompts.push(input[0]!.text);
        return { status: "started" };
      },
      readThread: async ({ threadId }: { threadId: string }) => {
        const thread = own(threadId);
        if (!thread) throw new Error("no rollout found for thread");
        return { threadStatus: thread.busy ? "active" : "idle" };
      },
      getThreadInfo: () => undefined,
      getCachedThreadSummary: ({ threadId }: { threadId: string }) => ({
        linkedDirectories: [{ kind: "worktree", worktreePath: path.join(dir, "worktrees", threadId) }],
      }),
    };

    const heldWork = createFactoryHeldWork({
      localInstanceId: () => id,
      projectKeys: async (repositoryKeys) => repositoryKeys.includes(REPO) ? [{ repositoryKey: REPO, projectKey }] : [],
      listIssues: () => [...issues.values()],
      readIssue: (_projectKey, issueId) => [...issues.values()].find((issue) => issue.id === issueId),
    });
    const spendStore = new SqliteFactoryLaunchSpendStore(db);
    const service = {
      evaluateLocalFactoryRefineryAuthority: authority,
      factoryProjectSetup: setup,
      factoryRepositoryHosts: () => new Map(specs.map((peer) => [peer.id, "yes"])),
      findFactoryFleetCheckout: async (repositoryKey: string) =>
        repositoryKey === REPO && checkouts.has(spec.checkout) ? { key: projectKey, label: "orchard" } : undefined,
      invalidateFactoryReviewPolicy: () => undefined,
      saveFactorySetupAssignment: saveAssignment,
      readFactorySetupProject: readProject,
      readFactoryReconciliationEnvironment: environment,
      listFactoryProjectSkills: async () => ({
        skills: FACTORY_PR_LATE_SKILLS.map((name) => ({ name })),
        auditCatalog: { codex: [...FACTORY_PR_LATE_SKILLS] },
      }),
    };
    const fleet = createDesktopFactoryFleet({
      service: service as never,
      federation: {
        knownLocalInstanceId: () => id, localPlacementHostInfo: identity, listFactoryPlacementPeers: peers,
        remoteBackend: (target: { instanceId: string }) => remote(target.instanceId),
      } as never,
      config: { read: (section) => config.read(section) },
      settings: { writeConfigPatchTargeted: async ({ factory: patch }: { factory: Record<string, unknown> }) => { await write(patch); } } as never,
      usedTodayUsd: (key) => spendStore.used(key, Math.floor(now() / 86_400_000)) / 1_000_000,
      workHolders: new SqliteFactoryWorkHolderStore(db),
      placedWork: async (repositoryKeys) => await heldWork.placedWork(repositoryKeys),
      localLabel: () => spec.label,
      leaseHeld: () => state.leaseHeld,
      isOnBattery: () => state.onBattery,
      now,
      onError: (message, error) => { network.errors.push({ machine: spec.label, message, error }); },
    });
    const commands = createFactoryFleetCommands({
      fleet, readFactory: factory, readSetup: async (key) => await setup({ projectKey: key }),
      localRepositoryKeys: async () => checkouts.has(spec.checkout) ? [REPO] : [],
      localInstanceId: () => id,
      isContainedOutpost: (other) => specs.find((peer) => peer.id === other)?.contained === true,
    });
    const launch = factoryLaunchAuthority({
      readSetup: async (key) => await setup({ projectKey: key }),
      leaseHeld: () => state.leaseHeld, store: spendStore,
      currentLimitUsd: (key) => factoryFleetSpendLimit(factory(), { projectKey: key }, id),
      primaryRepository: async () => (await authority(REPO)).authorized ? "sample/orchard" : undefined,
    });
    const directoryFromKey = (key: string) => key.startsWith("directory:") ? key.slice("directory:".length) : undefined;
    const dispatchHost = createFactoryDispatchHost({
      store: new SqliteFactoryDispatchReceiptStore(db),
      registry: registry as never,
      overlay: { getThreadOverlayState: async () => undefined } as never,
      directoryFromKey, assertAutomationAllowed: () => undefined,
      localInstanceId: () => id, isContained: () => contained,
      resolveCheckout: async (repositoryKey) => repositoryKey === REPO ? projectKey : undefined,
      readAssignment: (repositoryKey) => factory().refineryAssignments?.[repositoryKey],
      evaluateAuthority: authority,
      readAvailability: () => fleet.localAvailability(),
      admitsCoordinator: (caller) => fleet.admitsCoordinator(caller),
      ownThread: async (repositoryKey, itemKey) => await heldWork.ownThread(repositoryKey, itemKey),
      now,
    });

    // What this machine answers. Every request arrives through its own router.
    const router = new FederationRouter({
      localInstanceId: id, methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      peerRole: (caller) => specs.find((peer) => peer.id === caller)?.contained ? "contained" : "full",
    });
    registerFederationBackendHandlers({
      router,
      backend: {
        readFactoryPeerStatus: async (request: never, _options: unknown, caller: string) => await fleet.status(request, caller),
        configureFactoryPeer: async (request: never, _options: unknown, caller: string) => await fleet.configure(request, caller),
        dispatchFactoryPeerThread: async (request: never, _options: unknown, caller: string) => await dispatchHost.handle(caller, request),
        listFactoryPeerProjects: async () => ({
          projects: checkouts.has(spec.checkout)
            ? [{ ownerProjectKey: projectKey, label: "orchard", repositoryKey: REPO, origin: { owner: "sample", repository: "orchard" }, tracked: true }]
            : [],
        }),
        syncFactoryRefineryAssignment: async ({ assignment }: { assignment: FactoryRefineryAssignment }) => ({
          ok: true, ...await syncAssignment(assignment), authority: await authority(assignment.repositoryKey),
        }),
        readThread: registry.readThread,
        getLoadStatus: async () => load(),
      } as unknown as FederationBackendOperations,
    });

    let placement: ReturnType<typeof createFactoryFederationPlacementService> | undefined;
    const createPlacement = () => createFactoryFederationPlacementService({
      localIdentity: () => ({ ...identity(), instanceLabel: spec.label }),
      resolveRepositoryKey: async () => REPO,
      evaluateRefineryAuthority: async () => await authority(REPO),
      readDeliveryLoopConfig: () => undefined,
      listPersistedIssues: () => [...issues.values()],
      listPlacementPeers: peers,
      discoverPeerProject: async (peer) => {
        const { projects } = await remote(peer).listFactoryPeerProjects({ includeUntracked: true });
        const match = projects.find((project) => project.repositoryKey === REPO);
        return match ? { ownerProjectKey: match.ownerProjectKey } : undefined;
      },
      probeLocalLoadStatus: async () => factoryPeerLoad(load()),
      probePeerLoadStatus: async (peer) => factoryPeerLoad(await remote(peer).getLoadStatus()),
      readLocalAvailability: () => fleet.localAvailability(),
      readPeerAvailability: async (peer) => await fleet.peerAvailability(peer),
      projectMembers: (repositoryKey) => fleet.projectMembers(repositoryKey),
      localEnrolled: () => fleet.localEnrolled(),
      dispatchLocal: async ({ prompt, existingThreadId }) => {
        const existing = existingThreadId && parseThreadUrl(existingThreadId)?.threadId;
        const threadId = existing || (await registry.startThread({ cwd: spec.checkout })).threadId;
        const { status } = await registry.submitTurnIfIdle({ threadId, input: [{ text: prompt }] });
        if (status === "busy") throw new Error("The thread that owns this item is busy.");
        return { threadId: buildThreadUrl({ backend: "codex", threadId }) };
      },
      dispatchRemote: createFactoryRemoteDispatch({
        remote, directoryFromKey, resolveNewBackend: async () => "codex", requireLease: () => undefined, now,
      }),
      dispatchIntents: new SqliteFactoryDispatchIntentStore(db),
      settleRemoteDispatch: async (peer, dispatchKey) => await remote(peer).dispatchFactoryPeerThread({ operation: "settle", dispatchKey }),
      workHolders: fleet.workHolders,
      findHeldThread: async (repositoryKey, itemKey) => await dispatchHost.heldThread(repositoryKey, itemKey),
      readLocalTaskStatus: async () => undefined,
      readRemoteTaskStatus: async () => undefined,
      interruptLocalThread: async () => undefined,
      interruptRemoteThread: async () => undefined,
      cleanupLocalWorktree: async () => undefined,
      cleanupRemoteWorktree: async () => undefined,
      now,
    });

    return {
      spec, id, db, dir, projectKey, costsKey, state, online: true, identity, router, clients, config: factory, configPath,
      fleet, commands, launch, authority, remote, issues, localThreadRefs, checkouts, seen, syncAssignment,
      setup: async () => await setup({ projectKey }),
      /** The operator switches automatic work off on this machine. */
      lowerAutopilot: async () => await write({ projectPolicy: { projectKey, patch: { autopilotMode: "observe" } } }),
      library: () => factory().workflowLibrary ?? { workflows: [], snippets: [], assignments: {} },
      used: () => spendStore.used(projectKey, Math.floor(now() / DAY)) / 1_000_000,
      limit: () => factoryFleetSpendLimit(factory(), { projectKey }, id),
      placement: () => placement ??= createPlacement(),
      /** The app restarts: memory is lost, `config.toml` and the database stay. */
      restart() {
        placement = undefined;
        config.dispose();
        config = open();
      },
      close() {
        config.dispose();
        db.close();
      },
    };
  }
  type Machine = ReturnType<typeof createMachine>;

  for (const spec of specs) machines.set(spec.id, createMachine(spec));
  for (const caller of specs) {
    for (const owner of specs) {
      if (caller.id === owner.id) continue;
      const { router } = at(owner.id);
      const wire = <T>(envelope: T): T => JSON.parse(JSON.stringify(envelope)) as T;
      const rpc = new FederationRpcEndpoint({
        localInstanceId: caller.id, remoteInstanceId: owner.id,
        sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope: wire(envelope), sourcePeerId: caller.id }); },
      });
      router.registerConnection({
        peerId: caller.id, capabilities: owner.capabilities ?? V3,
        sendEnvelope: (envelope) => { rpc.receiveEnvelope(wire(envelope)); },
      });
      at(caller.id).clients.set(owner.id, new FederationRemoteBackendClient(rpc));
    }
  }

  /** Git children and file requests of this worker. On a busy computer one Git read can take longer than any pause. */
  const running = () => process.getActiveResourcesInfo().filter((kind) => kind === "ProcessWrap" || kind.startsWith("FSReq")).length;
  const resting = running();

  /** Lets the background work of every machine finish. */
  async function settle() {
    let before = "";
    for (let quiet = 0; quiet < 4;) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const after = `${network.calls.length}:${[...machines.values()].map((machine) => JSON.stringify(machine.config())).join()}`;
      quiet = after === before && running() <= resting ? quiet + 1 : 0;
      before = after;
    }
  }

  /** Both ends exchange the coordinator choice first, then Factory state. */
  async function greet(left: string, right: string) {
    for (const [from, to] of [[left, right], [right, left]] as const) {
      const assignment = at(from).config().refineryAssignments?.[REPO];
      if (!assignment || at(from).spec.contained) continue;
      const answer = await at(from).remote(to).syncFactoryRefineryAssignment({ assignment }).catch(() => undefined);
      if (answer?.effectiveAssignment) await at(from).syncAssignment(answer.effectiveAssignment);
    }
    for (const [from, to] of [[left, right], [right, left]] as const) {
      at(from).seen.set(to, at(to).config().refineryAssignments?.[REPO]);
      if (!at(from).spec.contained) await at(from).fleet.syncPeer(to, [REPO]);
    }
  }

  return {
    network, at, settle,
    ids: specs.map((spec) => spec.id),
    async connect(id: string) {
      at(id).online = true;
      network.clock += 30_000;
      for (const other of specs) if (other.id !== id && at(other.id).online) await greet(id, other.id);
      await settle();
    },
    disconnect(id: string) {
      at(id).online = false;
      network.clock += 30_000;
    },
    /** An operator picks the coordinator on one machine. The others learn it when they can. */
    async pin(on: string, host: string) {
      const machine = at(on);
      const known = [machine.config().refineryAssignments?.[REPO], ...machine.seen.values()];
      const assignment: FactoryRefineryAssignment = {
        repositoryKey: REPO, mode: "pinned", hostInstanceId: host, hostLabel: at(host).spec.label,
        epoch: nextFactoryRefineryEpoch(known), updatedAt: now(), updatedByInstanceId: on,
      };
      await machine.syncAssignment(assignment);
      for (const other of specs) {
        if (other.id === on || !linked(on, other.id)) continue;
        await machine.remote(other.id).syncFactoryRefineryAssignment({ assignment });
        for (const peer of specs) if (linked(peer.id, other.id)) at(peer.id).seen.set(other.id, assignment);
      }
      for (const peer of specs) if (peer.id !== on && linked(on, peer.id)) at(peer.id).seen.set(on, assignment);
      if (linked(on, host) || on === host) await at(host).fleet.runBudgets(REPO);
      await settle();
    },
    /** One look by one machine's scheduler at one item. */
    async tick(id: string, issue: FactoryDeliveryLoopIssueInput, action = "dispatch_implement") {
      const machine = at(id);
      network.clock += 20_000;
      const item = machine.issues.get(issue.id) ?? structuredClone(issue);
      machine.issues.set(item.id, item);
      const planned = {
        issueId: item.id, issueKey: item.key, state: item.state, nextState: "in_progress", action, label: action,
        dryRunLabel: action, reason: "Ready", deferredByTickCap: false, disarmAutoMerge: false, nextAttempts: item.attempts,
        quotedUntrustedComments: [], blockedByKeys: [],
      } as unknown as FactoryDeliveryLoopPlannedAction;
      const { policy } = parseFactoryPolicy(undefined, { ref: "origin/main", commitOid: "b".repeat(40), found: false });
      const result = await machine.placement().dispatchThread({
        projectKey: machine.projectKey, projectDir: machine.spec.checkout, workMode: "worktree", issue: item, action: planned,
        policy: requireSharedProjectIsolation(policy),
        prompt: buildDeliveryLoopDispatchPrompt({ action: planned, issue: item }),
        ...(item.owningThreadId ? { existingThreadId: item.owningThreadId } : {}),
      } as Parameters<ReturnType<typeof createFactoryFederationPlacementService>["dispatchThread"]>[0]);
      if (result.placed) {
        item.owningThreadId = result.threadId;
        item.executionLease = { hostInstanceId: result.hostInstanceId, refineryEpoch: result.refineryEpoch } as never;
        item.lastCompletedTask = { taskId: result.threadId, category: action.replace("dispatch_", "") } as never;
      }
      await settle();
      return result;
    },
    close() { for (const machine of machines.values()) machine.close(); },
  };
}
export type FleetMachines = ReturnType<typeof createFleetMachines>;

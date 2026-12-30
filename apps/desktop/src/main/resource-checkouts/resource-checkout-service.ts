import { executeResourceCheckout, recoverResourceCheckout } from "@pwragent/owner-core/resource-checkout-executor";
import { createPwrSuiteLabCheckoutAdapter, type ApprovedLabCheckout } from "./pwrsuitelab-checkout-adapter";
import { isEnvironmentGroupGone } from "./checkout-machine-evidence";
import { createHash, randomUUID } from "node:crypto";
import {
  CheckoutDefinitionConflictError, CheckoutRevisionConflictError, ResourceCheckoutAuthority, MAX_CHECKOUT_HOLD_MS, rejectCheckout, type CheckoutStatus, type CheckoutToken,
  type FactoryCpuRequest, type FactoryCpuStatus,
} from "@pwragent/owner-core/resource-checkout-authority";
import type {
  CheckoutActor, CheckoutDefinition, CheckoutDomainRecord, CheckoutStore,
} from "@pwragent/owner-core/resource-checkout-storage";
import {
  RESOURCE_CHECKOUTS_CONTRACT_VERSION, RESOURCE_USAGE_BUCKET_MS, RESOURCE_USAGE_WINDOW_MS, type ResourceAuthority, type ResourceCheckoutActionResult,
  type ResourceCheckoutsSnapshot, type ResourceViewer, type ResourceAdvertisement, type ResourceCheckoutActionRequest,
  type ResourceHolder, type ResourceOwnershipConflict, type ResourceThreadRef,
} from "@pwragent/shared/contracts/resource-checkouts";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { canonicalKey, parseCheckoutAction, parseCheckoutToken, object, text } from "./checkout-input";
import { FACTORY_CPU_MACHINE_ID, MAX_EXTERNAL_DOMAINS, type ExternalBinding, type FactoryCpuBinding } from "./checkout-configuration";
import { labelResourceThreads, projectCheckoutDomain, UNEXPLAINED_OWNERSHIP_CONFLICT } from "./checkout-projection";
import { misboundAuthorityConflict, OWNERSHIP_CONFLICTS } from "./checkout-ownership";
import type { MachineCpuBudgetPublisher } from "./machine-cpu-budget-file";
import { ResourceUsageRecorder } from "./checkout-usage-history";
import { CheckoutEndReports, MachineLoadHistory, type CheckoutUsageReport, type CpuTimes } from "./checkout-usage-report";
import { CheckoutPeerCatalog, catalogPage, type CheckoutPeers, type CheckoutView as ExternalView, type CheckoutRoute } from "./checkout-peer-catalog";

export const CHECKOUT_FEDERATION_METHOD = "resourceCheckouts.authority.v2";
const FACTORY_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REFRESH_MS = 2_000;

type Store = CheckoutStore & { close(): void };

type Options = {
  viewer: ResourceViewer;
  machineStore?: Store;
  /** Why no machine store was passed, for the operator. */
  machineUnresolved?: ResourceOwnershipConflict;
  /**
   * Opens the machine store under this machine's identity. `adopted` is true
   * only when this call took the store over from another identity; another
   * profile on the root may already have done that.
   */
  adoptMachineStore?: () => { store: Store; adopted: boolean };
  machineCpuCount?: number;
  /** An isolated development root cannot speak for the machine pool. */
  primaryMachinePool?: boolean;
  externalStore?: Store;
  readBindings?: () => ExternalBinding[];
  openExternalStore?: () => Store;
  /** Why no Federation store was passed, for the operator. */
  externalUnresolved?: ResourceOwnershipConflict;
  bindings: ExternalBinding[];
  factoryCpuBindings?: ReadonlyMap<string, FactoryCpuBinding>;
  checkoutPeers?: (known: Iterable<string>) => CheckoutPeers;
  peerConnected?: (instanceId: string) => boolean;
  allowAgentDrafts?: boolean;
  approvedLabCheckouts?: ReadonlyMap<string, ApprovedLabCheckout>;
  bootId?: string;
  readMachineAdvertisements?: () => ResourceAdvertisement[];
  requestPeer: <T>(instanceId: string, request: unknown) => Promise<T>;
  requestFactoryCpu?: (instanceId: string, request: FactoryCpuRequest) => Promise<FactoryCpuStatus | null>;
  /**
   * A thread's current title, when this instance can name it: its own
   * threads, and peers' threads it has seen. Holders are stored with the
   * title they had when they asked, so a rename shows on the next read.
   */
  threadTitle?: (thread: ResourceThreadRef) => string | undefined;
  /** Settings → Federation → Resource checkouts, read on every observation. */
  agentToolsEnabled?: () => boolean;
  /** Publishes active local machine CPU grants so child commands can honor them. */
  machineCpuBudgetPublisher?: MachineCpuBudgetPublisher;
  /** Machine-wide CPU counters for checkout usage reports; defaults to `os.cpus()`. */
  readCpuTimes?: () => CpuTimes;
  warn: (error: unknown) => void;
  now?: () => number;
};

type CheckoutDelegation = Extract<ResourceCheckoutActionRequest, { kind: "delegate_execution" }>;
type OwnershipAction = Extract<ResourceCheckoutActionRequest, { kind: "resolve_ownership" }>;

export class DesktopResourceCheckoutService {
  private readonly now: () => number;
  private machine?: ResourceCheckoutAuthority;
  private machineStore?: Store;
  private readonly machineDefinition: CheckoutDefinition;
  private external?: ResourceCheckoutAuthority;
  private externalStore?: Store;
  private readonly hosted = new Set<string>();
  private readonly publishing = new Set<string>();
  /** Hosted definitions whose saved record conflicts with the configuration. */
  private readonly changedDefinitions = new Set<string>();
  private readonly operator: CheckoutActor;
  private readonly listeners = new Set<(revision: number) => void>();
  private readonly usage = new ResourceUsageRecorder();
  private readonly machineLoad: MachineLoadHistory;
  private readonly endReports: CheckoutEndReports;
  private readonly catalog: CheckoutPeerCatalog;
  private catalogGeneration = randomUUID();
  private readonly localBindings: Map<string, ExternalBinding>;
  private readonly legacyClientBindings: ExternalBinding[];
  private readonly publications: ExternalBinding[] = [];
  private readonly threadsWithCheckouts = new Set<string>();
  private readonly timer: NodeJS.Timeout;
  private readonly shutdown = new AbortController();
  private readonly providerWorkInFlight = new Map<string, string>();
  private readonly providerJobs = new Map<Promise<unknown>, () => void>();
  private readonly admittedJobs = new Map<string, {
    check(): void;
    stop(): void;
    markRecovery(): void;
    settled: Promise<void>;
  }>();
  private revision = 0;
  private fingerprint = "";
  private refreshPending?: Promise<void>;
  private nextRefresh?: "all" | "new_connections";
  private refreshingAll = false;
  private closed = false;
  private closing?: Promise<void>;
  private machineConflict = false;
  /** The adopted machine store came from another identity in this process. */
  private machineAdopted = false;
  private machineConflictExplanation: ResourceOwnershipConflict = UNEXPLAINED_OWNERSHIP_CONFLICT;
  /** The setting read failed last time; warn once per failure streak. */
  private agentToolsReadFailing = false;
  private peerRosterReadFailing = false;
  private lastAdvertisementScan = -Infinity;
  private localAdvertisements: ResourceAdvertisement[] = [];

  constructor(private readonly options: Options) {
    const { viewer, machineStore, externalStore, bindings } = options;
    const initialWallClock = Date.now();
    const initialMonotonicClock = performance.now();
    this.now = options.now ?? (() => Math.floor(Math.max(Date.now(), initialWallClock + performance.now() - initialMonotonicClock)));
    this.catalog = new CheckoutPeerCatalog((known) => this.readPeerRoster(known), options.requestPeer, this.now);
    // Legacy copies on clients are readable but cannot publish or supply a destination.
    this.localBindings = new Map(bindings.filter((b) => b.authorityInstanceId === viewer.instanceId)
      .map((b) => [b.definition.resourceId, b]));
    this.legacyClientBindings = bindings.filter((b) => b.authorityInstanceId !== viewer.instanceId);
    this.operator = this.operatorFor(viewer.instanceId);
    this.machineLoad = new MachineLoadHistory(options.readCpuTimes);
    // Only this process can hand a report to its own threads.
    this.endReports = new CheckoutEndReports(this.machineLoad, ({ actor: { holder } }) => holder.kind === "thread"
      && holder.thread.instanceId === viewer.instanceId);
    const machineKey = `machine:${viewer.machineId ?? "unresolved"}:cpu`;
    this.machineDefinition = {
      resourceId: machineKey, canonicalKey: machineKey, displayName: "This machine", kindLabel: "Machine compute",
      scope: "machine", capacity: Math.max(1, options.machineCpuCount ?? 1), counted: true, authorityId: machineKey, epoch: 1,
      maxHoldMs: MAX_CHECKOUT_HOLD_MS, publication: "published", revision: 2, updatedAt: this.now(),
    };
    this.machineStore = machineStore;
    if (machineStore) {
      try {
        this.machine = new ResourceCheckoutAuthority(machineStore, this.now, randomUUID);
        this.machine.ensure(this.machineDefinition, { machineCpuPool: true });
        if (options.bootId) this.machine.reconcilePriorMachineBoot(machineKey, options.bootId);
      } catch (error) {
        this.machineConflict = true;
        this.machineConflictExplanation = error instanceof CheckoutDefinitionConflictError
          ? OWNERSHIP_CONFLICTS.machineDefinitionChanged
          : OWNERSHIP_CONFLICTS.machineStoreUnavailable;
        options.warn(error);
      }
    } else {
      this.machineConflict = true;
      this.machineConflictExplanation = options.machineUnresolved ?? OWNERSHIP_CONFLICTS.machineStoreUnavailable;
    }
    this.externalStore = externalStore;
    if (externalStore) {
      this.external = new ResourceCheckoutAuthority(externalStore, this.now, randomUUID);
      for (const binding of bindings) {
        if (!this.isLocalAuthority(binding)) continue;
        try {
          this.external.ensure(binding.definition);
          this.hosted.add(binding.definition.resourceId);
          this.publications.push(binding);
        } catch (error) {
          if (error instanceof CheckoutDefinitionConflictError) this.changedDefinitions.add(binding.definition.resourceId);
          options.warn(error);
        }
      }
    }
    this.timer = setInterval(() => {
      for (const job of this.admittedJobs.values()) job.check();
      this.poll();
      void this.refreshPeers();
    }, REFRESH_MS);
    this.timer.unref();
  }

  private isLocalAuthority(binding: Pick<ExternalBinding, "authorityInstanceId" | "authorityMachineId">): boolean {
    return binding.authorityInstanceId === this.options.viewer.instanceId
      && binding.authorityMachineId === this.options.viewer.machineId;
  }

  /**
   * A binding that names this instance as owner on another machine. It is
   * not a peer: asking "ourselves" over Federation would fail as an unknown
   * outcome instead of a definite refusal.
   */
  private isMisbound(binding: ExternalBinding): boolean {
    return binding.authorityInstanceId === this.options.viewer.instanceId && !this.isLocalAuthority(binding);
  }

  private operatorFor(instanceId: string): CheckoutActor {
    return {
      key: JSON.stringify([instanceId, "operator"]),
      holder: { kind: "operator", label: instanceId === this.options.viewer.instanceId ? "Operator" : "Federation operator" },
      manage: instanceId === this.options.viewer.instanceId,
    };
  }

  threadActor(backend: AppServerBackendKind, threadId: string): CheckoutActor {
    const { instanceId, instanceLabel, profile } = this.options.viewer;
    return {
      key: JSON.stringify([instanceId, backend, threadId]),
      // Other profiles and peers read this holder as stored, so it carries
      // the title and owner they cannot look up themselves.
      holder: { kind: "thread", thread: {
        backend, threadId, title: this.threadTitle({ backend, threadId, instanceId }, "Agent thread"),
        instanceId, instanceLabel: `${instanceLabel} · ${profile}`,
      } },
      manage: this.options.allowAgentDrafts === true,
    };
  }

  /**
   * Reports for this thread's grants on this machine's CPU pool that ended
   * and have not been delivered: how each ended and the machine's load while
   * it was held. `consume` marks them delivered. The extra observation runs
   * only when the thread has a grant whose end it could notice.
   */
  takeCheckoutReports(actor: CheckoutActor, consume = true): CheckoutUsageReport[] {
    if (this.endReports.tracks(actor.key)) this.poll();
    return this.endReports.take(actor.key, consume);
  }

  localMachineResourceId(): string {
    return this.machineDefinition.resourceId;
  }

  /** Read one physical ledger. Unlike records(), this never reconciles a
   * deadline, promotes a queued request or writes a receipt. Factory holds
   * already consume units here. Neither authority's access is delegated. */
  placementCpu() {
    if (this.closing || this.closed || this.machineConflict || !this.options.viewer.machineId
      || !this.options.primaryMachinePool || !this.options.agentToolsEnabled?.()) return;
    const key = this.localMachineResourceId();
    const record = this.machineStore?.read(key);
    if (!record) return;
    const { definition, grants, queue } = record;
    if (definition.authorityId !== key || definition.canonicalKey !== key || definition.epoch !== this.machineDefinition.epoch
      || definition.scope !== "machine" || !definition.counted || definition.publication !== "published") return;
    const now = this.now();
    if (grants.some(grant => grant.state === "recovery_required" || grant.deadlineAt <= now)) return;
    return {
      capacity: definition.capacity,
      granted: grants.reduce((sum, grant) => sum + grant.units, 0),
      queued: queue.length,
    };
  }

  factoryCpuResource(machineId: string): string | undefined {
    if (this.closing || this.closed || !FACTORY_CPU_MACHINE_ID.test(machineId)) return undefined;
    if (machineId === this.options.viewer.machineId) {
      return this.machine && !this.machineConflict ? this.localMachineResourceId() : undefined;
    }
    return this.factoryCpuRoute(machineId) ? `machine:${machineId}:cpu` : undefined;
  }

  private factoryCpuRoute(machineId: string): FactoryCpuBinding | undefined {
    const binding = this.options.factoryCpuBindings?.get(machineId);
    return binding && binding.authorityInstanceId !== this.options.viewer.instanceId
      && binding.allowedInstances.has(this.options.viewer.instanceId) ? binding : undefined;
  }

  async factoryCpu(request: FactoryCpuRequest): Promise<FactoryCpuStatus | null> {
    const machineId = /^machine:([^:]+):cpu$/.exec(request.resourceId)?.[1];
    if (!machineId || !FACTORY_CPU_MACHINE_ID.test(machineId) || this.closing || this.closed) {
      throw new Error("Factory machine capacity is unavailable.");
    }
    if (machineId === this.options.viewer.machineId) {
      return this.performLocalFactoryCpu(this.options.viewer.instanceId, request);
    }
    const binding = this.factoryCpuRoute(machineId);
    if (!binding || !this.options.requestFactoryCpu) throw new Error("Factory machine capacity is unavailable.");
    return this.options.requestFactoryCpu(binding.authorityInstanceId, request);
  }

  receiveFactoryCpu(gatewayInstanceId: string, value: unknown): FactoryCpuStatus | null {
    const request = object(value);
    const { action, requestId, resourceId } = request;
    if ((action !== "reserve" && action !== "status" && action !== "release") || Object.keys(request).length !== 3
        || typeof requestId !== "string" || !FACTORY_REQUEST_ID.test(requestId) || resourceId !== this.localMachineResourceId()) {
      throw new Error("Invalid Factory CPU request.");
    }
    const binding = this.options.factoryCpuBindings?.get(this.options.viewer.machineId ?? "");
    if (!binding || !this.isLocalAuthority(binding) || !binding.allowedInstances.has(gatewayInstanceId)) {
      throw new Error("This gateway is not approved for Factory machine capacity.");
    }
    return this.performLocalFactoryCpu(gatewayInstanceId, { action, requestId, resourceId });
  }

  private performLocalFactoryCpu(gatewayInstanceId: string, request: FactoryCpuRequest): FactoryCpuStatus | null {
    if (this.closing || this.closed || !this.machine || this.machineConflict || request.resourceId !== this.localMachineResourceId()) {
      throw new Error("Factory machine capacity is unavailable.");
    }
    return this.machine.factoryCpu(gatewayInstanceId, request);
  }

  isCountedResource(resourceId: string): boolean {
    const binding = this.localBindings.get(resourceId);
    if (binding) return binding.definition.counted;
    const remote = this.catalog.destination(resourceId);
    if (remote) return remote.counted;
    if (resourceId === this.machineDefinition.resourceId) return this.machineDefinition.counted;
    return this.machine?.records(resourceId)[0]?.definition.counted ?? false;
  }

  private threadTitle(thread: Omit<ResourceThreadRef, "title">, fallback: string): string {
    try {
      return this.options.threadTitle?.({ ...thread, title: fallback })?.trim() || fallback;
    } catch (error) {
      this.options.warn(error);
      return fallback;
    }
  }

  /** Every thread a view names, with the current title where this instance knows it. */
  private labelView(view: ExternalView): ExternalView {
    return { ...view, resource: labelResourceThreads(view.resource, (thread) => ({ ...thread, title: this.threadTitle(thread, thread.title) })) };
  }

  private authorityView(definition: CheckoutDefinition, kind: ResourceAuthority["kind"], status: ResourceAuthority["status"]): ResourceAuthority {
    return {
      authorityId: definition.authorityId, kind, status, epoch: definition.epoch,
      label: kind === "machine_broker" ? "Machine checkout authority" : "Federation checkout authority",
      endpointLabel: kind === "machine_broker" ? "Shared PwrAgent root" : "Configured Federation owner",
    };
  }

  private machineAdvertisements(): ResourceAdvertisement[] {
    if (this.now() - this.lastAdvertisementScan >= 10_000) {
      this.lastAdvertisementScan = this.now();
      try { this.localAdvertisements = this.options.readMachineAdvertisements?.() ?? []; }
      catch (error) { this.localAdvertisements = []; this.options.warn(error); }
    }
    return this.localAdvertisements;
  }

  private localMachineView(actor: CheckoutActor): ExternalView[] {
    const def = this.machineDefinition;
    try {
      if (!this.machine || this.machineConflict) {
        const authority = this.authorityView(def, "machine_broker", "unresolved");
        return [{ authority, resource: projectCheckoutDomain({
          definition: { ...def, publication: "pending_registration" }, generation: 0, grants: [], queue: [],
        }, actor, authority, false, this.machineConflictExplanation) }];
      }
      const authority = this.authorityView(def, "machine_broker", "reachable");
      return this.machine.records().filter(({ definition }) => definition.publication !== "pending_registration"
        || definition.draftOwnerInstanceId === this.options.viewer.instanceId).map((record) => {
        const resource = projectCheckoutDomain(record, actor, authority);
        if (record.definition.resourceId === def.resourceId) {
          const now = this.now();
          this.machineLoad.sample(now);
          this.endReports.observe(def.resourceId, record.definition.capacity, record.grants, now);
          resource.advertisements = [{
            instanceId: this.options.viewer.instanceId, instanceLabel: this.options.viewer.instanceLabel,
            profile: this.options.viewer.profile, isViewer: true, onViewerMachine: Boolean(this.options.viewer.machineId),
            freshness: "fresh", observedAt: def.updatedAt,
          }, ...this.machineAdvertisements()];
        }
        return { authority, resource };
      });
    } catch (error) {
      this.options.warn(error);
      const authority = this.authorityView(def, "machine_broker", "unreachable");
      return [{ authority, resource: projectCheckoutDomain({ definition: def, generation: 0, grants: [], queue: [] }, actor, authority) }];
    }
  }

  private externalView(binding: ExternalBinding, actor: CheckoutActor): ExternalView {
    const definition = binding.definition;
    const local = this.isLocalAuthority(binding);
    const saved = local && this.hosted.has(definition.resourceId)
      ? this.external?.records(definition.resourceId)[0]
      : undefined;
    const authority = this.authorityView(definition, "federation_coordinator", saved ? "reachable"
      : local || binding.authorityInstanceId === this.options.viewer.instanceId ? "unresolved" : "unreachable");
    const approved = this.options.approvedLabCheckouts?.get(definition.resourceId);
    const managed = !!saved && approved?.resourceId === definition.resourceId && approved.expiresAt > this.now();
    return {
      authority,
      resource: projectCheckoutDomain(
        saved ?? { definition, generation: 0, grants: [], queue: [] }, actor, authority, managed, this.bindingConflict(binding),
      ),
    };
  }

  /** Why a binding this instance should host is unresolved. */
  private bindingConflict(binding: ExternalBinding): ResourceOwnershipConflict {
    if (!this.isLocalAuthority(binding)) return misboundAuthorityConflict(binding.authorityMachineId);
    if (!this.external) return this.options.externalUnresolved ?? OWNERSHIP_CONFLICTS.federationStoreUnavailable;
    if (this.changedDefinitions.has(binding.definition.resourceId)) return OWNERSHIP_CONFLICTS.definitionChanged;
    return UNEXPLAINED_OWNERSHIP_CONFLICT;
  }

  private readView(actor: CheckoutActor, remotes: ReadonlyMap<string, CheckoutRoute>): ExternalView[] {
    const external: ExternalView[] = [];
    for (const binding of this.localBindings.values()) {
      try {
        external.push(this.externalView(binding, actor));
      } catch (error) {
        this.options.warn(error);
        const authority = this.authorityView(binding.definition, "federation_coordinator", "unreachable");
        external.push({ authority, resource: projectCheckoutDomain({
          definition: binding.definition, queue: [], grants: [], generation: 0,
        }, actor, authority) });
      }
    }
    for (const [id, { view }] of remotes) {
      if (!this.localBindings.has(id)) external.push(view);
    }
    if (actor === this.operator && this.legacyClientBindings.length) {
      // Preserve the old offline inspector for an enrolled, disconnected full peer. A copied
      // file never supplies an actionable route, and a connected owner replaces it entirely.
      const peers = this.readPeerRoster(this.legacyClientBindings.map((binding) => binding.authorityInstanceId));
      for (const binding of this.legacyClientBindings) {
        if (!this.localBindings.has(binding.definition.resourceId) && !remotes.has(binding.definition.resourceId)
          && peers.get(binding.authorityInstanceId) === "disconnected") {
          external.push(this.externalView(binding, actor));
        }
      }
    }
    const keys = new Set(external.map(({ resource }) => resource.canonicalKey));
    const local = this.localMachineView(actor).filter(({ resource }) => !keys.has(resource.canonicalKey));
    return [...local, ...external].map((view) => this.labelView(view));
  }

  read(): ResourceCheckoutsSnapshot {
    const { authorities, resources, registerGate, agentTools, observedAt } = this.observe();
    return {
      contractVersion: RESOURCE_CHECKOUTS_CONTRACT_VERSION, revision: this.revision, observedAt,
      viewer: this.options.viewer, authorities, registerGate, agentTools,
      resources: resources.map((resource) => {
        const usage = this.usage.history(resource.resourceId);
        if (!usage) return resource;
        // Like the rest of usage, outside the fingerprint: time passing
        // publishes no revision.
        const busy = resource.resourceId === this.machineDefinition.resourceId
          // The chart's bars: from the bucket a window before the current one.
          ? this.machineLoad.buckets(observedAt - RESOURCE_USAGE_WINDOW_MS + RESOURCE_USAGE_BUCKET_MS, observedAt, RESOURCE_USAGE_BUCKET_MS)
          : [];
        return { ...resource, usage: busy.length ? { ...usage, busy } : usage };
      }),
    };
  }

  /**
   * Usage history stays out of the fingerprint: its last point holds until
   * the snapshot's `observedAt`, so a reader extends it to now until the
   * next revision, which comes only when a held or waiting value changes.
   */
  private observe(): Pick<ResourceCheckoutsSnapshot, "authorities" | "resources" | "registerGate" | "agentTools" | "observedAt"> {
    const remoteRoutes = this.catalog.current();
    const views = this.readView(this.operator, remoteRoutes);
    const authorities = [...new Map(views.map(({ authority }) => [authority.authorityId, authority])).values()];
    const resources = views.map(({ resource }) => resource);
    const registerGate = this.machineConflict
      ? { allowed: false as const, reason: "ownership_unresolved" as const, detail: "The machine store is unresolved." }
      : { allowed: true as const };
    const agentTools = this.readAgentTools();
    const observedAt = this.now();
    this.usage.observe(resources, observedAt, remoteRoutes);
    const machineResource = resources.find((resource) => resource.resourceId === this.machineDefinition.resourceId);
    this.options.machineCpuBudgetPublisher?.sync(machineResource, observedAt);
    // The setting is in the fingerprint, so turning it on or off publishes a
    // revision on the next poll.
    const fingerprint = JSON.stringify([authorities, resources, registerGate, agentTools]);
    if (fingerprint !== this.fingerprint) {
      this.fingerprint = fingerprint;
      this.threadsWithCheckouts.clear();
      const rememberThread = (holder: ResourceHolder) => {
        if (holder.kind !== "thread") return;
        const { backend, threadId, instanceId } = holder.thread;
        if (instanceId === undefined || instanceId === this.options.viewer.instanceId) {
          this.threadsWithCheckouts.add(JSON.stringify([backend, threadId]));
        }
      };
      for (const resource of resources) {
        for (const { holder } of resource.allocations) rememberThread(holder);
        for (const { requester } of resource.queue) rememberThread(requester);
      }
      const revision = ++this.revision;
      for (const listener of this.listeners) listener(revision);
    }
    return { authorities, resources, registerGate, agentTools, observedAt };
  }

  private readAgentTools(): ResourceCheckoutsSnapshot["agentTools"] {
    try {
      const enabled = this.options.agentToolsEnabled?.() === true;
      this.agentToolsReadFailing = false;
      return enabled ? "enabled" : "disabled";
    } catch (error) {
      if (!this.agentToolsReadFailing) {
        this.agentToolsReadFailing = true;
        this.options.warn(new Error("Couldn't read the resource checkouts setting; showing agent checkouts as off.", { cause: error }));
      }
      return "disabled";
    }
  }

  /** Discovery hint from the last owner poll. Mutations still check ownership at the authority. */
  hasAgentCheckoutToCleanUp(backend: AppServerBackendKind, threadId: string): boolean {
    return this.threadsWithCheckouts.has(JSON.stringify([backend, threadId]));
  }

  subscribe(listener: (revision: number) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private poll(): void {
    if (!this.closing && !this.closed) this.observe();
  }

  refreshPeers(change?: { instanceId: string; connected: boolean }): Promise<void> {
    if (this.closing || this.closed) return Promise.resolve();
    if (change) {
      if (!change.connected) this.catalog.connectionLost(change.instanceId);
      this.nextRefresh ??= "new_connections";
    } else if (!this.refreshingAll) {
      this.nextRefresh = "all";
    }
    // A directory replacement can notify once per peer. Share one bounded reader pool
    // and retain changes that arrive while its previous session requests are finishing.
    return this.refreshPending ??= Promise.resolve().then(async () => {
      try {
        while (this.nextRefresh && !this.closing) {
          const scope = this.nextRefresh;
          this.nextRefresh = undefined;
          this.refreshingAll = scope === "all";
          await this.catalog.refresh(undefined, scope);
          this.poll();
        }
      } finally {
        this.refreshingAll = false;
        this.refreshPending = undefined;
      }
    });
  }

  private readPeerRoster(known: Iterable<string>): CheckoutPeers {
    try {
      const peers = this.options.checkoutPeers?.(known) ?? new Map();
      this.peerRosterReadFailing = false;
      return peers;
    } catch (error) {
      if (!this.peerRosterReadFailing) this.options.warn(error);
      this.peerRosterReadFailing = true;
      return new Map();
    }
  }

  private peerConnected(id: string): boolean {
    return this.options.peerConnected?.(id) ?? this.readPeerRoster([id]).get(id) === "connected";
  }

  private subject(actor: CheckoutActor): { backend: AppServerBackendKind; threadId: string } | undefined {
    return actor.holder.kind === "thread" ? { backend: actor.holder.thread.backend, threadId: actor.holder.thread.threadId } : undefined;
  }

  async discover(actor: CheckoutActor): Promise<ExternalView[]> {
    return this.readView(actor, await this.catalog.refresh(this.subject(actor)));
  }

  async status(actor: CheckoutActor, resourceId: string, key: string): Promise<CheckoutStatus | undefined> {
    const binding = this.localBindings.get(resourceId);
    const remote = !binding && this.catalog.destination(resourceId);
    if (remote) {
      if (!this.peerConnected(remote.owner)) return undefined;
      const response = await this.catalog.request<CheckoutStatus | null>(remote.owner, {
        operation: "status", resourceId, key, epoch: remote.epoch, subject: this.subject(actor),
      });
      return this.peerConnected(remote.owner) ? response ?? undefined : undefined;
    }
    if (binding) return this.hosted.has(resourceId) ? this.external?.status(actor, key, resourceId) : undefined;
    if (this.machineConflict) return undefined;
    const result = this.machine?.status(actor, key, resourceId);
    if (result?.state === "granted") this.poll();
    return result;
  }

  /**
   * Local control plane only. The operator's file authorizes exactly the named
   * definition. Never merge tool input or unpublished draft text into it.
   */
  async publishDefinition(resourceId: string, revision: number, signal?: AbortSignal): Promise<ResourceCheckoutActionResult> {
    let binding = this.publicationBinding(resourceId, revision);
    if ("outcome" in binding) return binding;
    let claimed: boolean;
    if (this.hosted.has(resourceId)) {
      claimed = this.catalog.hasClaim(resourceId);
    } else {
      if (this.publishing.has(resourceId)) return rejectCheckout("conflict", "Publication is already in progress. Retry this revision.");
      this.publishing.add(resourceId);
      try {
        const hasClaim = await this.catalog.probePublication(resourceId);
        // The operator or the peer roster may have changed during Federation I/O.
        binding = this.publicationBinding(resourceId, revision);
        if ("outcome" in binding) return binding;
        claimed = hasClaim();
      } catch (error) {
        this.options.warn(error);
        return rejectCheckout("authority_unreachable", "Could not verify every connected checkout owner. Check peer connections and retry publication.");
      } finally {
        this.publishing.delete(resourceId);
      }
    }
    signal?.throwIfAborted();
    if (this.peerRosterReadFailing) return rejectCheckout("authority_unreachable", "Check the Federation peer roster and retry publication.");
    if (claimed) return rejectCheckout("conflict", "Another Federation owner advertises this key. Resolve ownership first.");
    return this.installPublication(binding);
  }

  private publicationBinding(resourceId: string, revision: number): ExternalBinding | ReturnType<typeof rejectCheckout> {
    if (this.closing || this.closed) return rejectCheckout("authority_unreachable", "The checkout authority is shutting down.");
    if (this.options.agentToolsEnabled && !this.options.agentToolsEnabled()) {
      return rejectCheckout("not_authorized", "Enable Federation resources on this owner to publish.");
    }
    const { readBindings } = this.options;
    if (!readBindings) return rejectCheckout("not_applicable", "This host cannot read operator checkout bindings.");
    let binding: ExternalBinding | undefined;
    try {
      binding = readBindings().find((entry) => entry.definition.resourceId === resourceId);
    } catch (error) {
      this.options.warn(error);
      const reason = error instanceof SyntaxError ? "Invalid JSON." : error instanceof Error && !("code" in error)
        ? error.message : "Check file permissions.";
      return rejectCheckout("policy", `Correct resource-checkout-authorities.json and retry. ${reason}`);
    }
    if (!binding) {
      return rejectCheckout("not_authorized", "Ask the operator to add this key to domains in resource-checkout-authorities.json on the owner. "
        + "Include canonicalKey, displayName, kindLabel, authorityInstanceId, authorityMachineId, epoch, revision, updatedAt, capacity and maxHoldMs.");
    }
    if (!this.isLocalAuthority(binding)) return rejectCheckout("not_authorized", "Run publication on the configured authority instance and machine.");
    if (binding.definition.revision !== revision) return rejectCheckout("conflict", "Check the saved definition revision and retry with that revision.");
    if (!this.localBindings.has(resourceId) && this.localBindings.size >= MAX_EXTERNAL_DOMAINS) {
      return rejectCheckout("policy", "The running owner has reached its checkout domain limit.");
    }
    return binding;
  }

  private installPublication(binding: ExternalBinding): ResourceCheckoutActionResult {
    const { resourceId, revision } = binding.definition;
    if (!this.external) {
      const { openExternalStore } = this.options;
      if (!openExternalStore) return rejectCheckout("ownership_unresolved", "Verify this owner's machine ID and host evidence before publishing.");
      try {
        this.externalStore = openExternalStore();
        this.external = new ResourceCheckoutAuthority(this.externalStore, this.now, randomUUID);
      } catch (error) {
        this.options.warn(error);
        return rejectCheckout("ownership_unresolved", "Cannot open the Federation store. Verify its machine identity and access in the owner log.");
      }
    }
    try {
      this.external.ensure(binding.definition, { livePublication: true });
    } catch (error) {
      if (error instanceof CheckoutDefinitionConflictError) {
        return rejectCheckout("ownership_unresolved", "Restore the saved authority, epoch and capacity. Only the operator can resolve ownership changes in Resources.");
      }
      if (error instanceof CheckoutRevisionConflictError) return rejectCheckout("conflict", error.message);
      this.options.warn(error);
      return rejectCheckout("authority_unreachable", "Check the owner log and retry publication with the same revision.");
    }
    const previous = this.localBindings.get(resourceId);
    if (!this.hosted.has(resourceId) || previous?.definition.revision !== revision) {
      this.localBindings.set(resourceId, binding);
      this.changedDefinitions.delete(resourceId);
      this.hosted.add(resourceId);
      const index = this.publications.findIndex((entry) => entry.definition.resourceId === resourceId);
      if (index < 0) this.publications.push(binding);
      else this.publications[index] = binding;
      this.catalogGeneration = randomUUID();
      this.poll();
    }
    return { outcome: "accepted", revision, message: `Published ${resourceId}. Use resource_checkout_discover to check availability.` };
  }

  async perform(value: unknown, actor = this.operator, handoff = false): Promise<ResourceCheckoutActionResult> {
    let remoteAction = false;
    let action;
    try {
      action = parseCheckoutAction(value);
    } catch (error) {
      return rejectCheckout("policy", error instanceof Error ? error.message : "Invalid checkout action.");
    }
    try {
      if (action.kind === "delegate_execution" && !handoff) return rejectCheckout("not_authorized", "Use the authorized checkout handoff route.");
      if (this.closing || this.closed) return rejectCheckout("authority_unreachable", "The checkout authority is shutting down.");
      if (action.kind === "resolve_ownership") return this.resolveOwnership(actor, action);
      if (action.kind === "register_definition") {
        if (!this.machine || this.machineConflict) return rejectCheckout("ownership_unresolved", "Machine ownership is unresolved.");
        const { draft } = action;
        if (this.localBindings.has(draft.canonicalKey) || this.catalog.destination(draft.canonicalKey)) {
          return rejectCheckout("conflict", "This canonical key has a configured Federation authority.");
        }
        const owner = this.options.viewer.instanceId;
        const resourceId = "draft:" + createHash("sha256").update(JSON.stringify([owner, draft.canonicalKey])).digest("hex");
        return this.machine.perform(actor, action, { draft: {
          ...this.machineDefinition, resourceId, canonicalKey: draft.canonicalKey, draftOwnerInstanceId: owner,
          displayName: draft.displayName, kindLabel: draft.kindLabel, scope: draft.allocationScope,
          counted: draft.sharing.mode === "counted", capacity: draft.sharing.mode === "counted" ? draft.sharing.capacity : 1,
          publication: "pending_registration", updatedAt: this.now(),
          ...(draft.instructionsSource ? { instructions: {
            revision: 1, title: "Draft operating instructions", source: "pwragent", sourceLabel: "Local draft",
            excerpt: draft.instructionsSource, updatedAt: this.now(),
          } } : {}),
        } });
      }
      const binding = this.localBindings.get(action.resourceId);
      const remote = !binding && this.catalog.destination(action.resourceId);
      const executor = action.kind === "delegate_execution"
        ? this.checkoutExecutor(action.executor, !!binding || !!remote)
        : undefined;
      if (action.kind === "delegate_execution" && !executor) {
        return rejectCheckout("not_authorized", "The executor must belong to an authorized instance.");
      }
      if (binding) {
        if (this.isMisbound(binding)) return rejectCheckout("ownership_unresolved", misboundAuthorityConflict(binding.authorityMachineId).reason);
        if (!this.hosted.has(action.resourceId)) return rejectCheckout("ownership_unresolved", "The configured authority could not confirm this definition.");
        return this.performWithExecutor(this.external!, actor, action, executor);
      }
      if (remote) {
        if (!this.peerConnected(remote.owner) || !remote.reachable) {
          return rejectCheckout("authority_unreachable", "The Federation authority is unreachable.");
        }
        remoteAction = true;
        return await this.catalog.request(remote.owner, {
          operation: "perform", resourceId: action.resourceId, action, epoch: remote.epoch, subject: this.subject(actor),
        });
      }
      if (!this.machine || this.machineConflict) return rejectCheckout("ownership_unresolved", "Machine ownership is unresolved.");
      if (action.kind === "delegate_execution") return this.performWithExecutor(this.machine, actor, action, executor);
      const result = this.machine.perform(actor, action, {
        draftOwnerInstanceId: this.options.viewer.instanceId,
        proveFenced: (job) => action.resourceId === this.machineDefinition.resourceId
          && !!job.machineBootId && job.machineBootId === this.options.bootId
          && job.processGroupId !== undefined && isEnvironmentGroupGone(job.processGroupId),
      });
      if (action.kind === "release" && result.outcome === "accepted") this.endReports.markReleased(action.allocationId);
      return result;
    } catch (error) {
      this.options.warn(error);
      return { outcome: "unknown", message: "The authority did not confirm the outcome. Check status or retry with the same key." };
    } finally {
      // Remote snapshots converge on the normal poll. Deliver the owner’s receipt immediately.
      if (!remoteAction) this.poll();
    }
  }

  async executeLabCheckout(
    actor: CheckoutActor, token: CheckoutToken, cost: number | "recover", signal = this.shutdown.signal,
  ): Promise<"rejected" | "released" | "recovery_required" | { outcome: "started" | "recovering"; jobId: string }> {
    if (this.closing || this.closed || signal.aborted) return "rejected";
    const binding = this.localBindings.get(token.resourceId);
    if (!binding) {
      const remote = this.catalog.destination(token.resourceId);
      if (!remote || remote.epoch !== token.epoch || !this.peerConnected(remote.owner)) return "rejected";
      return await this.catalog.request(remote.owner, {
        operation: "lab_execution", resourceId: token.resourceId, epoch: token.epoch, token, cost, subject: this.subject(actor),
      });
    }
    if (!this.isLocalAuthority(binding) || binding.definition.epoch !== token.epoch) return "rejected";
    const approved = this.options.approvedLabCheckouts?.get(token.resourceId);
    if (approved?.resourceId !== token.resourceId || !this.external || !this.hosted.has(token.resourceId)) return "rejected";
    const authority = this.external;
    const adapter = createPwrSuiteLabCheckoutAdapter(approved, this.now);
    const key = JSON.stringify([token.resourceId, token.allocationId, token.epoch, token.generation]);
    if (cost === "recover") {
      const job = authority.providerJob(actor, token);
      if (!job?.provider || job.executor !== adapter.id || job.provider.adapterScope !== adapter.scope) return "rejected";
      if (!this.providerWorkInFlight.has(key)) {
        this.providerWorkInFlight.set(key, job.id);
        const work = recoverResourceCheckout({ actor, authority, token, adapter }).catch(this.options.warn);
        this.providerJobs.set(work, () => { authority.markJobRecovery(token, job.id); });
        void work.then(() => {
          this.providerJobs.delete(work);
          this.providerWorkInFlight.delete(key);
        });
      }
      return { outcome: "recovering", jobId: job.id };
    }
    const jobId = randomUUID();
    const started = Promise.withResolvers<{ outcome: "started"; jobId: string }>();
    const work = executeResourceCheckout({
      actor, token, authority, adapter, policy: approved.policy, jobId,
      costMinorUnits: cost, signal: this.shutdown.signal,
      onBound: () => {
        this.providerWorkInFlight.set(key, jobId);
        started.resolve({ outcome: "started", jobId });
      },
    }).catch((error) => {
      this.options.warn(error);
      return "recovery_required" as const;
    });
    this.providerJobs.set(work, () => { authority.markJobRecovery(token, jobId); });
    void work.then(() => {
      this.providerJobs.delete(work);
      if (this.providerWorkInFlight.get(key) === jobId) this.providerWorkInFlight.delete(key);
    });
    return await Promise.race([started.promise, work]);
  }

  handoffInstanceId(): string {
    return this.options.viewer.instanceId;
  }

  /**
   * Apply the operator's fix for an unresolved authority. Each resolution is
   * recorded under its request key in the store it changes, so a retry after
   * success returns the same result.
   */
  private resolveOwnership(actor: CheckoutActor, action: OwnershipAction): ResourceCheckoutActionResult {
    if (!actor.manage || actor.holder.kind !== "operator") {
      return rejectCheckout("not_authorized", "Only this instance's operator can resolve ownership.");
    }
    const binding = this.localBindings.get(action.resourceId);
    if (binding) {
      const id = binding.definition.resourceId;
      if (!this.isLocalAuthority(binding) || !this.external) return rejectCheckout("not_applicable", this.bindingConflict(binding).remedy);
      if (!this.changedDefinitions.has(id)) return this.external.resolveOwnership(actor, action);
      if (action.resolution !== "accept_definition") return rejectCheckout("not_applicable", OWNERSHIP_CONFLICTS.definitionChanged.remedy);
      const result = this.external.resolveOwnership(actor, action, (record) => { record.definition = binding.definition; });
      if (result.outcome === "accepted") {
        this.changedDefinitions.delete(id);
        this.hosted.add(id);
        this.publications.push(binding);
        this.catalogGeneration = randomUUID();
      }
      return result;
    }
    if (action.resourceId !== this.machineDefinition.resourceId) {
      return rejectCheckout("not_applicable", "This resource has no ownership conflict.");
    }
    const offered = this.machineConflict ? this.machineConflictExplanation.resolution?.kind : undefined;
    if (!offered) {
      return this.machine && !this.machineConflict
        ? this.machine.resolveOwnership(actor, action)
        : rejectCheckout("not_applicable", this.machineConflictExplanation.remedy);
    }
    if (action.resolution !== offered) return rejectCheckout("not_applicable", this.machineConflictExplanation.remedy);
    if (offered === "accept_definition" && this.machine) {
      const result = this.machine.resolveOwnership(actor, action, (record) => this.acceptMachineDefinition(record));
      if (result.outcome === "accepted") this.machineResolved(this.machine);
      return result;
    }
    if (!this.machine) {
      const adopt = this.options.adoptMachineStore;
      if (!adopt) return rejectCheckout("not_applicable", this.machineConflictExplanation.remedy);
      let opened: { store: Store; adopted: boolean };
      try {
        opened = adopt();
      } catch (error) {
        this.options.warn(error);
        return rejectCheckout("not_applicable", OWNERSHIP_CONFLICTS.machineStoreUnavailable.remedy);
      }
      const machine = new ResourceCheckoutAuthority(opened.store, this.now, randomUUID);
      try {
        machine.ensure(this.machineDefinition, { machineCpuPool: true });
      } catch (error) {
        // A copied record is replaced below; anything else leaves nothing half bound.
        if (!(error instanceof CheckoutDefinitionConflictError)) {
          opened.store.close();
          this.options.warn(error);
          return rejectCheckout("not_applicable", OWNERSHIP_CONFLICTS.machineStoreUnavailable.remedy);
        }
      }
      this.machineStore = opened.store;
      this.machine = machine;
      this.machineAdopted = opened.adopted;
    }
    const adopted = this.machineAdopted;
    const result = this.machine.resolveOwnership(actor, action, (record, now) => {
      this.acceptMachineDefinition(record);
      // Holds and waiters copied from the other machine never held this one.
      // When another profile on this root adopted first, they are its own.
      if (!adopted) return;
      record.grants = [];
      record.queue = [];
      record.cleanupVerifiedAt = now;
    });
    if (result.outcome === "accepted") this.machineResolved(this.machine);
    return result;
  }

  /**
   * The first profile to initialize the counted pool set its capacity, and a
   * later CPU sample can't resize it under live reservations, so keep it.
   */
  private acceptMachineDefinition(record: CheckoutDomainRecord): void {
    const saved = record.definition;
    if (saved.counted) {
      record.definition = { ...this.machineDefinition, capacity: saved.capacity };
      return;
    }
    // A pre-release single-slot record: its holds took the whole machine.
    record.definition = this.machineDefinition;
    for (const hold of [...record.grants, ...record.queue]) hold.units = this.machineDefinition.capacity;
  }

  private machineResolved(machine: ResourceCheckoutAuthority): void {
    this.machineConflict = false;
    if (!this.options.bootId) return;
    try {
      // The constructor skipped this while the machine was unresolved.
      machine.reconcilePriorMachineBoot(this.machineDefinition.resourceId, this.options.bootId);
    } catch (error) {
      this.options.warn(error);
    }
  }

  private performWithExecutor(
    authority: ResourceCheckoutAuthority, actor: CheckoutActor, action: ResourceCheckoutActionRequest, executor?: CheckoutActor,
  ): ResourceCheckoutActionResult {
    const result = authority.perform(actor, action, { executor });
    if (action.kind === "delegate_execution" && result.outcome === "accepted"
      && (!executor || !authority.delegationIsCurrent(actor, action, executor))) {
      return rejectCheckout("stale_generation", "The recorded delegation no longer has an idle grant to route.");
    }
    return result;
  }

  private checkoutExecutor(
    executor: CheckoutDelegation["executor"],
    external: boolean,
  ): CheckoutActor | undefined {
    const { instanceId, backend, threadId } = executor;
    if (instanceId !== this.options.viewer.instanceId && !(external && this.peerConnected(instanceId))) return undefined;
    return this.peerActor(instanceId, { backend, threadId });
  }

  admitMachineJob(jobId: string, purpose: string, options: {
    thread?: { backend: AppServerBackendKind; threadId: string }; retainExistingGrant?: boolean;
  } = {}) {
    if (!this.machine || this.machineConflict || this.closing || this.closed) throw new Error("The machine checkout authority is unavailable.");
    const machine = this.machine;
    const actor: CheckoutActor = options.thread ? this.threadActor(options.thread.backend, options.thread.threadId) : {
      key: JSON.stringify([this.options.viewer.instanceId, "automation", jobId]),
      holder: { kind: "automation", label: purpose },
      manage: false,
    };
    const token = machine.admitLocalJob(this.machineDefinition.resourceId, actor, purpose, {
      id: jobId, machineBootId: this.options.bootId, executor: this.options.viewer.instanceLabel + " · " + this.options.viewer.profile,
    }, options.retainExistingGrant);
    if (!token) throw new Error("Machine capacity is reserved. Check Resources and retry when capacity is available.");
    this.poll();
    let cancelled = false;
    const completion = Promise.withResolvers<void>();
    const markRecovery = () => { machine.markJobRecovery(token, jobId); };
    return {
      watch: (stop: () => void): void => {
        const cancel = () => {
          if (cancelled) return;
          cancelled = true;
          stop();
        };
        const check = () => {
          try {
            if (!machine.jobMayRun(token, jobId)) cancel();
          } catch (error) {
            this.options.warn(error);
            cancel();
          }
        };
        this.admittedJobs.set(jobId, { check, stop: cancel, markRecovery, settled: completion.promise });
        check();
      },
      active: (processGroupId?: number): void => {
        try {
          if (!machine.activateJob(token, jobId, processGroupId)) this.admittedJobs.get(jobId)?.stop();
          this.poll();
        } catch (error) {
          this.options.warn(error);
          this.admittedJobs.get(jobId)?.stop();
        }
      },
      finish: (verified: boolean): void => {
        this.admittedJobs.delete(jobId);
        try {
          if (this.closed) return;
          if (verified) machine.finishJob(token, jobId);
          else markRecovery();
          if (!this.closing) this.poll();
        } catch (error) {
          this.options.warn(error);
        } finally {
          completion.resolve();
        }
      },
    };
  }

  receivePeer(sourceInstanceId: string, value: unknown): unknown {
    if (this.closing || this.closed) throw new Error("The checkout authority is shutting down.");
    if (!this.peerConnected(sourceInstanceId) || sourceInstanceId === this.options.viewer.instanceId) {
      throw new Error("Checkout access requires an authenticated full Federation member.");
    }
    const request = object(value);
    const actor = this.peerActor(sourceInstanceId, request.subject);
    if (request.operation === "catalog") {
      // Overlapping publishers must not both observe an empty catalog. An
      // ordinary reader still sees only committed definitions.
      let bindings = this.publications;
      if (request.publicationKey !== undefined) {
        const key = canonicalKey(request.publicationKey);
        if (this.publishing.has(key)) throw new Error("Another owner is publishing this resource. Retry discovery.");
        // Only callers that opt in can keep a partial answer out of their full catalog.
        if (request.claimOnly === true) {
          const binding = this.localBindings.get(key);
          bindings = binding && this.hosted.has(key) ? [binding] : [];
        }
      }
      return catalogPage(this.catalogGeneration, bindings, request.offset, binding => this.labelView(this.externalView(binding, actor)),
        request.subject === undefined && request.publicationKey === undefined && typeof request.ifRevision === "string"
          ? request.ifRevision : undefined);
    }
    const id = text(request.resourceId, "resource ID");
    const binding = this.localBindings.get(id);
    if (!binding || !this.isLocalAuthority(binding) || !this.hosted.has(id)) {
      throw new Error("This owner has no checkout authority available to the authenticated peer for that resource.");
    }
    if (request.epoch !== binding.definition.epoch) throw new Error("The configured authority epoch is stale.");
    if (request.operation === "read") return this.labelView(this.externalView(binding, actor));
    if (request.operation === "status") return this.external!.status(actor, text(request.key, "request key"), id) ?? null;
    if (request.operation === "lab_execution") {
      const token = parseCheckoutToken(request.token);
      if (token.resourceId !== id || token.epoch !== binding.definition.epoch
        || (request.cost !== "recover" && (typeof request.cost !== "number" || !Number.isSafeInteger(request.cost) || request.cost < 0))) {
        throw new Error("Invalid provider execution request.");
      }
      return this.executeLabCheckout(actor, token, request.cost);
    }
    if (request.operation !== "perform") throw new Error("Unknown checkout authority operation.");
    const action = parseCheckoutAction(request.action);
    if (action.kind === "resolve_ownership") return rejectCheckout("not_authorized", "Only the local operator can resolve ownership.");
    if (action.kind === "register_definition" || action.resourceId !== id) throw new Error("The action does not match the authority binding.");
    const executor = action.kind === "delegate_execution" ? this.checkoutExecutor(action.executor, true) : undefined;
    if (action.kind === "delegate_execution" && !executor) {
      return rejectCheckout("not_authorized", "The requested executor is outside this resource's authorized instances.");
    }
    const result = this.performWithExecutor(this.external!, actor, action, executor);
    this.poll();
    return result;
  }

  private peerActor(sourceInstanceId: string, subject: unknown): CheckoutActor {
    if (subject === undefined) return this.operatorFor(sourceInstanceId);
    const claims = object(subject);
    const backend = text(claims.backend, "backend");
    if (!isAppServerBackendKind(backend)) throw new Error("Invalid backend.");
    const threadId = text(claims.threadId, "thread ID");
    // The authenticated owner can delegate a subject on its own instance only.
    return {
      key: JSON.stringify([sourceInstanceId, backend, threadId]), manage: false,
      holder: { kind: "thread", thread: {
        backend, threadId, instanceId: sourceInstanceId,
        title: this.threadTitle({ backend, threadId, instanceId: sourceInstanceId }, "Federation agent thread"),
      } },
    };
  }

  close(graceMs = 2_000): Promise<void> {
    if (this.closing) return this.closing;
    const completion = Promise.withResolvers<void>();
    this.closing = completion.promise;
    void this.drainAndClose(graceMs).then(completion.resolve, completion.reject);
    return this.closing;
  }

  private async drainAndClose(graceMs: number): Promise<void> {
    this.shutdown.abort();
    clearInterval(this.timer);
    this.listeners.clear();
    const jobs = [...this.admittedJobs.values()];
    for (const job of jobs) {
      try { job.stop(); }
      catch (error) { this.options.warn(error); }
    }
    if ((this.admittedJobs.size || this.providerJobs.size) && graceMs > 0) {
      let deadline: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all([...jobs.map((job) => job.settled), ...this.providerJobs.keys()]),
        new Promise<void>((resolve) => { deadline = setTimeout(resolve, graceMs); }),
      ]);
      clearTimeout(deadline);
    }
    for (const job of this.admittedJobs.values()) {
      try { job.markRecovery(); }
      catch (error) { this.options.warn(error); }
    }
    this.admittedJobs.clear();
    for (const markRecovery of this.providerJobs.values()) {
      try { markRecovery(); }
      catch (error) { this.options.warn(error); }
    }
    this.providerJobs.clear();
    this.closed = true;
    this.options.machineCpuBudgetPublisher?.clear();
    this.machineStore?.close();
    this.externalStore?.close();
  }
}

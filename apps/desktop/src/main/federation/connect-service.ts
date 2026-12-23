import { createHash, randomUUID } from "node:crypto";
import type { Pin } from "@pwragent/federation/pwf3-crypto/index";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { generateFederationIdentityKeyPair } from "@pwragent/federation/federation-identity";
import { federationSocketPath, phoneOptions, type ConnectHostOptions } from "@pwragent/federation/pwf3-transport/connect-host";
import { selectableNewThreadBackends } from "@pwragent/shared/backend-selection";
import type {
  CloudflareSetupRequest, CloudflareSetupStatus, ConnectGatewayReadiness,
} from "@pwragent/shared/contracts/federation-cloudflare";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import {
  threadTodoCiDeploymentReviewRequest,
  type ThreadTodoMergeMethod,
} from "@pwragent/shared/contracts/thread-todos";
import { navigationQueryEventRequiresRefresh } from "@pwragent/shared/navigation-query-events";
import { getDesktopBackendRegistry } from "../app-server/backend-registry";
import { loadLocalNavigationQueryIndex } from "../app-server/navigation-query-source";
import { getMainLogger } from "../log";
import { getRuntimeLeaseManager } from "../runtime-lease-manager";
import { getThreadTodoService } from "../thread-todos/thread-todo-runtime";
import { ThreadTodoError } from "../thread-todos/thread-todo-service";
import { validateCloudflareBoundary } from "./cloudflare-security-validation";
import { pendingDnsCheck } from "./cloudflare-dns";
import { getCloudflareAccessSignIn } from "./cloudflare-access-sign-in";
import {
  getCloudflareSetupStorageVersion, loadCloudflareSetup, loadConnectRegistration, requireSecureStorage,
  saveConnectRegistration, type ConnectRegistration,
} from "./cloudflare-setup-storage";
import { boundedText } from "./connect-inventory";
import { PhonePairing } from "./connect-pairing";
import { connectCompatibilityDetail, connectGatewayReadiness, connectReadinessDetail } from "./connect-readiness";
import type { ForgeObservation } from "../pr-status/forge-read-service";
import { ConnectReads } from "./connect-reads";
import { getConnectOwner } from "./owner-access";
import { Pwf3IdentityKeyStore } from "./pwf3-identity-key-store";

const log = getMainLogger("pwragent:federation-connect");

/** Transient failures shown as "reconnecting" before the operator is told. */
const QUIET_RETRIES = 5;
const MAX_RETRY_MS = 60_000;
/** Between checks for a repair made outside PwrAgent, such as a token refreshed in Cloudflare. */
const REPAIR_CHECK_MS = 5 * 60_000;

type Status = NonNullable<CloudflareSetupStatus["connect"]>;
type Action = Extract<CloudflareSetupRequest, { action: `connect-${string}` }> | { action: "restore" };

/** Connect cannot use the gateway until someone repairs something, here or in Cloudflare. */
class SetupFailure extends Error {
  constructor(message: string, readonly readiness?: ConnectGatewayReadiness) { super(message); }
}

/** Only another build or a relaunch can repair this, so checking again is no use. */
class StorageFailure extends SetupFailure {}

/** Retried while linked; the readiness still tells the operator what is being waited on. */
class GatewayPending extends Error {
  constructor(readonly readiness: ConnectGatewayReadiness, options?: ErrorOptions) {
    super(connectReadinessDetail(readiness), options);
  }
}

const unready = (readiness: ConnectGatewayReadiness) => new SetupFailure(connectReadinessDetail(readiness), readiness);

/**
 * Whether a closed phone session shows a build mismatch: it authenticated as a
 * paired device, then broke protocol before the session role exchange. A
 * network drop closes as a disconnect and says nothing about versions.
 */
export function connectSessionShowsMismatch(session: Pick<Session, "peer" | "peerRole" | "closeCode">): boolean {
  return session.peer !== undefined && session.peerRole === undefined
    && session.closeCode === WireErrorCode.ERR_PROTOCOL_VIOLATION;
}

async function protectedGateway(record: ConnectRegistration | undefined, signal: AbortSignal, claim: () => void) {
  if (record && !record.gateway) throw unready({ kind: "legacy-link" });
  const version = getCloudflareSetupStorageVersion();
  const setup = await loadCloudflareSetup();
  signal.throwIfAborted();
  const readiness = connectGatewayReadiness(setup);
  // The classifier has proven these present; the guard restates it for the compiler.
  const { clientId, clientSecret } = setup?.verifier ?? {};
  if (readiness || !setup?.applicationId || !setup.applicationAud || !setup.teamDomain || !clientId || !clientSecret) {
    throw unready(readiness ?? { kind: "no-gateway" });
  }
  const { hostname, applicationId, applicationAud: audience, teamDomain: team, listenPort } = setup;
  if (pendingDnsCheck(setup)) throw new SetupFailure("Wait for DNS propagation before pairing an iPhone.");
  if (record && (record.hostname !== hostname || record.gateway?.applicationId !== applicationId
    || record.gateway.audience !== audience || record.gateway.team !== team)) {
    throw unready({ kind: "access-changed" });
  }
  const current = () => getConnectOwner().connectGateway(listenPort);
  const gateway = current();
  if (!gateway) throw new GatewayPending({ kind: "gateway-unavailable" });
  // Join the running listener's lease. A timer waiting for a listener must
  // neither take ownership of Federation nor persist a lease on every retry.
  claim();
  const endpoint = "https://" + hostname;
  // Check the exact phone route. A policy on the root alone is insufficient.
  const checks = await validateCloudflareBoundary({
    endpoint: endpoint + federationSocketPath, device: true, gate: "oauth", probes: gateway.securityProbes, signal,
    credentials: { accessClientId: clientId, accessClientSecret: clientSecret },
  });
  signal.throwIfAborted();
  if (checks.length !== 4 || !checks.every(check => check.passed)) {
    if (checks.length === 4 && checks.every(check => check.passed || check.transient)) {
      throw new GatewayPending({ kind: "edge-unavailable" });
    }
    // The saved date alone proves nothing: the token may have been refreshed
    // in Cloudflare. Blame the expiry only once the edge refused the token.
    if (checks.some(check => (check.id === "https-auth" || check.id === "wss-auth") && !check.passed && !check.transient)
      && Date.parse(setup.verifier.expiresAt) <= Date.now()) {
      throw unready({ kind: "validator-expired" });
    }
    const failed = checks.filter(check => !check.passed && !check.transient).map(check => check.label);
    throw unready({ kind: "access-checks", failed: failed.length ? failed : ["incomplete validation"] });
  }
  try {
    await getCloudflareAccessSignIn().probe(endpoint, signal);
  } catch (error) {
    signal.throwIfAborted();
    throw new GatewayPending({ kind: "sign-in-discovery" }, { cause: error });
  }
  signal.throwIfAborted();
  const active = () => getCloudflareSetupStorageVersion() === version && current() === gateway;
  if (!active()) throw new Error("Gateway changed during setup");
  return { gateway, active, hostname, policy: { applicationId, audience, team } };
}

class ManagedConnect {
  private state: Status = { linked: false, state: "off" };
  private readonly pairing = new PhonePairing();
  private registration?: ConnectRegistration;
  private routedInvite = false;
  private pins: Pin[] = [];
  private publicKey?: string;
  private refresh?: () => void;
  private controller?: AbortController;
  private active?: () => boolean;
  private direct?: { active(): boolean; abort(): void };
  private attach?: (target: Awaited<ReturnType<typeof protectedGateway>>) => void;
  private work = Promise.resolve();
  private retry?: NodeJS.Timeout;
  private failures = 0;
  /** The last failure logged, so a long outage writes one line per reason. */
  private logged?: string;
  private held = false;
  private stopped = false;
  /** When each paired phone, by session peer id, last broke the role exchange. */
  private readonly mismatches = new Map<string, number>();

  get status(): Status {
    const record = this.registration;
    // The note sits beside an online status only, so no failure is explained
    // as a build mismatch, and only a phone still paired counts.
    const observed = this.state.state !== "online" ? [] : (record?.devices ?? [])
      .flatMap(device => this.mismatches.get("device-" + device.key) ?? []);
    const observedAt = observed.length ? Math.max(...observed) : undefined;
    const state: Status = observedAt === undefined ? this.state
      : { ...this.state, compatibility: { observedAt, detail: connectCompatibilityDetail } };
    if (!record) return state;
    // Only a phone on this gateway's own route sees a combined list.
    const omitted = record.devices.length && this.direct?.active() ? getConnectOwner().phoneOmissions() : [];
    const status = { ...state, hostname: record.hostname, devices: record.devices,
      viaOnly: record.viaOnly, share: record.share && !!this.active?.(), ...(omitted.length && { omitted }) };
    const pending = this.pairing.current;
    if (pending && this.routedInvite && this.active?.()) {
      return { ...status, invite: { ...pending, routed: true, url: "" } };
    }
    if (!pending || !this.publicKey || !record.gateway || !this.direct?.active()) return status;
    const params = new URLSearchParams({ id: record.host, host: record.hostname, key: this.publicKey,
      access: "oauth", team: record.gateway.team,
      name: ownerName(), nonce: pending.nonce, expires: String(pending.expires) });
    return { ...status, invite: { ...pending, url: "pwragent-mobile://pair?" + params } };
  }

  run(request: Action) {
    if (request.action === "connect-unlink") this.cancel();
    return this.enqueue(request, false);
  }

  /** Check a closed phone route now, after something that may have repaired it. */
  recheck() {
    if (this.state.linked) void this.enqueue({ action: "connect-retry" }, true);
  }

  private enqueue(request: Action, automatic: boolean) {
    const job = this.work.then(() => this.perform(request, automatic));
    this.work = job.catch(() => {});
    return job;
  }

  private recheckIn(delayMs: number) {
    clearTimeout(this.retry);
    if (!this.stopped) this.retry = setTimeout(() => this.recheck(), delayMs);
  }

  cancel() { this.controller?.abort(); }

  private claim = () => {
    if (this.held) return;
    if (!getRuntimeLeaseManager().acquire("federation", "connect").acquired) {
      throw new SetupFailure("Another instance is using Federation for this profile.");
    }
    this.held = true;
  };

  private setRegistration(record?: ConnectRegistration) {
    // Session refresh still checks every pin. Decode the keys once and
    // preserve pin identity for the verifier's per-pin ID digest cache.
    this.pins = (record?.devices ?? []).map(({ key, send }) => ({
      id: "device-" + key, key: Buffer.from(key, "base64url"), scopes: send ? 15n : 3n,
    }));
    this.registration = record;
  }

  private stop() {
    clearTimeout(this.retry);
    this.cancel();
    this.pairing.cancel();
    this.refresh = undefined;
    this.active = undefined;
    this.direct = undefined;
    this.attach = undefined;
    this.publicKey = undefined;
    if (this.held) getRuntimeLeaseManager().release("federation", "connect");
    this.held = false;
    this.setRegistration(undefined);
  }

  async dispose() {
    this.stopped = true;
    this.cancel();
    await this.work;
    this.stop();
    this.mismatches.clear();
    this.state = { linked: false, state: "off" };
  }

  private async perform(request: Action, automatic: boolean) {
    if (this.stopped) return;
    const { action } = request;
    if (action === "connect-dismiss") {
      this.pairing.cancel();
      getConnectOwner().connectBridge?.refresh();
      return;
    }
    if (action === "connect-pair" || action === "connect-approve" || action === "connect-revoke"
      || action === "connect-share" || action === "connect-forward" || action === "connect-route-pair") {
      const record = this.registration;
      if (!record || !this.active?.() || this.controller?.signal.aborted || !this.held
        || !getRuntimeLeaseManager().snapshot("federation").leaseHeld) throw new Error("Connect is offline.");
      if (action === "connect-pair" || action === "connect-route-pair") {
        const routed = action === "connect-route-pair";
        if (record.devices.length >= 16 || (routed ? !record.share : !this.direct?.active())) {
          throw new Error("Cannot add a phone.");
        }
        this.routedInvite = routed;
        this.pairing.begin();
        getConnectOwner().connectBridge?.refresh();
        return;
      }
      if (action === "connect-share" || action === "connect-forward") {
        if (typeof request.enabled !== "boolean" || (action === "connect-forward" && !record.gateway)) {
          throw new Error("Invalid forwarding option");
        }
        const updated = action === "connect-share" ? { ...record, share: request.enabled }
          : { ...record, devices: record.devices.map(device => device.key === request.key
            ? { ...device, forward: request.enabled, open: request.enabled } : device) };
        await saveConnectRegistration(updated);
        this.setRegistration(updated);
        if (!updated.share && this.routedInvite) this.pairing.cancel();
        getConnectOwner().connectBridge.refresh();
        return;
      }
      if (!("key" in request)) throw new Error("Device key required.");
      const devices = record.devices.filter(device => device.key !== request.key);
      if (action === "connect-approve") {
        if ((!this.routedInvite && !this.direct?.active()) || typeof request.send !== "boolean"
          || !this.pairing.consume(request.nonce, request.key)
          || devices.length !== record.devices.length || devices.length >= 16) throw new Error("Pairing expired.");
        devices.push({ key: request.key, send: request.send });
      } else if (devices.length === record.devices.length) return;
      else this.mismatches.delete("device-" + request.key);
      const updated = { ...record, devices };
      await saveConnectRegistration(updated);
      this.setRegistration(updated);
      this.refresh?.();
      getConnectOwner().connectBridge?.refresh();
      return;
    }
    if (action === "connect-status") return;
    // A check queued behind the one that opened the route has nothing to do.
    if (automatic && this.state.state === "online" && this.active?.()
      && (this.direct ? this.direct.active() : this.registration?.viaOnly)) return;
    if (!automatic) this.failures = 0;

    // Retrying the Access listener must not reset an independently pinned
    // owner, its pending approval, or its active encrypted phone sessions.
    const reuse = (action === "connect-retry" || action === "connect-gateway")
      && this.registration?.share && this.active?.();
    let linked = this.state.linked;
    if (reuse) {
      clearTimeout(this.retry);
      this.detach();
    } else {
      this.stop();
      this.controller = new AbortController();
    }
    const { signal } = this.controller!;
    let keepOwner = false;
    const version = getCloudflareSetupStorageVersion();
    try {
      let record = reuse ? this.registration : await loadConnectRegistration();
      linked = !!record;
      signal.throwIfAborted();
      if (!record && action !== "connect-gateway" && action !== "connect-owner") {
        this.state = { linked: false, state: "off" };
        return;
      }
      if (action === "connect-unlink") {
        this.claim();
        await saveConnectRegistration(undefined);
        this.stop();
        this.mismatches.clear();
        this.logged = undefined;
        this.state = { linked: false, state: "off", detail: record?.gateway || record?.viaOnly
          ? "Phone access removed. Your gateway is unchanged."
          : "Remove the unused DNS record for " + record?.hostname + " and tunnel pwragent-" + record?.host + " in Cloudflare." };
        return;
      }
      try {
        requireSecureStorage();
      } catch {
        throw new StorageFailure("Connect requires secure storage. Use a signed PwrAgent build with OS credential storage enabled.");
      }
      // A background check can take a minute. Leave the reason the route is
      // closed, and Retry Connect, on screen until it has an answer.
      if (!automatic || this.state.state === "online") this.state = { linked, state: "starting" };
      if (action === "connect-owner" && !record) {
        this.claim();
        record = { host: randomUUID(), hostname: "", viaOnly: true, share: true,
          privateKeyPem: generateFederationIdentityKeyPair().privateKeyPem, devices: [] };
        await saveConnectRegistration(record);
        linked = true;
      }
      if (!reuse && (record?.share || record?.viaOnly)) {
        this.claim();
        signal.throwIfAborted();
        this.setRegistration(record);
        this.attach = this.start(record, signal);
      }
      if (record?.viaOnly && action !== "connect-gateway") {
        this.state = { linked: true, state: "online" };
        this.failures = 0;
        return;
      }
      keepOwner = !!record?.share;
      const target = await protectedGateway(record?.viaOnly ? undefined : record, signal, this.claim);
      if (record?.viaOnly) {
        record = { ...record, hostname: target.hostname, gateway: target.policy, viaOnly: false };
        await saveConnectRegistration(record);
      }
      if (!record) {
        record = { host: randomUUID(), hostname: target.hostname, gateway: target.policy,
          privateKeyPem: generateFederationIdentityKeyPair().privateKeyPem, devices: [] };
        await saveConnectRegistration(record);
        linked = true;
      }
      signal.throwIfAborted();
      if (!target.active()) throw new Error("Gateway changed");
      this.setRegistration(record);
      this.attach ??= this.start(record, signal);
      this.attach(target);
      this.state = { linked: true, state: "online" };
      this.failures = 0;
      if (this.logged) log.info("Connect phone route restored", { after: this.logged });
      this.logged = undefined;
    } catch (error) {
      const cancelled = signal.aborted;
      if (keepOwner && this.active?.()) this.detach();
      else this.stop();
      if (cancelled) {
        // Unlinking, or a lost lease that already said so. Unlinking clears this timer.
        if (linked) this.recheckIn(REPAIR_CHECK_MS);
        else this.state = { linked: false, state: "off" };
        return;
      }
      const readiness = error instanceof SetupFailure || error instanceof GatewayPending ? error.readiness : undefined;
      const reason = readiness?.kind ?? (error instanceof SetupFailure ? "setup" : "unexpected");
      const rechecking = linked && action !== "connect-unlink" && !(error instanceof StorageFailure);
      // A setup saved during the check may already hold the repair.
      const retrying = rechecking && (!(error instanceof SetupFailure) || version !== getCloudflareSetupStorageVersion());
      if (linked && this.logged !== reason) {
        this.logged = reason;
        // Kinds and check labels only. Error text can name the account's hosts.
        log.warn("Connect phone route unavailable", { reason, retrying,
          ...(readiness?.kind === "access-checks" && { failedChecks: readiness.failed }) });
      }
      // A paired phone cannot repair this computer, and a repair made in
      // Cloudflare tells it nothing. While linked, some check is always due,
      // or the phone is stranded until someone clicks Retry here.
      if (rechecking && !retrying) this.recheckIn(REPAIR_CHECK_MS);
      if (retrying) {
        const quiet = this.failures < QUIET_RETRIES;
        this.recheckIn(Math.min(MAX_RETRY_MS, 2000 * 2 ** Math.min(this.failures, QUIET_RETRIES)));
        this.failures++;
        if (quiet) {
          this.state = { linked, state: "reconnecting", ...(readiness && { readiness, detail: connectReadinessDetail(readiness) }) };
          return;
        }
      }
      this.state = { linked, state: "failed", ...(readiness && { readiness }),
        detail: error instanceof SetupFailure || error instanceof GatewayPending ? error.message
          : "Check that this gateway is online, secure storage is available and Cloudflare Access sign-in is enabled." };
    }
  }

  private detach() {
    this.direct?.abort();
    this.direct = undefined;
    if (!this.routedInvite) this.pairing.cancel();
  }

  private start(record: ConnectRegistration, signal: AbortSignal) {
    const registry = getDesktopBackendRegistry();
    const runtime = getConnectOwner();
    let name = ownerName();
    const reads = new ConnectReads({
      ownerName,
      gateway: {
        local: () => runtime.localFederationInstanceId(),
        owners: phone => runtime.connectBridge.summaryOwners(phone),
        access: phone => runtime.connectBridge.threadAccess(phone),
        threads: (phone, owner) => runtime.connectBridge.ownerThreads(phone, owner),
        labels: () => new Map(runtime.connectedPeerTargets().flatMap(({ target, label }) => {
          const name = displayName(label);
          return name ? [[target.instanceId, name] as const] : [];
        })),
        retained: (device, grants, owners) => active()
          && this.pins.some(pin => !pin.revoked && pin.id === device && (pin.scopes & grants) === grants)
          && runtime.connectBridge.retainsSummaryOwners(owners),
        setEventSubscriptions: (id, subscriptions) => runtime.setEventSubscriptions(id, subscriptions),
      },
      canonicalReview: async (pr, signal) => {
        // The overlay owns membership. Consult the status registry without
        // triggering checkout discovery or any additional forge work.
        let inconclusive = false;
        const [current] = await registry.canonicalizeNavigationPullRequests([pr], {
          signal, onInconclusive: () => { inconclusive = true; },
        }, false);
        return inconclusive ? undefined : current;
      },
      verify: async (thread, pr, abort) => {
        // The peer read handler enforces operator policy, linked repository
        // scope, provider availability and the shared forge request budget.
        const result = await registry.readForgeForPeer({
          operation: "get_forge_status", backend: thread.source, threadId: thread.id,
          args: { url: pr.url, refresh: true },
        }, abort) as { source?: string; observations?: ForgeObservation[] };
        abort.throwIfAborted();
        if (result.source !== "provider" || result.observations?.length !== 1) return;
        const observation = result.observations[0];
        return observation && Number.isSafeInteger(observation.fetchedAt) && observation.fetchedAt > 0 ? observation : undefined;
      },
      index: abort => loadLocalNavigationQueryIndex({ callerReason: "connect", reuseSettledLive: true, signal: abort }),
      read: request => registry.readThread(request),
      replies: {
        ownerId: () => getConnectOwner().localFederationInstanceId(),
        get: (scope, lookup) => getConnectOwner().getDurableTurnRequest(scope, lookup),
        submit: (scope, request, digest) => getConnectOwner().submitDurableTurnRequest(scope, request, undefined, digest),
      },
      backends: async () => {
        const { backends } = await registry.listBackends();
        return selectableNewThreadBackends(backends).map(backend => ({
          id: backend.kind,
          label: backend.label,
          ...(backend.modelDefaults?.model ? { defaultModel: backend.modelDefaults.model } : {}),
        }));
      },
      createThread: async ({ backend, projectKey, cwd, model, title }) => {
        const created = await registry.startThread({
          backend,
          cwd,
          directoryKey: projectKey,
          model,
          executionMode: "default",
          rejectExecutionModePromotion: true,
        });
        if (title) {
          await registry.renameThread({ backend: created.backend, threadId: created.threadId, name: title })
            .catch(() => {});
        }
        return { backend: created.backend, threadId: created.threadId, executionMode: created.executionMode };
      },
      todos: {
        list: async thread => {
          const todos = getThreadTodoService();
          const open = todos.list({ status: "open", ...(thread ? { backend: thread.backend, threadId: thread.threadId } : {}) });
          return todos.withDispatchDefaults(open);
        },
        isRunning: id => getThreadTodoService().isRunning(id),
        defaultMergeMethod: () => getThreadTodoService().mergeMethodPreferences().defaultMethod,
        projectMergeMethod: projectKey => getThreadTodoService().projectMergeMethod(projectKey),
        resolve: async ({ id, backend, threadId, revision, status }) => {
          const todos = getThreadTodoService();
          const current = todos.findForThread({ backend, threadId, id });
          if (current.status !== "open" || current.updatedAt !== revision) {
            throw new ThreadTodoError("conflict", "This to-do changed. Refresh and try again.");
          }
          const updated = todos.resolve({ id: current.id, status });
          return { updatedAt: updated.updatedAt };
        },
        check: async ({ id, stepId, backend, threadId, revision, checked }) => {
          const todos = getThreadTodoService();
          const current = todos.findForThread({ backend, threadId, id });
          if (current.status !== "open" || current.updatedAt !== revision) {
            throw new ThreadTodoError("conflict", "This to-do changed. Refresh and try again.");
          }
          const step = current.items?.find(entry => entry.id === stepId);
          if (!step) throw new ThreadTodoError("not_found", "Checklist item not found.");
          const updated = todos.setItemsChecked({
            id: current.id,
            check: checked ? [stepId] : [],
            uncheck: checked ? [] : [stepId],
            ...(checked && step.prerequisite && current.action?.type === "start_thread"
              ? { prerequisiteAcknowledgement: { text: step.text, updatedAt: current.updatedAt } }
              : {}),
          });
          return { updatedAt: updated.updatedAt };
        },
        approveCi: async ({ id, backend, threadId, revision, url }) => {
          const todos = getThreadTodoService();
          const listed = todos.list({ status: "open", backend, threadId }).find(entry => entry.id === id);
          if (!listed || listed.updatedAt !== revision) {
            throw new ThreadTodoError("conflict", "This to-do changed. Refresh and try again.");
          }
          const approval = (listed.ciApprovals ?? []).find(entry => entry.url === url);
          if (!approval) throw new ThreadTodoError("invalid_arguments", "This deployment gate is no longer waiting.");
          const request = threadTodoCiDeploymentReviewRequest(listed, approval);
          if (!request) {
            throw new ThreadTodoError("invalid_arguments", "This deployment gate must be reviewed on GitHub.");
          }
          const updated = await todos.reviewCiDeployment(request);
          if (updated.error) throw new ThreadTodoError("invalid_arguments", updated.error);
          return { updatedAt: updated.updatedAt, result: updated.result };
        },
        runAction: async ({ id, backend, threadId, revision, actionId, start }) => {
          const todos = getThreadTodoService();
          const current = todos.findForThread({ backend, threadId, id });
          if (current.status !== "open" || current.updatedAt !== revision) {
            throw new ThreadTodoError("conflict", "This to-do changed. Refresh and try again.");
          }
          if (actionId === "done") {
            const updated = todos.resolve({ id: current.id, status: "done" });
            return { updatedAt: updated.updatedAt, result: updated.result };
          }
          if (actionId === "start_review") {
            todos.validateMessagingReviewTodo({ backend, threadId, id: current.id });
            const pullRequest = current.action?.type === "start_review" ? current.action.pullRequest : undefined;
            const target = pullRequest
              ? { type: "pullRequest" as const, url: pullRequest }
              : { type: "uncommittedChanges" as const };
            const submitted = await registry.submitReview({
              backend,
              threadId,
              target,
              delivery: "inline",
            });
            todos.resolveStartedReview({ backend, threadId, id: current.id });
            const after = todos.get(current.id);
            return {
              updatedAt: after.updatedAt,
              result: submitted.status === "scheduled" ? "Review scheduled" : "Review started",
            };
          }
          if (actionId === "merge_pull_request" || actionId.startsWith("merge_pull_request:")) {
            if (current.action?.type !== "merge_pull_request") {
              throw new ThreadTodoError("invalid_arguments", "This to-do is not a pull request merge.");
            }
            const methodPart = actionId.includes(":") ? actionId.slice(actionId.indexOf(":") + 1) : undefined;
            const mergeMethod = methodPart === "squash" || methodPart === "merge" || methodPart === "rebase"
              ? methodPart as ThreadTodoMergeMethod : undefined;
            const updated = await todos.runAction(current.id, {
              ...(mergeMethod ? { mergeMethod, rememberMergeMethod: true } : {}),
            });
            if (updated.error) throw new ThreadTodoError("invalid_arguments", updated.error);
            return { updatedAt: updated.updatedAt, result: updated.result };
          }
          if (actionId === "start_thread") {
            if (current.action?.type !== "start_thread") {
              throw new ThreadTodoError("invalid_arguments", "This to-do does not start a thread.");
            }
            if (!start) {
              throw new ThreadTodoError("invalid_arguments", "Review this start card before starting.");
            }
            if (boundedText(current.action.prompt, 1000) !== current.action.prompt) {
              throw new ThreadTodoError("invalid_arguments", "Prompt is too long to review on mobile. Open on desktop to review and start.");
            }
            const expectedHash = createHash("sha256").update(current.action.prompt, "utf8").digest();
            if (!expectedHash.equals(start.promptHash)) {
              throw new ThreadTodoError("conflict", "The proposal changed. Refresh and review it before starting.");
            }
            const updated = await todos.runAction(current.id, {
              seenPrompt: current.action.prompt,
              seenExecutionMode: start.executionMode,
              seenNativeAccessMode: start.nativeAccessMode ?? "none",
            });
            if (updated.error) throw new ThreadTodoError("invalid_arguments", updated.error);
            return {
              updatedAt: updated.updatedAt,
              startedThread: updated.startedThread,
              result: updated.result,
            };
          }
          if (actionId === "send_message" || actionId === "mark_dependency_done" || actionId === "add_forge_hands_off_rule") {
            if (current.action?.type !== actionId) {
              throw new ThreadTodoError("invalid_arguments", "This action does not match the to-do card.");
            }
            const updated = await todos.runAction(current.id);
            if (updated.error) throw new ThreadTodoError("invalid_arguments", updated.error);
            return { updatedAt: updated.updatedAt, result: updated.result };
          }
          throw new ThreadTodoError("invalid_arguments", "Unsupported to-do action.");
        },
      },
    });
    const identity = Pwf3IdentityKeyStore.fromPem(record.host, record.privateKeyPem);
    this.publicKey = Buffer.from(identity.key).toString("base64url");
    // A detached route must never consult the replacement gateway's grants.
    const active = () => !signal.aborted && getRuntimeLeaseManager().snapshot("federation").leaseHeld;
    this.active = active;
    const options: ConnectHostOptions = {
      identity, origin: "null", signal,
      // Requests arrive only after the session role exchange, so the phone
      // making one is running a compatible build. It speaks for no other phone.
      handle: (frame, abort, session) => {
        if (session.peer !== undefined) this.mismatches.delete(session.peer);
        return reads.handle(frame, abort, session);
      },
      closed: session => {
        reads.closed(session);
        const peer = session.peer;
        if (peer === undefined) return;
        if (!connectSessionShowsMismatch(session)) {
          if (session.peerRole !== undefined) this.mismatches.delete(peer);
        } else if (this.registration?.devices.some(device => "device-" + device.key === peer)) {
          // Only a paired phone is kept, so the map stays within the device limit.
          this.mismatches.set(peer, Date.now());
        }
      },
      local: {
        pairing: () => active() && !this.routedInvite && !!this.pairing.current,
        observe: peer => { if (active() && !this.routedInvite) this.pairing.observe(peer); },
        pins: () => active() ? this.pins : [],
        subscribe: refresh => {
          this.refresh = refresh;
          return () => { this.refresh = undefined; };
        },
      },
    };
    const bridge = runtime.connectBridge;
    const stopPolicy = bridge?.onSummaryPolicyChanged(() => reads.refreshDashboard());
    const stopRemote = runtime.onRemoteBackendEvent(event => {
      const target = event.federationTarget;
      if (target?.scope !== "remote") return;
      const { method, params } = event.notification;
      if (method === "federation/eventStream/changed" || method === "item/completed"
        || navigationQueryEventRequiresRefresh(method, params)) reads.invalidateRemote(target.instanceId);
    });
    const attach = (target: Awaited<ReturnType<typeof protectedGateway>>) => {
      const ingress = new AbortController();
      const lifetime = AbortSignal.any([signal, ingress.signal]);
      const allowed = () => !lifetime.aborted && active() && target.active() && attached();
      const attached = target.gateway.attachPhone(target.hostname, {
        ...options, signal: lifetime, connected: bridge?.phone, dashboard: true,
        local: {
          ...options.local!,
          pins: () => allowed() ? this.pins : [],
          pairing: () => allowed() && !this.routedInvite && !!this.pairing.current,
          observe: peer => { if (allowed() && !this.routedInvite) this.pairing.observe(peer); },
        },
      });
      this.direct = { active: allowed, abort: () => ingress.abort() };
    };
    if (bridge) {
      const owner = phoneOptions(options, options.local!.pins);
      owner.ready = session => session.signal.addEventListener("abort", () => reads.closed(session), { once: true });
      owner.observePairing = peer => {
        if (active() && this.routedInvite && this.registration?.share) this.pairing.observe(peer, this.publicKey);
      };
      bridge.activate({
        owner,
        forward: peer => !!this.direct?.active() && !!this.registration?.devices.some(d => d.forward && peer === "device-" + d.key),
        open: peer => !!this.direct?.active() && !!this.registration?.devices.some(d => d.open && peer === "device-" + d.key),
        offer: () => {
          if (!active() || !this.registration?.share || !this.publicKey) return;
          const pending = this.routedInvite ? this.pairing.current : undefined;
          return { id: record.host, key: this.publicKey, label: name, grant: 15,
            ...pending ? { nonce: pending.nonce, expires: pending.expires } : {} };
        },
      }, signal);
    }
    let pending: NodeJS.Timeout | undefined;
    const changed = new Set<string>();
    let all = false;
    const scheduleInvalidation = (backend?: string, threadId?: string) => {
      if (backend && threadId && changed.size < 64) changed.add(JSON.stringify([backend, threadId]));
      else all = true;
      pending ??= setTimeout(() => {
        pending = undefined;
        reads.invalidate(all ? undefined : changed);
        changed.clear();
        all = false;
      }, 300);
    };
    const unsubscribe = registry.onEvent(event => {
      if (event.federationLocalOnly || event.federationTarget?.scope === "remote") return;
      const { method, params } = event.notification;
      if (method !== "item/completed" && !navigationQueryEventRequiresRefresh(method, params)) return;
      if (method !== "navigation/invalidated") {
        const id = (params as { threadId?: unknown } | undefined)?.threadId;
        scheduleInvalidation(typeof id === "string" ? event.backend : undefined, typeof id === "string" ? id : undefined);
      } else {
        pending ??= setTimeout(() => {
          pending = undefined;
          reads.invalidate(all ? undefined : changed);
          changed.clear();
          all = false;
        }, 300);
      }
    });
    let unsubscribeTodos: (() => void) | undefined;
    try {
      unsubscribeTodos = getThreadTodoService().addOnChangedListener(event => {
        if (event.viewerOnly) return;
        scheduleInvalidation(event.backend, event.threadId);
      });
    } catch {
      // Isolated unit tests without an initialized profile database.
    }
    const stopLabels = runtime.onPeerLabelsChanged(() => {
      reads.invalidateLabels();
      const next = ownerName();
      if (next === name) return;
      name = next;
      reads.invalidateOwnerName();
      bridge?.refresh();
    });
    const timer = setInterval(() => {
      if (this.active?.()) {
        if (this.direct && !this.direct.active()) {
          this.detach();
          this.recheck();
        }
        if (this.routedInvite && !this.pairing.current) {
          this.routedInvite = false;
          bridge?.refresh();
        }
        return;
      }
      this.cancel();
      if (!getRuntimeLeaseManager().snapshot("federation").leaseHeld) {
        this.held = false;
        this.state = { linked: true, state: "failed", detail: "This profile lost its Federation lease." };
        this.recheckIn(REPAIR_CHECK_MS);
      } else this.recheck();
    }, 2000);
    signal.addEventListener("abort", () => {
      unsubscribe();
      unsubscribeTodos?.();
      stopRemote();
      stopPolicy?.();
      reads.dispose();
      stopLabels();
      clearInterval(timer);
      clearTimeout(pending);
    }, { once: true });
    return attach;
  }
}

function displayName(value: string) {
  const name = value.trim();
  return name && name.length <= 64 && !/[\p{Cc}\p{Cf}\uD800-\uDFFF]/u.test(name) ? name : undefined;
}

function ownerName() {
  return displayName(getConnectOwner().localFederationDisplayName()) ?? "Computer";
}

let current: ManagedConnect | undefined;
export function getManagedConnect() {
  return current ??= new ManagedConnect();
}

export async function disposeManagedConnect() {
  const service = current;
  current = undefined;
  await service?.dispose();
}

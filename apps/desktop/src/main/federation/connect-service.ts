import { randomUUID } from "node:crypto";
import type { Pin } from "@pwragent/federation/pwf3-crypto/index";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { generateFederationIdentityKeyPair } from "@pwragent/federation/federation-identity";
import { federationSocketPath, type ConnectHostOptions } from "@pwragent/federation/pwf3-transport/connect-host";
import { PhoneRelay } from "@pwragent/federation/pwf3-transport/phone-relay";
import { phoneGatewayTag } from "@pwragent/federation/pwr-connect/phone";
import type {
  CloudflareSetupRequest, CloudflareSetupStatus, ConnectGatewayReadiness, PhoneRoute,
} from "@pwragent/shared/contracts/federation-cloudflare";
import { directPhoneAddress, servePhoneAddress } from "@pwragent/shared/contracts/phone-route";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { deviceScopes, pairedDevice, phonePermissions, phoneScope, phoneScopePermissions } from "@pwragent/shared/contracts/pwf3-phone";
import { FALLBACK_LOCAL_MACHINE_LABEL, sanitizeMachineDisplayName } from "@pwragent/shared/connect-display-labels";
import { navigationQueryEventRequiresRefresh } from "@pwragent/shared/navigation-query-events";
import { getDesktopBackendRegistry } from "../app-server/backend-registry";
import { getMainLogger } from "../log";
import { voiceServiceBusy, voiceSessions } from "../native-voice/voice-sessions";
import { getRuntimeLeaseManager } from "../runtime-lease-manager";
import { getThreadTodoService } from "../thread-todos/thread-todo-runtime";
import { validateCloudflareBoundary } from "./cloudflare-security-validation";
import { pendingDnsCheck } from "./cloudflare-dns";
import { getCloudflareAccessSignIn } from "./cloudflare-access-sign-in";
import {
  getCloudflareSetupStorageVersion, hasConnectRegistration, loadCloudflareSetup, loadConnectRegistration,
  phoneRegistrationRoute, requireSecureStorage, saveConnectRegistration, type ConnectRegistration,
} from "./cloudflare-setup-storage";
import { connectOwnerPort } from "./connect-owner";
import { getFederationTailscaleService } from "./federation-tailscale";
import { PhonePairing } from "./connect-pairing";
import { connectCompatibilityDetailFor, connectGatewayReadiness, connectReadinessDetail } from "./connect-readiness";
import { startsFor } from "./connect-start-admission";
import { ConnectReads } from "./connect-reads";
import { getConnectOwner } from "./owner-access";
import { Pwf3IdentityKeyStore } from "./pwf3-identity-key-store";
import { observePhonePipe } from "./pwf3-quic-upgrade";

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

/** Transient tailnet/listener unavailability; retried with backoff while linked. */
class TailnetPending extends Error {}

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

/**
 * The saved Access gateway that phones were approved for. Approvals end with
 * it on every route, so a changed or incomplete setup also closes the one that
 * does not pass through Cloudflare. Nothing here contacts Cloudflare.
 */
async function savedGateway(record: ConnectRegistration | undefined, signal: AbortSignal) {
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
  const { hostname, applicationId, applicationAud: audience, teamDomain: team } = setup;
  if (record && (record.hostname !== hostname || record.gateway?.applicationId !== applicationId
    || record.gateway.audience !== audience || record.gateway.team !== team)) {
    throw unready({ kind: "access-changed" });
  }
  return { setup, version, hostname, clientId, clientSecret, policy: { applicationId, audience, team } };
}

async function protectedGateway(saved: Awaited<ReturnType<typeof savedGateway>>, signal: AbortSignal, claim: () => void) {
  const { setup, version, hostname, clientId, clientSecret, policy } = saved;
  const { listenPort } = setup;
  if (pendingDnsCheck(setup)) throw new SetupFailure("Wait for DNS propagation before pairing an iPhone.");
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
  return { gateway, active, hostname, version, policy };
}

type TailnetValidationResult =
  | { ok: true }
  | { ok: false; transient: boolean; detail: string };

const LOOPBACK_OR_WILDCARD_HOSTS = new Set(["", "127.0.0.1", "::1", "[::1]", "localhost", "0.0.0.0", "::", "[::]", "*"]);

async function tailnetGateway(record: ConnectRegistration | undefined, signal: AbortSignal, claim: () => void) {
  const read = () => getFederationTailscaleService().readStatus();
  const status = await read();
  signal.throwIfAborted();
  const owner = getConnectOwner();
  const expectedListenPort = owner.loopbackListenPort?.();
  const listener = owner.directListenerInfo?.();
  if (
    expectedListenPort === undefined
    && listener?.listenerRunning
    && listener.listenHost
    && !LOOPBACK_OR_WILDCARD_HOSTS.has(listener.listenHost.trim().toLowerCase())
  ) {
    throw new SetupFailure(`PwrAgent listens on ${listener.listenHost.trim()} only. Tailscale Serve needs 127.0.0.1 or 0.0.0.0.`);
  }
  const savedPort = record ? (record.port ?? 443) : undefined;
  const resolved = servePhoneAddress({
    status,
    expectedListenPort,
    savedHost: record?.hostname,
    savedPort,
  });
  if (!resolved.ok) {
    if (resolved.transient) throw new TailnetPending(resolved.detail);
    throw new SetupFailure(resolved.detail);
  }
  const current = () => getConnectOwner().connectGateway(resolved.proxyPort, true);
  const gateway = current();
  if (!gateway) throw new TailnetPending("The Federation listener isn’t running.");
  claim();
  const active = () => !signal.aborted && current() === gateway;
  const validate = async (): Promise<TailnetValidationResult> => {
    if (!active()) return { ok: false, transient: true, detail: "The Federation listener isn’t running." };
    const next = await read();
    const liveOwner = getConnectOwner();
    const liveLoopbackPort = liveOwner.loopbackListenPort?.();
    const liveListener = liveOwner.directListenerInfo?.();
    if (
      liveLoopbackPort === undefined
      && liveListener?.listenerRunning
      && liveListener.listenHost
      && !LOOPBACK_OR_WILDCARD_HOSTS.has(liveListener.listenHost.trim().toLowerCase())
    ) {
      return {
        ok: false,
        transient: false,
        detail: `PwrAgent listens on ${liveListener.listenHost.trim()} only. Tailscale Serve needs 127.0.0.1 or 0.0.0.0.`,
      };
    }
    const check = servePhoneAddress({
      status: next,
      expectedListenPort: liveLoopbackPort ?? resolved.proxyPort,
      savedHost: resolved.hostname,
      savedPort: resolved.port,
    });
    if (!active()) return { ok: false, transient: true, detail: "The Federation listener isn’t running." };
    if (!check.ok) return { ok: false, transient: check.transient, detail: check.detail };
    if (check.hostname !== resolved.hostname || check.port !== resolved.port || check.proxyPort !== resolved.proxyPort) {
      return { ok: false, transient: false, detail: "Tailscale Serve settings changed. Retry connection or unlink and pair again." };
    }
    return { ok: true };
  };
  const tailnetReady = async () => (await validate()).ok;
  return { kind: "tailscale-serve" as const, hostname: resolved.hostname, port: resolved.port, gateway, active, validate, tailnetReady };
}

async function directTailnetGateway(record: ConnectRegistration | undefined, signal: AbortSignal, claim: () => void) {
  const read = () => getFederationTailscaleService().readStatus();
  const status = await read();
  signal.throwIfAborted();
  const owner = getConnectOwner();
  const listener = owner.directListenerInfo();
  const resolved = directPhoneAddress({
    mode: listener.mode ?? "disabled",
    listenHost: listener.listenHost ?? "127.0.0.1",
    listenPort: listener.listenPort ?? 0,
    listenerRunning: listener.listenerRunning,
    status,
    savedHost: record?.hostname,
    savedPort: record?.port,
  });
  if (!resolved.ok) {
    if (resolved.transient) throw new TailnetPending(resolved.detail);
    throw new SetupFailure(resolved.detail);
  }
  const current = () => getConnectOwner().directConnectGateway(resolved.port);
  const gateway = current();
  if (!gateway) throw new TailnetPending("The Federation listener isn’t running.");
  claim();
  const active = () => !signal.aborted && current() === gateway;
  const checkDirect = async (): Promise<(TailnetValidationResult & { tailnetIps?: readonly string[] })> => {
    if (!active()) return { ok: false, transient: true, detail: "The Federation listener isn’t running." };
    const next = await read();
    const live = getConnectOwner().directListenerInfo();
    const check = directPhoneAddress({
      mode: live.mode ?? "disabled",
      listenHost: live.listenHost ?? "127.0.0.1",
      listenPort: live.listenPort ?? 0,
      listenerRunning: live.listenerRunning,
      status: next,
      savedHost: resolved.hostname,
      savedPort: resolved.port,
    });
    if (!active()) return { ok: false, transient: true, detail: "The Federation listener isn’t running." };
    if (!check.ok) return { ok: false, transient: check.transient, detail: check.detail };
    if (check.hostname !== resolved.hostname || check.port !== resolved.port) {
      return { ok: false, transient: false, detail: "The Direct over tailnet address changed. Retry connection or unlink and pair again." };
    }
    return { ok: true, tailnetIps: check.tailnetIps };
  };
  const validate = async (): Promise<TailnetValidationResult> => {
    const res = await checkDirect();
    return res.ok ? { ok: true } : res;
  };
  const directReady = async () => {
    const res = await checkDirect();
    return res.ok ? { ok: true, localTailnetIps: res.tailnetIps ?? [] } : { ok: false, localTailnetIps: [] as readonly string[] };
  };
  return { kind: "tailscale-direct" as const, hostname: resolved.hostname, port: resolved.port, gateway, active, validate, directReady };
}

/** How many removed phones a gateway remembers, so that each can still learn of it. */
const rememberedRemovals = 16;

/** Two saved registrations that approve the same phones for the same gateway. */
const sameRegistration = (a: ConnectRegistration, b: ConnectRegistration) =>
  a.host === b.host && a.privateKeyPem === b.privateKeyPem && JSON.stringify(a.devices) === JSON.stringify(b.devices);

/**
 * The phones' side of this gateway while its approvals stand. The Cloudflare
 * route comes and goes without it, and PwrDrvr Connect needs no Cloudflare.
 */
interface Service {
  identity: ReturnType<typeof Pwf3IdentityKeyStore.fromPem>;
  current: () => boolean;
  /** What both routes share, so that neither can grant more than the other. */
  options: () => Pick<ConnectHostOptions, "identity" | "origin" | "connected" | "dashboard" | "historyWindow" | "services" | "handle" | "closed">;
  stop: () => void;
}

class ManagedConnect {
  private state: Status = { linked: false, state: "off" };
  private readonly pairing = new PhonePairing();
  /** Approvals currently in force (attached or servable). Stays empty while offline on cold start. */
  private registration?: ConnectRegistration;
  /** Last loaded registration on disk, kept across offline failures so saved phones stay visible and revocable. */
  private saved?: ConnectRegistration;
  private pins: Pin[] = [];
  private publicKey?: string;
  /** Tell every live phone session, on either route, to check its approval again. */
  private readonly refreshers = new Set<() => void>();
  private service?: Service;
  /** Phones removed in this run. An older copy of the approvals must not bring one back. */
  private readonly removed = new Set<string>();
  // A check or an earlier queued approval must never reopen a permission
  // withdrawn while saving. Keep the last withdrawal until its save succeeds.
  private readonly withdrawn = new Map<string, object>();
  /** Unlinks that have not run yet. A check queued before one must not let the phones back in. */
  private unlinking = 0;
  private controller?: AbortController;
  private active?: () => boolean;
  private validate?: () => Promise<TailnetValidationResult>;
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
    const record = this.registration ?? this.saved;
    const route = phoneRegistrationRoute(record);
    // The note sits beside an online status only, so no failure is explained
    // as a build mismatch, and only a phone still paired counts.
    const observed = this.state.state !== "online" ? [] : (record?.devices ?? [])
      .flatMap(device => this.mismatches.get("device-" + device.key) ?? []);
    const observedAt = observed.length ? Math.max(...observed) : undefined;
    const state: Status = observedAt === undefined ? this.state
      : { ...this.state, compatibility: { observedAt, detail: connectCompatibilityDetailFor(route) } };
    if (!record) return state;
    const devices = record.devices
      .filter(device => !this.removed.has(device.key))
      .map(device => {
        if (!device.permissions?.length) return device;
        const remaining = device.permissions.filter(permission => !this.withdrawn.has(device.key + ":" + permission));
        const normalized = remaining.includes("git") ? remaining : remaining.filter(permission => permission !== "merge");
        if (normalized.length === device.permissions.length) return device;
        return normalized.length ? { ...device, permissions: normalized } : { key: device.key, send: device.send };
      });
    const runtime = devices.length && this.active?.() ? getConnectOwner() : undefined;
    const omitted = runtime?.phoneOmissions() ?? [];
    const relayGateway = runtime?.localFederationInstanceId?.();
    const status: Status = {
      ...state,
      ...(route && { route }),
      ...(record.port !== undefined && { port: record.port }),
      hostname: record.hostname,
      devices,
      ...(relayGateway && { relayGateway }),
      ...(omitted.length && { omitted }),
    };
    const pending = this.pairing.current;
    if (!pending || !this.publicKey || !route || !this.active?.()) return status;
    const params = new URLSearchParams({
      id: record.host,
      host: record.hostname,
      key: this.publicKey,
      ...(route === "cloudflare"
        ? { access: "oauth", team: record.gateway!.team }
        : route === "tailscale-direct"
          ? { access: "tailscale-direct", ...(record.port !== undefined && { port: String(record.port) }) }
          : {
              access: "tailscale",
              ...(record.port !== undefined && record.port !== 443 ? { port: String(record.port) } : {}),
            }),
      name: ownerName(),
      nonce: pending.nonce,
      expires: String(pending.expires),
    });
    return { ...status, invite: { ...pending, url: "pwragent-mobile://pair?" + params } };
  }

  private withOfflineLease<T>(work: () => Promise<T>): Promise<T> {
    return (async () => {
      let tempLease = false;
      if (!this.held) {
        if (!getRuntimeLeaseManager().acquire("federation", "connect").acquired
          || !getRuntimeLeaseManager().snapshot("federation").leaseHeld) {
          throw new Error("Another PwrAgent instance is using this profile. Make this change there.");
        }
        tempLease = true;
      } else if (!getRuntimeLeaseManager().snapshot("federation").leaseHeld) {
        throw new Error("Another PwrAgent instance is using this profile. Make this change there.");
      }
      try {
        return await work();
      } finally {
        if (tempLease) getRuntimeLeaseManager().release("federation", "connect");
      }
    })();
  }

  run(request: Action) {
    if (request.action === "connect-permission") {
      const { key, permission, allow } = request;
      if (!phonePermissions.includes(permission) || typeof allow !== "boolean") return Promise.reject(new Error("Invalid phone permission."));
      const visible = this.registration ?? this.saved;
      if (!visible?.devices.some(device => device.key === key && device.send) || this.removed.has(key)) {
        return Promise.reject(new Error("Choose a paired phone with sending enabled."));
      }
      const id = key + ":" + permission;
      if (!allow) {
        this.withdrawn.set(id, request);
        if (this.registration) {
          this.setRegistration(this.registration);
          this.refreshPhones();
        }
      }
      const withdrawal = this.withdrawn.get(id);
      const job = this.work.then(async () => {
        if (this.stopped || this.unlinking || this.removed.has(key)) throw new Error("Connect is offline.");
        if (allow) {
          const record = this.registration;
          const current = record?.devices.find(device => device.key === key);
          if (!record || !current?.send || !this.service?.current()
            || !getRuntimeLeaseManager().snapshot("federation").leaseHeld
            || !this.held || !this.active?.() || this.controller?.signal.aborted) {
            throw new Error("Connect is offline.");
          }
          const permissions = new Set(current.permissions);
          if (permission === "merge" && (!permissions.has("git") || this.withdrawn.has(key + ":git"))) {
            throw new Error("Allow Git reads before enabling merge.");
          }
          permissions.add(permission);
          const device = pairedDevice({ ...current, permissions: [...permissions] });
          const updated = { ...record, devices: record.devices.map(entry => entry === current ? device : entry) };
          await saveConnectRegistration(updated);
          this.saved = updated;
          if (this.registration === record) {
            this.setRegistration(updated);
            this.refreshPhones();
          }
          return;
        }
        await this.withOfflineLease(async () => {
          const live = this.registration;
          const record = live ?? await loadConnectRegistration() ?? this.saved;
          const current = record?.devices.find(device => device.key === key);
          if (!record || !current?.send) throw new Error("Connect is offline.");
          const permissions = new Set(current.permissions);
          permissions.delete(permission);
          const device = pairedDevice({ ...current, permissions: [...permissions] });
          const updated = { ...record, devices: record.devices.map(entry => entry === current ? device : entry) };
          try {
            await saveConnectRegistration(updated);
          } catch {
            throw new Error("Couldn’t save that change. It’s blocked until PwrAgent restarts. Try again.");
          }
          if (this.withdrawn.get(id) === withdrawal) this.withdrawn.delete(id);
          this.saved = updated;
          if (this.registration === live && live) {
            this.setRegistration(updated);
            this.refreshPhones();
          }
        });
      });
      this.work = job.catch(() => {});
      return job;
    }
    if (request.action === "connect-unlink") {
      this.cancel();
      this.withdraw();
      this.unlinking++;
      return this.enqueue(request, false).finally(() => { this.unlinking--; });
    }
    // A check of Cloudflare can hold the queue for a minute, and PwrDrvr Connect
    // stays open meanwhile. A removed phone goes now. Saving that takes its turn.
    if (request.action === "connect-revoke" && "key" in request) {
      this.removed.add(request.key);
      if (this.registration) this.setRegistration(this.registration);
      this.refreshPhones();
    }
    if (request.action === "restore" && !this.state.linked && this.state.state === "off") {
      this.state = { linked: false, state: "starting" };
    }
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
    this.pins = (record?.devices ?? []).filter(({ key }) => !this.removed.has(key)).map(device => {
      const { key } = device;
      let scopes = deviceScopes(device);
      for (const permission of phoneScopePermissions) {
        if (this.withdrawn.has(key + ":" + permission)) scopes &= ~phoneScope[permission];
      }
      if (!(scopes & phoneScope.git)) scopes &= ~phoneScope.merge;
      return { id: "device-" + key, key: Buffer.from(key, "base64url"), scopes };
    });
    this.registration = record;
  }

  /** Phones that were approved here and are not any more. */
  private gone() {
    const approved = new Set(this.pins.map(pin => pin.id));
    return [...new Set([...this.registration?.removed ?? [], ...this.removed])].filter(key => !approved.has("device-" + key));
  }

  private refreshPhones() {
    for (const refresh of [...this.refreshers]) refresh();
  }

  /** Close the Cloudflare route. Phones on PwrDrvr Connect stay. */
  private stop() {
    clearTimeout(this.retry);
    this.cancel();
    this.pairing.cancel();
    this.active = undefined;
    this.validate = undefined;
    this.publicKey = undefined;
    if (this.held) getRuntimeLeaseManager().release("federation", "connect");
    this.held = false;
    if (!this.service) this.setRegistration(undefined);
  }

  private failTailnetValidation(check: { transient: boolean; detail: string }) {
    this.stop();
    const reason = check.transient ? "tailnet-pending" : "setup";
    if (this.logged !== reason) {
      this.logged = reason;
      log.warn("Connect phone route unavailable", { reason, retrying: check.transient });
    }
    if (check.transient) {
      const quiet = this.failures < QUIET_RETRIES;
      this.recheckIn(Math.min(MAX_RETRY_MS, 2000 * 2 ** Math.min(this.failures, QUIET_RETRIES)));
      this.failures++;
      if (quiet) {
        this.state = { linked: true, state: "reconnecting", detail: check.detail };
        return;
      }
    } else {
      this.recheckIn(REPAIR_CHECK_MS);
    }
    this.state = { linked: true, state: "failed", detail: check.detail };
  }

  /** The approvals no longer stand. Ends every phone session. */
  private withdraw() {
    this.service?.stop();
    this.service = undefined;
    this.setRegistration(undefined);
  }

  private readonly subscribe = (refresh: () => void) => {
    this.refreshers.add(refresh);
    return () => { this.refreshers.delete(refresh); };
  };

  async dispose() {
    this.stopped = true;
    this.cancel();
    await this.work;
    this.stop();
    this.withdraw();
    this.saved = undefined;
    this.removed.clear();
    this.withdrawn.clear();
    this.mismatches.clear();
    this.state = { linked: false, state: "off" };
  }

  private async perform(request: Action, automatic: boolean) {
    if (this.stopped) return;
    const { action } = request;
    if (action === "connect-dismiss") return this.pairing.cancel();
    if (action === "connect-revoke") {
      if (!("key" in request)) throw new Error("Device key required.");
      await this.withOfflineLease(async () => {
        const live = this.registration;
        const record = live ?? await loadConnectRegistration() ?? this.saved;
        if (!record) throw new Error("Connect is offline.");
        const devices = record.devices.filter(device => device.key !== request.key);
        if (devices.length === record.devices.length) return;
        this.mismatches.delete("device-" + request.key);
        const others = (record.removed ?? []).filter(key => key !== request.key);
        const removed = [...others, request.key].slice(-rememberedRemovals);
        const updated = { ...record, devices, removed };
        try {
          await saveConnectRegistration(updated);
        } catch {
          throw new Error("Couldn’t save that change. It’s blocked until PwrAgent restarts. Try again.");
        }
        this.saved = updated;
        if (this.registration === live && live) {
          this.setRegistration(updated);
          this.refreshPhones();
        }
      });
      return;
    }
    if (action === "connect-pair" || action === "connect-approve") {
      const record = this.registration;
      const online = !!this.active?.() && !this.controller?.signal.aborted && this.held;
      if (!record || !online || !getRuntimeLeaseManager().snapshot("federation").leaseHeld) throw new Error("Connect is offline.");
      if (action === "connect-pair") {
        if (this.state.state !== "online" || record.devices.length >= 16) throw new Error("Cannot add a phone.");
        if (this.validate) {
          const validate = this.validate;
          const check = await validate();
          if (this.stopped || this.unlinking || this.validate !== validate || !this.active?.() || this.controller?.signal.aborted) return;
          if (!check.ok) {
            this.failTailnetValidation(check);
            return;
          }
        }
        this.pairing.begin();
        return;
      }
      if (!("key" in request)) throw new Error("Device key required.");
      const devices = record.devices.filter(device => device.key !== request.key);
      if (typeof request.send !== "boolean" || !this.pairing.consume(request.nonce, request.key)
        || devices.length !== record.devices.length || devices.length >= 16) throw new Error("Pairing expired.");
      this.removed.delete(request.key);
      devices.push({ key: request.key, send: request.send });
      const removed = (record.removed ?? []).filter(key => key !== request.key);
      const updated = { ...record, devices, removed };
      await saveConnectRegistration(updated);
      this.saved = updated;
      this.setRegistration(updated);
      this.refreshPhones();
      return;
    }
    if (action === "connect-status") return;
    if (this.unlinking && action !== "connect-unlink") return;
    // A check queued behind the one that opened the route has nothing to do,
    // except tailnet routes whose external Tailscale/listener state can drift while online.
    if (automatic && this.state.state === "online" && this.active?.()) {
      if (!this.validate) return;
      const validate = this.validate;
      const check = await validate();
      if (this.stopped || this.unlinking || this.validate !== validate || !this.active?.() || this.controller?.signal.aborted) return;
      if (!check.ok) this.failTailnetValidation(check);
      return;
    }
    // Reject a wrong-route request before touching a live route.
    const existing = this.registration ?? this.saved;
    const existingRoute = phoneRegistrationRoute(existing);
    if (existing && (
      (action === "connect-tailscale" && existingRoute !== "tailscale-serve")
      || (action === "connect-tailscale-direct" && existingRoute !== "tailscale-direct")
      || (action === "connect-gateway" && existingRoute !== "cloudflare")
    )) {
      throw new SetupFailure("Unlink the existing gateway first.");
    }
    if (!automatic) this.failures = 0;

    let linked = this.state.linked;
    let routeHint: PhoneRoute | undefined = existingRoute
      ?? (action === "connect-tailscale"
        ? "tailscale-serve"
        : action === "connect-tailscale-direct"
          ? "tailscale-direct"
          : action === "connect-gateway"
            ? "cloudflare"
            : undefined);
    this.stop();
    const { signal } = this.controller = new AbortController();
    const version = getCloudflareSetupStorageVersion();
    try {
      if (action === "connect-unlink") {
        let existingRecord: ConnectRegistration | undefined;
        try {
          existingRecord = await loadConnectRegistration();
        } catch {
          existingRecord = undefined;
        }
        signal.throwIfAborted();
        const oldRoute = phoneRegistrationRoute(existingRecord);
        this.claim();
        try {
          await saveConnectRegistration(undefined);
        } catch {
          throw new SetupFailure("Couldn’t unlink. These iPhones are still saved. Try again.");
        }
        this.stop();
        this.withdraw();
        this.saved = undefined;
        this.removed.clear();
        this.withdrawn.clear();
        this.mismatches.clear();
        this.logged = undefined;
        this.state = {
          linked: false,
          state: "off",
          detail: oldRoute === "tailscale-serve"
            ? "Phone access removed. Tailscale Serve is unchanged."
            : oldRoute === "tailscale-direct"
              ? "Phone access removed. The Federation listener is unchanged."
              : oldRoute === "cloudflare"
                ? "Phone access removed. Your gateway is unchanged."
                : existingRecord?.hostname
                  ? "Remove the unused DNS record for " + existingRecord.hostname + " and tunnel pwragent-" + existingRecord.host + " in Cloudflare."
                  : "Phone access removed.",
        };
        return;
      }
      let record: ConnectRegistration | undefined;
      try {
        record = await loadConnectRegistration();
      } catch {
        const exists = await hasConnectRegistration?.().catch(() => false);
        if (exists) linked = true;
        try {
          requireSecureStorage();
        } catch {
          throw new StorageFailure("Connect requires secure storage. Use a signed PwrAgent build with OS credential storage enabled.");
        }
        throw new SetupFailure("PwrAgent can’t read the saved iPhone pairings. Unlock your keychain and retry, or unlink and pair again.", undefined);
      }
      this.saved = record;
      linked = !!record;
      signal.throwIfAborted();
      if (!record && action !== "connect-gateway" && action !== "connect-tailscale" && action !== "connect-tailscale-direct") {
        this.withdraw();
        this.state = { linked: false, state: "off" };
        return;
      }
      try {
        requireSecureStorage();
      } catch {
        throw new StorageFailure("Connect requires secure storage. Use a signed PwrAgent build with OS credential storage enabled.");
      }
      const recordRoute = phoneRegistrationRoute(record);
      if (record) routeHint = recordRoute;
      // A background check can take a minute. Leave the reason the route is
      // closed, and Retry Connect, on screen until it has an answer.
      if (!automatic || this.state.state === "online") this.state = { linked, state: "starting" };
      if (recordRoute === "tailscale-direct" || (!record && action === "connect-tailscale-direct")) {
        if (record && recordRoute !== "tailscale-direct") throw new SetupFailure("Unlink the existing gateway first.");
        const target = await directTailnetGateway(record, signal, this.claim);
        if (!record) {
          record = {
            host: randomUUID(),
            hostname: target.hostname,
            direct: true,
            port: target.port,
            privateKeyPem: generateFederationIdentityKeyPair().privateKeyPem,
            devices: [],
          };
          await saveConnectRegistration(record);
          this.saved = record;
          linked = true;
        }
        signal.throwIfAborted();
        this.serve(record, version);
        this.start(record, target, signal);
        this.state = { linked: true, state: "online" };
        this.failures = 0;
        if (this.logged) log.info("Connect phone route restored", { after: this.logged });
        this.logged = undefined;
        return;
      }
      if (recordRoute === "tailscale-serve" || (!record && action === "connect-tailscale")) {
        if (record && recordRoute !== "tailscale-serve") throw new SetupFailure("Unlink the existing gateway first.");
        const target = await tailnetGateway(record, signal, this.claim);
        if (!record) {
          record = {
            host: randomUUID(),
            hostname: target.hostname,
            tailscale: true,
            ...(target.port !== 443 && { port: target.port }),
            privateKeyPem: generateFederationIdentityKeyPair().privateKeyPem,
            devices: [],
          };
          await saveConnectRegistration(record);
          this.saved = record;
          linked = true;
        }
        signal.throwIfAborted();
        this.serve(record, version);
        this.start(record, target, signal);
        this.state = { linked: true, state: "online" };
        this.failures = 0;
        if (this.logged) log.info("Connect phone route restored", { after: this.logged });
        this.logged = undefined;
        return;
      }
      if (record && !recordRoute) {
        this.withdraw();
        throw unready({ kind: "legacy-link" });
      }
      const saved = await savedGateway(record, signal).catch(error => {
        if (!signal.aborted) this.withdraw();
        throw error;
      });
      signal.throwIfAborted();
      if (record) this.serve(record, saved.version);
      const target = await protectedGateway(saved, signal, this.claim);
      if (!record) {
        record = { host: randomUUID(), hostname: target.hostname, gateway: target.policy,
          privateKeyPem: generateFederationIdentityKeyPair().privateKeyPem, devices: [] };
        await saveConnectRegistration(record);
        this.saved = record;
        linked = true;
      }
      signal.throwIfAborted();
      if (!target.active()) throw new Error("Gateway changed");
      this.serve(record, target.version);
      this.start(record, target, signal);
      this.state = { linked: true, state: "online" };
      this.failures = 0;
      if (this.logged) log.info("Connect phone route restored", { after: this.logged });
      this.logged = undefined;
    } catch (error) {
      const cancelled = signal.aborted;
      this.stop();
      if (cancelled) {
        // Unlinking, or a lost lease that already said so. Unlinking clears this timer.
        if (linked) this.recheckIn(REPAIR_CHECK_MS);
        else this.state = { linked: false, state: "off" };
        return;
      }
      const readiness = error instanceof SetupFailure || error instanceof GatewayPending ? error.readiness : undefined;
      const reason = readiness?.kind ?? (error instanceof SetupFailure ? "setup" : error instanceof TailnetPending ? "tailnet-pending" : "unexpected");
      const rechecking = linked && action !== "connect-unlink" && !(error instanceof StorageFailure);
      // A setup saved during the check may already hold the repair.
      const retrying = rechecking && (!(error instanceof SetupFailure) || (routeHint === "cloudflare" && version !== getCloudflareSetupStorageVersion()));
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
          this.state = {
            linked,
            state: "reconnecting",
            ...(readiness ? { readiness, detail: connectReadinessDetail(readiness) } : error instanceof TailnetPending ? { detail: error.message } : {}),
          };
          return;
        }
      }
      const fallbackDetail = routeHint === "tailscale-serve"
        ? "Check that Tailscale is connected, Serve is enabled for PwrAgent with Funnel off, and Federation is running."
        : routeHint === "tailscale-direct"
          ? "Check that Tailscale is connected and the Federation listener is running on a tailnet-reachable address."
          : "Check that this gateway is online, secure storage is available and Cloudflare Access sign-in is enabled.";
      this.state = { linked, state: "failed", ...(readiness && { readiness }),
        detail: error instanceof SetupFailure || error instanceof GatewayPending || error instanceof TailnetPending ? error.message
          : fallbackDetail };
    }
  }

  /**
   * Answers approved phones from here on, whether or not Cloudflare works.
   * PwrDrvr Connect uses it only while the operator turned that on.
   */
  private serve(record: ConnectRegistration, version: number) {
    const route = phoneRegistrationRoute(record);
    // Someone saved another Cloudflare setup meanwhile. Another check follows, and these approvals wait for it.
    if (route === "cloudflare" && getCloudflareSetupStorageVersion() !== version) return;
    if (this.service?.current() && this.registration && sameRegistration(this.registration, record)) return;
    this.withdraw();
    this.setRegistration(record);
    const stopping = new AbortController();
    const { signal } = stopping;
    const identity = Pwf3IdentityKeyStore.fromPem(record.host, record.privateKeyPem);
    const current = () => !signal.aborted && (route !== "cloudflare" || getCloudflareSetupStorageVersion() === version);
    const open = () => current() && getRuntimeLeaseManager().snapshot("federation").leaseHeld;
    let reads: ConnectReads | undefined;
    const options: Service["options"] = () => {
      const answers = reads ??= this.read(open, signal);
      return {
        identity, origin: "null", connected: getConnectOwner().connectBridge?.phone, dashboard: true, historyWindow: answers.historyWindow,
        services: answers.services,
        // Requests arrive only after the session role exchange, so the phone
        // making one is running a compatible build. It speaks for no other phone.
        handle: (frame, abort, session) => {
          if (session.peer !== undefined) this.mismatches.delete(session.peer);
          return answers.handle(frame, abort, session);
        },
        closed: session => {
          answers.closed(session);
          const peer = session.peer;
          if (peer === undefined) return;
          if (!connectSessionShowsMismatch(session)) {
            if (session.peerRole !== undefined) this.mismatches.delete(peer);
          } else if (this.registration?.devices.some(device => "device-" + device.key === peer)) {
            // Only a paired phone is kept, so the map stays within the device limit.
            this.mismatches.set(peer, Date.now());
          }
        },
      };
    };
    let relay: PhoneRelay | undefined;
    if (route === "cloudflare") getConnectOwner().setPhoneIngress({
      tag: phoneGatewayTag(identity.key),
      keys: () => open() ? this.pins.map(pin => pin.id.slice("device-".length)) : [],
      removed: () => open() ? this.gone() : [],
      answer: (key, join, attempt, quic) => {
        relay ??= new PhoneRelay({
          ...options(), signal,
          observePipe: observePhonePipe,
          local: {
            pairing: () => false, observe: () => {}, subscribe: this.subscribe,
            removed: phone => open() && this.gone().includes(phone),
            pins: () => {
              if (!open()) throw new Error("PwrAgent Connect is not active here");
              return this.pins;
            },
          },
        });
        return relay.answer(key, join, attempt, quic);
      },
    });
    const timer = route === "cloudflare" ? setInterval(() => {
      if (current()) return;
      // The saved gateway changed. Approve again only what still matches it.
      this.withdraw();
      this.recheck();
    }, 2000) : undefined;
    this.service = { identity, current, options, stop: () => {
      if (timer) clearInterval(timer);
      if (route === "cloudflare") getConnectOwner().setPhoneIngress(undefined);
      stopping.abort();
    } };
  }

  private start(
    record: ConnectRegistration,
    target: Awaited<ReturnType<typeof protectedGateway | typeof tailnetGateway | typeof directTailnetGateway>>,
    signal: AbortSignal,
  ) {
    const { identity, options } = this.service!;
    this.publicKey = Buffer.from(identity.key).toString("base64url");
    // A detached route must never consult the replacement gateway's grants.
    const active = () => !signal.aborted && getRuntimeLeaseManager().snapshot("federation").leaseHeld
      && target.active() && !!attached?.();
    this.active = active;
    this.validate = "validate" in target ? target.validate : undefined;
    let attached: (() => boolean) | undefined;
    attached = target.gateway.attachPhone(target.hostname, {
      ...options(), signal,
      local: {
        pairing: () => active() && !!this.pairing.current,
        observe: peer => { if (active()) this.pairing.observe(peer); },
        // An empty list would tell every iPhone that it was removed.
        pins: () => {
          if (!active()) throw new Error("PwrAgent Connect is not active here");
          return this.pins;
        },
        subscribe: this.subscribe,
      },
    }, "directReady" in target
      ? { kind: "tailscale-direct", port: target.port, ready: target.directReady }
      : "tailnetReady" in target
        ? { kind: "tailscale-serve", port: target.port, ready: target.tailnetReady }
        : { kind: "cloudflare" });
    const timer = setInterval(() => {
      if (this.active?.()) return;
      this.cancel();
      if (!getRuntimeLeaseManager().snapshot("federation").leaseHeld) {
        this.held = false;
        this.state = { linked: true, state: "failed", detail: "This profile lost its Federation lease." };
        this.recheckIn(REPAIR_CHECK_MS);
      } else this.recheck();
    }, 2000);
    signal.addEventListener("abort", () => clearInterval(timer), { once: true });
  }

  /** What phones may read and do here. One instance serves every route, so a phone can change routes. */
  private read(open: () => boolean, signal: AbortSignal) {
    const registry = getDesktopBackendRegistry();
    const runtime = getConnectOwner();
    let name = ownerName();
    const reads = new ConnectReads({
      settingsAllowed: session => {
        const key = session.peer?.replace(/^device-/, "");
        return open() && !!key && !this.withdrawn.has(key + ":settings") && !this.removed.has(key)
          && this.registration?.devices.some(device => device.key === key && device.send && device.permissions?.includes("settings")) === true;
      },
      resources: () => runtime.phoneResources?.(), operations: () => runtime.phoneOperations?.(),
      ownerName,
      starts: startsFor(runtime.connectBridge),
      gateway: {
        local: () => runtime.localFederationInstanceId(),
        owners: phone => runtime.connectBridge.summaryOwners(phone),
        dashboard: phone => runtime.connectBridge.dashboard(phone),
        access: (phone, siblings) => runtime.connectBridge.threadAccess(phone, siblings),
        version: (phone, owner) => runtime.connectBridge.ownerVersion(phone, owner),
        discover: (phone, owner, incomplete, picker) => runtime.connectBridge.discover(phone, owner, incomplete, picker),
        summaryReader: (phone, owner) => runtime.connectBridge.summaryReader(phone, owner),
        listed: (phone, owner) => runtime.connectBridge.listed(phone, owner),
        threads: (phone, owner) => runtime.connectBridge.ownerThreads(phone, owner),
        labels: () => connectPeerDisplayLabels(runtime.connectedPeerTargets()),
        candidates: () => {
          const peers = runtime.connectedPeerTargets();
          const names = connectPeerDisplayLabels(peers);
          return new Map(peers.map(({ target: { instanceId } }) => [instanceId, names.get(instanceId)]));
        },
        retained: (device, grants, owners) => open()
          && this.pins.some(pin => !pin.revoked && pin.id === device && (pin.scopes & grants) === grants)
          ? runtime.connectBridge.remainingSummaryOwners(owners) : undefined,
        setEventSubscriptions: (id, subscriptions) => runtime.setEventSubscriptions(id, subscriptions),
      },
      links: {
        allows: (session, owner) => {
          if (owner === undefined) return (session.scopes & 7n) === 7n;
          if (!runtime.connectBridge.listed(session, owner)) return false;
          const threads = runtime.connectBridge.ownerThreads(session, owner);
          return typeof threads !== "string" && (threads.grant & 7) === 7;
        },
        open: (device, link, abort) => runtime.openPhoneLink(device, link, abort),
      },
      voice: {
        sessions: voiceSessions, busy: voiceServiceBusy,
        capability: () => registry.nativeVoiceCapability(),
        acquire: (emit, director) => registry.acquireDirectorVoiceBackend(emit, director),
      },
      ...connectOwnerPort(registry, runtime),
    });
    const bridge = runtime.connectBridge;
    const refreshSettings = () => reads.refreshSettingsPolicy();
    this.refreshers.add(refreshSettings);
    const stopPolicy = bridge?.onSummaryPolicyChanged(() => reads.refreshDashboard());
    const stopRemote = runtime.onRemoteBackendEvent(event => {
      const target = event.federationTarget;
      if (target?.scope !== "remote") return;
      const { method, params } = event.notification;
      if (method === "federation/eventStream/changed" || method === "item/completed"
        || method === "thread/todos/delta" || method === "thread/todos/changed"
        || (method === "thread/operatorRequests/changed" && params.reason !== "seen")
        || navigationQueryEventRequiresRefresh(method, params)) reads.invalidateRemote(target.instanceId);
    });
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
    });
    signal.addEventListener("abort", () => {
      unsubscribe();
      this.refreshers.delete(refreshSettings);
      unsubscribeTodos?.();
      stopRemote();
      stopPolicy?.();
      reads.dispose();
      stopLabels();
      clearTimeout(pending);
    }, { once: true });
    return reads;
  }
}

export function connectPeerDisplayLabels(
  peers: readonly { target: { instanceId: string }; label: string; shortLabel?: string }[],
): Map<string, string> {
  return new Map(peers.flatMap(({ target, label, shortLabel }) => {
    const name = sanitizeMachineDisplayName(shortLabel ?? label, { instanceId: target.instanceId })
      ?? sanitizeMachineDisplayName(label, { instanceId: target.instanceId });
    return name ? [[target.instanceId, name] as const] : [];
  }));
}

function ownerName() {
  const owner = getConnectOwner();
  return sanitizeMachineDisplayName(owner.localFederationDisplayName(), {
    instanceId: owner.localFederationInstanceId?.(),
  }) ?? FALLBACK_LOCAL_MACHINE_LABEL;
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

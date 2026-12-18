import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { Pin } from "@pwragent/federation/pwf3-crypto/index";
import { generateFederationIdentityKeyPair } from "@pwragent/federation/federation-identity";
import { federationSocketPath } from "@pwragent/federation/pwf3-transport/connect-host";
import type { CloudflareSetupRequest, CloudflareSetupStatus } from "@pwragent/shared/contracts/federation-cloudflare";
import { navigationQueryEventRequiresRefresh } from "@pwragent/shared/navigation-query-events";
import { getDesktopBackendRegistry } from "../app-server/backend-registry";
import { loadLocalNavigationQueryIndex } from "../app-server/navigation-query-source";
import { getRuntimeLeaseManager } from "../runtime-lease-manager";
import { validateCloudflareBoundary } from "./cloudflare-security-validation";
import { pendingDnsCheck } from "./cloudflare-dns";
import { getCloudflareAccessSignIn } from "./cloudflare-access-sign-in";
import {
  getCloudflareSetupStorageVersion, loadCloudflareSetup, loadConnectRegistration, requireSecureStorage,
  saveConnectRegistration, type ConnectRegistration,
} from "./cloudflare-setup-storage";
import { PhonePairing } from "./connect-pairing";
import { ConnectReads } from "./connect-reads";
import { getDesktopFederationRuntime } from "./federation-runtime";
import { Pwf3IdentityKeyStore } from "./pwf3-identity-key-store";

type Status = NonNullable<CloudflareSetupStatus["connect"]>;
type Action = Extract<CloudflareSetupRequest, { action: `connect-${string}` }> | { action: "restore" };

class SetupFailure extends Error {}

async function protectedGateway(record: ConnectRegistration | undefined, signal: AbortSignal, claim: () => void) {
  if (record && !record.gateway) {
    throw new SetupFailure("This older link has no edge authentication. Unlink it and pair again through Cloudflare Access.");
  }
  const version = getCloudflareSetupStorageVersion();
  const setup = await loadCloudflareSetup();
  signal.throwIfAborted();
  if (setup?.gate !== "oauth" || !setup.dnsId || !setup.applicationId || !setup.applicationAud || !setup.teamDomain
    || !setup.verifier.clientId || !setup.verifier.clientSecret || setup.verifier.revoked) {
    throw new SetupFailure("Set up a gateway with browser sign-in under Cloudflare Access on this computer first.");
  }
  const { hostname, applicationId, applicationAud: audience, teamDomain: team, listenPort } = setup;
  if (pendingDnsCheck(setup)) throw new SetupFailure("Wait for DNS propagation before pairing an iPhone.");
  if (record && (record.hostname !== hostname || record.gateway?.applicationId !== applicationId
    || record.gateway.audience !== audience || record.gateway.team !== team)) {
    throw new SetupFailure("The Access application changed. Unlink your phones and pair again.");
  }
  const current = () => getDesktopFederationRuntime().connectGateway(listenPort);
  const gateway = current();
  if (!gateway) throw new Error("Gateway unavailable");
  // Join the running listener's lease. A timer waiting for a listener must
  // neither take ownership of Federation nor persist a lease on every retry.
  claim();
  const endpoint = "https://" + hostname;
  // Check the exact phone route. A policy on the root alone is insufficient.
  const checks = await validateCloudflareBoundary({
    endpoint: endpoint + federationSocketPath, device: true, gate: "oauth", probes: gateway.securityProbes, signal,
    credentials: { accessClientId: setup.verifier.clientId, accessClientSecret: setup.verifier.clientSecret },
  });
  signal.throwIfAborted();
  if (checks.length !== 4 || !checks.every(check => check.passed)) {
    if (checks.length === 4 && checks.every(check => check.passed || check.transient)) {
      throw new Error("Gateway temporarily unavailable");
    }
    throw new SetupFailure("Cloudflare Access could not confirm edge protection for the iPhone route. Check the Access policy and retry.");
  }
  await getCloudflareAccessSignIn().probe(endpoint, signal);
  signal.throwIfAborted();
  const active = () => getCloudflareSetupStorageVersion() === version && current() === gateway;
  if (!active()) throw new Error("Gateway changed during setup");
  return { gateway, active, hostname, policy: { applicationId, audience, team } };
}

class ManagedConnect {
  private state: Status = { linked: false, state: "off" };
  private readonly pairing = new PhonePairing();
  private registration?: ConnectRegistration;
  private pins: Pin[] = [];
  private publicKey?: string;
  private refresh?: () => void;
  private controller?: AbortController;
  private active?: () => boolean;
  private work = Promise.resolve();
  private retry?: NodeJS.Timeout;
  private failures = 0;
  private held = false;
  private stopped = false;

  get status(): Status {
    const record = this.registration;
    if (!record) return this.state;
    const status = { ...this.state, hostname: record.hostname, devices: record.devices };
    const pending = this.pairing.current;
    if (!pending || !this.publicKey || !record.gateway || !this.active?.()) return status;
    const params = new URLSearchParams({ id: record.host, host: record.hostname, key: this.publicKey,
      access: "oauth", team: record.gateway.team,
      name: hostname().slice(0, 64), nonce: pending.nonce, expires: String(pending.expires) });
    return { ...status, invite: { ...pending, url: "pwragent-mobile://pair?" + params } };
  }

  run(request: Action) {
    if (request.action === "connect-unlink") this.cancel();
    const job = this.work.then(() => this.perform(request));
    this.work = job.catch(() => {});
    return job;
  }

  cancel() { this.controller?.abort(); }

  private claim = () => {
    if (!getRuntimeLeaseManager().acquire("federation", "connect").acquired) {
      throw new SetupFailure("Another instance is using Federation for this profile.");
    }
    this.held = true;
  };

  private setRegistration(record?: ConnectRegistration) {
    // Session refresh still checks every pin. Decode the keys once and
    // preserve pin identity for the verifier's per-pin ID digest cache.
    this.pins = (record?.devices ?? []).map(({ key, send }) => ({
      id: "device-" + key, key: Buffer.from(key, "base64url"), scopes: send ? 7n : 3n,
    }));
    this.registration = record;
  }

  private stop() {
    clearTimeout(this.retry);
    this.cancel();
    this.pairing.cancel();
    this.refresh = undefined;
    this.active = undefined;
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
    this.state = { linked: false, state: "off" };
  }

  private async perform(request: Action) {
    if (this.stopped) return;
    const { action } = request;
    if (action === "connect-dismiss") return this.pairing.cancel();
    if (action === "connect-pair" || action === "connect-approve" || action === "connect-revoke") {
      const record = this.registration;
      if (!record || !this.active?.() || this.controller?.signal.aborted || !this.held
        || !getRuntimeLeaseManager().snapshot("federation").leaseHeld) throw new Error("Connect is offline.");
      if (action === "connect-pair") {
        if (this.state.state !== "online" || record.devices.length >= 16) throw new Error("Cannot add a phone.");
        this.pairing.begin();
        return;
      }
      if (!("key" in request)) throw new Error("Device key required.");
      const devices = record.devices.filter(device => device.key !== request.key);
      if (action === "connect-approve") {
        if (typeof request.send !== "boolean" || !this.pairing.consume(request.nonce, request.key)
          || devices.length !== record.devices.length || devices.length >= 16) throw new Error("Pairing expired.");
        devices.push({ key: request.key, send: request.send });
      } else if (devices.length === record.devices.length) return;
      const updated = { ...record, devices };
      await saveConnectRegistration(updated);
      this.setRegistration(updated);
      this.refresh?.();
      return;
    }
    if (action === "connect-status") return;

    let linked = this.state.linked;
    this.stop();
    const controller = this.controller = new AbortController();
    const { signal } = controller;
    try {
      let record = await loadConnectRegistration();
      linked = !!record;
      signal.throwIfAborted();
      if (!record && action !== "connect-gateway") {
        this.state = { linked: false, state: "off" };
        return;
      }
      if (action === "connect-unlink") {
        this.claim();
        await saveConnectRegistration(undefined);
        this.stop();
        this.state = { linked: false, state: "off", detail: record?.gateway
          ? "Phone access removed. Your gateway is unchanged."
          : "Remove the unused DNS record for " + record?.hostname + " and tunnel pwragent-" + record?.host + " in Cloudflare." };
        return;
      }
      try {
        requireSecureStorage();
      } catch {
        throw new SetupFailure("Connect requires secure storage. Use a signed PwrAgent build with OS credential storage enabled.");
      }
      this.state = { linked, state: "starting" };
      const target = await protectedGateway(record, signal, this.claim);
      if (!record) {
        record = { host: randomUUID(), hostname: target.hostname, gateway: target.policy,
          privateKeyPem: generateFederationIdentityKeyPair().privateKeyPem, devices: [] };
        await saveConnectRegistration(record);
        linked = true;
      }
      signal.throwIfAborted();
      if (!target.active()) throw new Error("Gateway changed");
      this.setRegistration(record);
      this.start(record, target, signal);
      this.state = { linked: true, state: "online" };
      this.failures = 0;
    } catch (error) {
      const cancelled = signal.aborted;
      this.stop();
      if (cancelled && !linked) {
        this.state = { linked: false, state: "off" };
        return;
      }
      if (linked && !cancelled && !(error instanceof SetupFailure) && action !== "connect-unlink" && this.failures < 5) {
        this.state = { linked, state: "reconnecting" };
        this.retry = setTimeout(() => void this.run({ action: "connect-retry" }), 2000 * 2 ** this.failures++);
        return;
      }
      this.state = { linked, state: "failed", detail: error instanceof SetupFailure ? error.message
        : "Check that this gateway is online, secure storage is available and Cloudflare Access sign-in is enabled." };
    }
  }

  private start(record: ConnectRegistration, target: Awaited<ReturnType<typeof protectedGateway>>, signal: AbortSignal) {
    const registry = getDesktopBackendRegistry();
    const reads = new ConnectReads({
      index: abort => loadLocalNavigationQueryIndex({ callerReason: "connect", reuseSettledLive: true, signal: abort }),
      read: request => registry.readThread(request),
      replies: {
        ownerId: () => getDesktopFederationRuntime().localFederationInstanceId(),
        get: (scope, lookup) => getDesktopFederationRuntime().getDurableTurnRequest(scope, lookup),
        submit: (scope, request, digest) => getDesktopFederationRuntime().submitDurableTurnRequest(scope, request, undefined, digest),
      },
    });
    const identity = Pwf3IdentityKeyStore.fromPem(record.host, record.privateKeyPem);
    this.publicKey = Buffer.from(identity.key).toString("base64url");
    // A detached route must never consult the replacement gateway's grants.
    const active = () => !signal.aborted && !!this.active?.();
    const attached = target.gateway.attachPhone(record.hostname, {
      identity, origin: "null", signal, handle: reads.handle, closed: reads.closed,
      local: {
        pairing: () => active() && !!this.pairing.current,
        observe: peer => { if (active()) this.pairing.observe(peer); },
        pins: () => active() ? this.pins : [],
        subscribe: refresh => {
          this.refresh = refresh;
          return () => { this.refresh = undefined; };
        },
      },
    });
    this.active = () => attached() && target.active() && getRuntimeLeaseManager().snapshot("federation").leaseHeld;
    let pending: NodeJS.Timeout | undefined;
    const changed = new Set<string>();
    let all = false;
    const unsubscribe = registry.onEvent(event => {
      if (event.federationLocalOnly || event.federationTarget?.scope === "remote") return;
      const { method, params } = event.notification;
      if (method !== "item/completed" && !navigationQueryEventRequiresRefresh(method, params)) return;
      if (method !== "navigation/invalidated") {
        const id = (params as { threadId?: unknown } | undefined)?.threadId;
        if (typeof id !== "string" || changed.size >= 64) all = true;
        else changed.add(JSON.stringify([event.backend, id]));
      }
      pending ??= setTimeout(() => {
        pending = undefined;
        reads.invalidate(all ? undefined : changed);
        changed.clear();
        all = false;
      }, 300);
    });
    const timer = setInterval(() => {
      if (this.active?.()) return;
      this.cancel();
      if (!getRuntimeLeaseManager().snapshot("federation").leaseHeld) {
        this.held = false;
        this.state = { linked: true, state: "failed", detail: "This profile lost its Federation lease." };
      } else void this.run({ action: "connect-retry" });
    }, 2000);
    signal.addEventListener("abort", () => {
      unsubscribe();
      clearInterval(timer);
      clearTimeout(pending);
    }, { once: true });
  }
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

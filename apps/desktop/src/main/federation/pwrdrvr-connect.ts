import { browserLogin } from "@pwragent/federation/pwr-connect/browser-login";
import { ConnectClient, connectOrigin, planRefusal, type PlanRefusal } from "@pwragent/federation/pwr-connect/client";
import type { DeviceRole, Join, Usage } from "@pwragent/federation/pwr-connect/contract";
import { ConnectError } from "@pwragent/federation/pwr-connect/errors";
import { DeviceKey, vouch } from "@pwragent/federation/pwr-connect/key";
import { vouchedPhone } from "@pwragent/federation/pwr-connect/phone";
import { ConnectPresence, type PresenceState } from "@pwragent/federation/pwr-connect/presence";
import { capability, ConnectRendezvous } from "@pwragent/federation/pwr-connect/rendezvous";
import type { QuicOptions } from "@pwragent/federation/pwf3-quic/upgrade";
import { relayStopped } from "@pwragent/federation/pwr-connect/usage";
import type { RelayLink } from "@pwragent/federation/pwf3-transport/shared-relay";
import type {
  PwrDrvrConnectLimit, PwrDrvrConnectNotice, PwrDrvrConnectStatus,
} from "@pwragent/shared/contracts/federation-direct-connections";
import type { PwrDrvrConnectAccount } from "./cloudflare-setup-storage";

/**
 * PwrDrvr Connect: the shared sign-in and rendezvous service. It is not
 * "PwrAgent Connect", which is the phone setup in connect-service.ts.
 *
 * It only adds a route between computers that are already paired, and from an
 * iPhone that is already approved. Nothing here can pair a device or widen what
 * one may do.
 */

/** A test service. Making it the default of a release is the operator's decision. */
export const PWRDRVR_CONNECT_ORIGIN = "https://connect.pwrapps.dev";
/** Stands for this route where the runtime names an endpoint. It is never dialed as an address. */
export const PWRDRVR_CONNECT_ENDPOINT = "pwrdrvr-connect://gateway";
const stunServers = [{ urls: ["stun:stun.cloudflare.com:3478"] }];
// A start or a wake opens the socket and dials at the same moment.
const onlineMs = 10_000;
// Read only while someone looks at Settings. The service limits requests for each address.
const usageMs = 300_000;
const describeMs = 60_000;

/** PwrAgent Connect's phone gateway, while it accepts phones on this route. */
export interface PhoneIngress {
  /** Names the gateway in the directory. The phone looks for it. */
  tag: string;
  /** Approved phone keys, now. */
  keys: () => readonly string[];
  /** Keys that were approved once. Their handshake ends with the removal, and nothing is granted. */
  removed?: () => readonly string[];
  answer: (key: string, join: Join, signal: AbortSignal, quic?: QuicOptions) => Promise<RelayLink>;
}

/** The part of the Federation runtime that is running now. */
export interface PwrDrvrConnectHost {
  name: string;
  roles: DeviceRole[];
  identityPrivateKeyPem: string;
  /** Peers this computer answers. */
  trusted: (identity: string) => boolean;
  /** Peers in either direction, to show which computers are paired. */
  paired: () => ReadonlySet<string>;
  answer: (join: Join, signal: AbortSignal) => Promise<RelayLink>;
  /** Only while the operator lets approved phones use this route. */
  phones?: () => PhoneIngress | undefined;
  /** A dial can work now. */
  online: () => void;
}

export interface PwrDrvrConnectDependencies {
  load: () => Promise<PwrDrvrConnectAccount | undefined>;
  save: (account: PwrDrvrConnectAccount | undefined) => Promise<void>;
  openExternal: (url: string) => Promise<void>;
  origin: () => string;
  changed?: () => void;
  /** Never given a token, address or name. */
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

const platforms: Partial<Record<NodeJS.Platform, string>> = { darwin: "macos", win32: "windows" };
const codeOf = (error: unknown) => error instanceof ConnectError ? error.code : "failed";
/** The service at the address in the settings, unless that is not one. */
function serviceAt(address: string) {
  try {
    return connectOrigin(address);
  } catch {
    return undefined;
  }
}
const limitOf = ({ code: kind, upgradeUrl }: PlanRefusal): PwrDrvrConnectLimit =>
  ({ kind, ...(upgradeUrl ? { upgradeUrl } : {}) });

/**
 * The name of a shared team, or nothing for a personal account. The service
 * calls a personal account "Personal workspace", or sends a generated ID for
 * one nobody named. Neither means anything to a person using PwrAgent.
 */
export function teamName({ id, name }: { id: string; name: string }) {
  const shown = name.trim();
  const unnamed = !shown || shown === id
    || /^(personal|unnamed)( (workspace|space|account))?$/i.test(shown)
    || /^(a-)?[0-9a-f]{16,}$/i.test(shown)
    || /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(shown);
  return unnamed ? undefined : shown;
}

interface SigningIn {
  stopping: AbortController;
  url?: string;
}

interface Active {
  /** Tells the service again what this computer offers, if that changed. */
  describe: () => void;
  /** Leaves no such attempt waiting. */
  stop: () => void;
  client: ConnectClient;
  presence: ConnectPresence;
  rendezvous: ConnectRendezvous<RelayLink>;
  usage?: Usage;
  usageReadAt?: number;
}

/** A directory entry as `status` shows it. Checking its signature once is enough. */
interface Computer {
  name: string;
  self: boolean;
  online: boolean;
  identity?: string;
}

export class PwrDrvrConnect {
  private account?: PwrDrvrConnectAccount;
  private loading?: Promise<void>;
  private origin?: string;
  private saving: Promise<void> = Promise.resolve();
  private client?: ConnectClient;
  private host?: PwrDrvrConnectHost;
  private active?: Active;
  private computers: Computer[] = [];
  /** Directory reads can overtake each other. */
  private directoryReads = 0;
  private directoryShown = 0;
  /** The list on hand is older than the directory. The next `status` reads it again. */
  private directoryStale = false;
  /** In `performance.now()` time. A refused read must not repeat with every `status`. */
  private directoryRetryAt = 0;
  private notice?: PwrDrvrConnectNotice;
  /** Why the last sign-in was refused, when that was the account's plan. */
  private signInLimit?: PwrDrvrConnectLimit;
  private signingIn?: SigningIn;

  constructor(private readonly deps: PwrDrvrConnectDependencies) {}

  private async load() {
    const origin = connectOrigin(this.deps.origin());
    if (origin !== this.origin) {
      this.origin = origin;
      this.deactivate();
      this.client = undefined;
      this.loading = undefined;
      // They tell of the service that was used before.
      this.notice = this.signInLimit = undefined;
    }
    this.loading ??= (async () => {
      await this.saving.catch(() => undefined);
      const account = this.account ?? await this.deps.load();
      // The setting can change again while the key store is slow.
      if (this.origin !== origin) return;
      this.account = account;
      // A login for another service stays stored but is not used.
      this.client = account?.origin === origin ? this.createClient(account) : undefined;
    })().catch(error => {
      // Secure storage can become available later in the same run.
      this.loading = undefined;
      throw error;
    });
    await this.loading;
  }

  private createClient(account: PwrDrvrConnectAccount) {
    return new ConnectClient({
      origin: account.origin, key: DeviceKey.fromPem(account.privateKeyPem), login: account.login,
      changed: login => this.store({ origin: account.origin, privateKeyPem: account.privateKeyPem, login }),
    });
  }

  /** Writes in the order of the changes. The last write is awaited by a sign-in. */
  private store(account: PwrDrvrConnectAccount | undefined) {
    this.account = account;
    const saving = this.saving.catch(() => undefined).then(() => this.deps.save(account));
    this.saving = saving;
    saving.catch(() => this.deps.log?.("PwrDrvr Connect account could not be saved"));
  }

  /** The runtime started. Goes online when this computer is signed in. */
  async attach(host: PwrDrvrConnectHost) {
    this.detach();
    this.host = host;
    const saved = await this.saving.then(() => true, () => false);
    if (this.host !== host) return;
    // Another process may have run Federation since the last read, and changed the account.
    // Only this process has one that could not be stored, or that a sign-in is making.
    if (saved && !this.signingIn) this.account = this.loading = undefined;
    await this.load();
    if (this.host === host) this.activate();
  }

  /** The runtime stopped. Every session of this route ends with it. */
  detach() {
    this.host = undefined;
    this.deactivate();
  }

  private deactivate() {
    const { active } = this;
    this.active = undefined;
    this.computers = [];
    active?.stop();
    active?.presence.stop();
    active?.rendezvous.close();
  }

  private activate() {
    const { client, host } = this;
    if (!client?.login || !host || this.active) return;
    const { workspace } = client.login;
    // What the service was last told about the phone route. A change enrolls again.
    let told: { tag?: string } | undefined;
    let telling: Promise<void> | undefined;
    let again: ReturnType<typeof setTimeout> | undefined;
    const tell = async () => {
      // The gateway can open or change while the service is being told.
      for (;;) {
        const tag = host.phones?.()?.tag;
        if (told && (told.tag === tag || this.active !== active)) return;
        await client.enroll({
          name: host.name, platform: platforms[process.platform] ?? process.platform, roles: host.roles,
          visibility: "private", capabilities: tag ? [capability, tag] : [capability],
          identity: vouch(host.identityPrivateKeyPem, client.key.id, { origin: client.origin, workspace: workspace.id }),
        });
        told = { tag };
      }
    };
    const enrolled = () => {
      const next = telling ? telling.then(tell) : tell();
      const settled = next.catch(() => undefined).then(() => { if (telling === settled) telling = undefined; });
      telling = settled;
      return next;
    };
    const describe = () => {
      clearTimeout(again);
      // Until the first enrollment, the socket's own attempts do this.
      if (!told || this.active !== active) return;
      enrolled().catch(error => {
        this.deps.log?.("PwrDrvr Connect could not be told about the phone route", { code: codeOf(error) });
        // Phones cannot find this computer until the service knows.
        clearTimeout(again);
        if (this.active === active) again = setTimeout(describe, error instanceof ConnectError && error.retryAfterMs || describeMs);
      });
    };
    const presence: ConnectPresence = new ConnectPresence({
      client: {
        key: client.key,
        token: () => client.token(),
        offer: (target, capabilities) => client.offer(target, capabilities),
        session: id => client.session(id), end: id => client.end(id),
        // Enrolling shares the socket's retries.
        openSocket: async (path, protocol, signal) => {
          await enrolled();
          return client.openSocket(path, protocol, signal);
        },
      },
      offered: session => { void rendezvous.offered(session); },
      ended: id => rendezvous.ended(id),
      directory: () => {
        if (this.active !== active) return;
        this.directoryRetryAt = 0;
        // Only Settings shows the list. Reading it for every computer that comes or goes
        // would use up the requests that all computers behind one address share.
        if (this.computers.length) this.directoryStale = true;
        else void this.readDirectory(active);
      },
      state: state => this.moved(active, state),
    });
    const rendezvous = new ConnectRendezvous<RelayLink>({
      api: client, presence, trusted: host.trusted, answer: host.answer,
      phones: {
        admit: session => {
          const scope = { origin: client.origin, workspace: workspace.id };
          const phones = host.phones?.();
          return phones && vouchedPhone(session, [...phones.keys(), ...phones.removed?.() ?? []], scope);
        },
        answer: async (key, join, signal) => {
          const phones = host.phones?.();
          if (!phones) throw new ConnectError("closed");
          return phones.answer(key, join, signal);
        },
      },
      failed: code => this.deps.log?.("PwrDrvr Connect offer was not answered", { code }),
    });
    const active: Active = { client, presence, rendezvous, describe, stop: () => clearTimeout(again) };
    this.active = active;
    presence.start();
  }

  /** The phone gateway opened, closed or has another key. */
  phonesChanged() {
    this.active?.describe();
  }

  private moved(active: Active, state: PresenceState) {
    if (this.active !== active) return;
    this.deps.log?.("PwrDrvr Connect state changed", { state });
    if (state === "signed_out" || state === "device_revoked") {
      this.notice = state;
      // A removed key can never be used again. The next sign-in makes another.
      if (state === "device_revoked") this.forget();
      this.deactivate();
    }
    this.deps.changed?.();
    if (state === "online") this.host?.online();
  }

  private forget() {
    this.client = undefined;
    this.store(undefined);
  }

  private async readDirectory(active: Active) {
    const read = ++this.directoryReads;
    this.directoryStale = false;
    try {
      const devices = await active.client.devices();
      if (this.active !== active || read < this.directoryShown) return;
      this.directoryShown = read;
      this.computers = devices.map(device => ({
        name: device.name, self: device.self, online: device.online, identity: active.client.identityOf(device),
      }));
      this.deps.changed?.();
    } catch (error) {
      if (this.active === active) {
        this.directoryStale = true;
        this.directoryRetryAt = performance.now() + (error instanceof ConnectError ? error.retryAfterMs ?? 0 : 0);
      }
      this.deps.log?.("PwrDrvr Connect directory could not be read", { code: codeOf(error) });
    }
  }

  private async readUsage(active: Active) {
    const now = performance.now();
    if (active.usageReadAt !== undefined && now - active.usageReadAt < usageMs) return;
    active.usageReadAt = now;
    try {
      active.usage = await active.client.usage();
      if (this.active === active) this.deps.changed?.();
    } catch (error) {
      this.deps.log?.("PwrDrvr Connect usage could not be read", { code: codeOf(error) });
    }
  }

  private limit(): PwrDrvrConnectLimit | undefined {
    const { active, client } = this;
    if (!client?.login) return this.signInLimit;
    // A route that is not in use is not held back by anything, and does not try again.
    if (!active) return undefined;
    const upgradeUrl = active.usage?.billing?.upgradeUrl ?? undefined;
    if (client.refusal) return limitOf({ upgradeUrl, ...client.refusal });
    const kind = active.usage && relayStopped(active.usage);
    return kind && { kind, ...(upgradeUrl ? { upgradeUrl } : {}) };
  }

  /** Runs one browser sign-in. Resolves with the outcome, which `status` also shows. */
  async signIn() {
    if (this.signingIn) throw new Error("A PwrDrvr Connect sign-in is already open.");
    const signing: SigningIn = { stopping: new AbortController() };
    this.signingIn = signing;
    this.notice = this.signInLimit = undefined;
    this.deps.changed?.();
    try {
      await this.load();
      if (this.client?.login) return;
      const origin = connectOrigin(this.deps.origin());
      const privateKeyPem = this.account?.origin === origin ? this.account.privateKeyPem : DeviceKey.generate().toPem();
      const client = this.createClient({ origin, privateKeyPem });
      await client.discover();
      signing.stopping.signal.throwIfAborted();
      try {
        await browserLogin(client, url => {
          signing.url = url;
          void this.deps.openExternal(url).catch(() => undefined);
        }, signing.stopping.signal, () => this.saving);
        await this.saving;
        signing.stopping.signal.throwIfAborted();
        if (this.origin !== origin) throw new ConnectError("invalid_origin");
      } catch (error) {
        // Nothing here would use this login, so the service must not keep it.
        await client.signOut().catch(() => undefined);
        throw error;
      }
      this.deactivate();
      this.client = client;
      this.activate();
    } catch (error) {
      const code = codeOf(error);
      this.deps.log?.("PwrDrvr Connect sign-in did not finish", { code });
      if (signing.stopping.signal.aborted) return;
      if (code === "device_revoked") this.forget();
      const refused = planRefusal(error);
      if (refused) this.signInLimit = limitOf(refused);
      else this.notice = code === "device_revoked" ? code
        : code === "expired" ? "sign_in_expired" : code === "denied" ? "sign_in_denied" : "sign_in_failed";
    } finally {
      this.signingIn = undefined;
      this.deps.changed?.();
    }
  }

  cancelSignIn() {
    this.signingIn?.stopping.abort();
  }

  /** The page to open again, while a sign-in waits. */
  get signInUrl() {
    return this.signingIn?.url;
  }

  /** Signs out here even when the service cannot be told. The device key stays. */
  async signOut() {
    await this.load();
    this.notice = this.signInLimit = undefined;
    this.deactivate();
    // Handled from the start: this can fail while the key store is still writing.
    const signedOut = this.client?.signOut().catch(error => {
      this.deps.log?.("PwrDrvr Connect could not be told about the sign-out", { code: codeOf(error) });
    });
    this.deps.changed?.();
    await this.saving;
    await signedOut;
  }

  /** Whether this route can be tried. */
  get available() {
    const state = this.active?.presence.state;
    return state === "connecting" || state === "online" || state === "waiting";
  }

  /** For links that start over a direct WebSocket. Contacts Cloudflare only while signed in. */
  get iceServers() {
    return this.active ? stunServers : [];
  }

  async dial(identity: string, open: (join: Join, signal: AbortSignal) => Promise<RelayLink>, signal: AbortSignal) {
    const { active } = this;
    if (!active) throw new ConnectError("signed_out");
    await online(active.presence, signal);
    return active.rendezvous.dial(identity, open, signal);
  }

  async status(): Promise<PwrDrvrConnectStatus> {
    await this.load().catch(() => undefined);
    const { active, client, host, notice, signingIn } = this;
    if (active && this.directoryStale && performance.now() >= this.directoryRetryAt) void this.readDirectory(active);
    // The service answers this only for a computer that is enrolled.
    if (active?.presence.state === "online") void this.readUsage(active);
    const login = client?.login;
    const team = login && teamName(login.workspace);
    // An address that is not a URL leaves the last service in use. Nothing may link to that one.
    const service = serviceAt(this.deps.origin());
    const limit = service === this.origin ? this.limit() : undefined;
    const paired = this.computers.length ? host?.paired() : undefined;
    return {
      origin: this.deps.origin(),
      account: signingIn ? "signing_in" : login ? "signed_in" : "signed_out",
      ...(team ? { team } : {}),
      ...(service ? { manageUrl: service + "/dashboard" } : {}),
      presence: active?.presence.state ?? "stopped",
      ...(notice ? { notice } : {}),
      ...(limit ? { limit } : {}),
      computers: this.computers.map(({ identity, ...computer }) => (
        { ...computer, paired: identity !== undefined && (paired?.has(identity) ?? false) }
      )),
    };
  }
}

/** Waits while the first connection is under way, but not through an outage. */
async function online(presence: ConnectPresence, signal: AbortSignal) {
  const until = performance.now() + onlineMs;
  while (presence.state === "connecting" && performance.now() < until) {
    signal.throwIfAborted();
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

import { browserLogin } from "@pwragent/federation/pwr-connect/browser-login";
import { ConnectClient, connectOrigin } from "@pwragent/federation/pwr-connect/client";
import type { Device, DeviceRole, Join } from "@pwragent/federation/pwr-connect/contract";
import { ConnectError } from "@pwragent/federation/pwr-connect/errors";
import { DeviceKey, vouch } from "@pwragent/federation/pwr-connect/key";
import { ConnectPresence, type PresenceState } from "@pwragent/federation/pwr-connect/presence";
import { capability, ConnectRendezvous } from "@pwragent/federation/pwr-connect/rendezvous";
import type { RelayLink } from "@pwragent/federation/pwf3-transport/shared-relay";
import type { PwrDrvrConnectAccount } from "./cloudflare-setup-storage";

/**
 * PwrDrvr Connect: the shared sign-in and rendezvous service. It is not
 * "PwrAgent Connect", which is the phone setup in connect-service.ts.
 *
 * It only adds a route between computers that are already paired. Nothing here
 * can pair a computer or widen what a peer may do.
 */

/** A test service. Making it the default of a release is the operator's decision. */
export const PWRDRVR_CONNECT_ORIGIN = "https://connect.pwrapps.dev";
/** Stands for this route where the runtime names an endpoint. It is never dialed as an address. */
export const PWRDRVR_CONNECT_ENDPOINT = "pwrdrvr-connect://gateway";
const stunServers = [{ urls: ["stun:stun.cloudflare.com:3478"] }];
// A start or a wake opens the socket and dials at the same moment.
const onlineMs = 10_000;

export type PwrDrvrConnectNotice = "sign_in_failed" | "sign_in_expired" | "sign_in_denied" | "signed_out" | "device_revoked";

export interface PwrDrvrConnectStatus {
  origin: string;
  account: "signed_out" | "signing_in" | "signed_in";
  /** The service's label for the account. It has no email address to show. */
  workspace?: string;
  presence: PresenceState;
  notice?: PwrDrvrConnectNotice;
  computers: { name: string; self: boolean; online: boolean; paired: boolean }[];
}

/** The part of the Federation runtime that is running now. */
export interface PwrDrvrConnectHost {
  name: string;
  roles: DeviceRole[];
  identityPrivateKeyPem: string;
  /** Peers this computer answers. */
  trusted: (identity: string) => boolean;
  /** Peers in either direction, to show which computers are paired. */
  paired: (identity: string) => boolean;
  answer: (join: Join, signal: AbortSignal) => Promise<RelayLink>;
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

interface SigningIn {
  stopping: AbortController;
  url?: string;
}

interface Active {
  client: ConnectClient;
  presence: ConnectPresence;
  rendezvous: ConnectRendezvous<RelayLink>;
}

export class PwrDrvrConnect {
  private account?: PwrDrvrConnectAccount;
  private loading?: Promise<void>;
  private origin?: string;
  private saving: Promise<void> = Promise.resolve();
  private client?: ConnectClient;
  private host?: PwrDrvrConnectHost;
  private active?: Active;
  private devices: Device[] = [];
  private notice?: PwrDrvrConnectNotice;
  private signingIn?: SigningIn;

  constructor(private readonly deps: PwrDrvrConnectDependencies) {}

  private async load() {
    const origin = connectOrigin(this.deps.origin());
    if (origin !== this.origin) {
      this.origin = origin;
      this.client = undefined;
      this.loading = undefined;
    }
    this.loading ??= (async () => {
      await this.saving.catch(() => undefined);
      const account = this.account ?? await this.deps.load();
      // The setting can change again while the key store is slow.
      if (this.origin !== origin) return;
      this.account = account;
      // A login for another service stays stored but is not used.
      if (account?.origin === origin) this.client = this.createClient(account);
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
    this.devices = [];
    active?.presence.stop();
    active?.rendezvous.close();
  }

  private activate() {
    const { client, host } = this;
    if (!client?.login || !host || this.active) return;
    const { workspace } = client.login;
    let enrolled = false;
    const presence: ConnectPresence = new ConnectPresence({
      client: {
        key: client.key,
        localTime: at => client.localTime(at), token: () => client.token(),
        offer: (target, capabilities) => client.offer(target, capabilities),
        session: id => client.session(id), end: id => client.end(id),
        // Enrolling shares the socket's retries.
        openSocket: async (path, protocol, signal) => {
          if (!enrolled) {
            await client.enroll({
              name: host.name, platform: platforms[process.platform] ?? process.platform, roles: host.roles,
              visibility: "private", capabilities: [capability],
              identity: vouch(host.identityPrivateKeyPem, client.key.id, { origin: client.origin, workspace: workspace.id }),
            });
            enrolled = true;
          }
          return client.openSocket(path, protocol, signal);
        },
      },
      offered: session => { void rendezvous.offered(session); },
      ended: id => rendezvous.ended(id),
      directory: () => { void this.readDirectory(active); },
      state: state => this.moved(active, state),
    });
    const rendezvous = new ConnectRendezvous<RelayLink>({
      api: client, presence, trusted: host.trusted, answer: host.answer,
      failed: code => this.deps.log?.("PwrDrvr Connect offer was not answered", { code }),
    });
    const active: Active = { client, presence, rendezvous };
    this.active = active;
    presence.start();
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
    try {
      const devices = await active.client.devices();
      if (this.active !== active) return;
      this.devices = devices;
      this.deps.changed?.();
    } catch (error) {
      this.deps.log?.("PwrDrvr Connect directory could not be read", { code: codeOf(error) });
    }
  }

  /** Runs one browser sign-in. Resolves with the outcome, which `status` also shows. */
  async signIn() {
    if (this.signingIn) throw new Error("A PwrDrvr Connect sign-in is already open.");
    const signing: SigningIn = { stopping: new AbortController() };
    this.signingIn = signing;
    this.notice = undefined;
    this.deps.changed?.();
    try {
      await this.load();
      if (this.client?.login) return;
      const origin = connectOrigin(this.deps.origin());
      const privateKeyPem = this.account?.origin === origin ? this.account.privateKeyPem : DeviceKey.generate().toPem();
      const client = this.createClient({ origin, privateKeyPem });
      await client.discover();
      signing.stopping.signal.throwIfAborted();
      await browserLogin(client, url => {
        signing.url = url;
        void this.deps.openExternal(url).catch(() => undefined);
      }, signing.stopping.signal);
      await this.saving;
      this.client = client;
      this.activate();
    } catch (error) {
      const code = codeOf(error);
      this.deps.log?.("PwrDrvr Connect sign-in did not finish", { code });
      if (signing.stopping.signal.aborted) return;
      if (code === "device_revoked") this.forget();
      this.notice = code === "device_revoked" ? code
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
    this.notice = undefined;
    this.deactivate();
    const signedOut = this.client?.signOut();
    this.deps.changed?.();
    await this.saving;
    await signedOut?.catch(error => {
      this.deps.log?.("PwrDrvr Connect could not be told about the sign-out", { code: codeOf(error) });
    });
  }

  /** Whether this route can be tried. */
  get available() {
    return this.active !== undefined;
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
    const login = client?.login;
    return {
      origin: this.deps.origin(),
      account: signingIn ? "signing_in" : login ? "signed_in" : "signed_out",
      ...(login ? { workspace: login.workspace.name } : {}),
      presence: active?.presence.state ?? "stopped",
      ...(notice ? { notice } : {}),
      computers: this.devices.map(device => {
        const identity = client?.identityOf(device);
        return {
          name: device.name, self: device.self, online: device.online,
          paired: identity !== undefined && (host?.paired(identity) ?? false),
        };
      }),
    };
  }
}

/** Waits while the first connection is under way, but not through an outage. */
async function online(presence: ConnectPresence, signal: AbortSignal) {
  const until = Date.now() + onlineMs;
  while (presence.state === "connecting" && Date.now() < until) {
    signal.throwIfAborted();
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

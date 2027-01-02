import { SecretCiphertextError } from "../settings/secret-encryption-envelope";
import { secretEncryption } from "../owner-host";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { CloudflareSetupDraft, PhoneRoute } from "@pwragent/shared/contracts/federation-cloudflare";
import { resolveDesktopConfigPath } from "../settings/desktop-config";
import { isSecretStorageDisabledByEnv } from "../settings/desktop-secret-store";
import { pairedDevice, type ConnectDevice } from "@pwragent/shared/contracts/pwf3-phone";
import type { ConnectLogin } from "@pwragent/federation/pwr-connect/client";
import type { CloudflareAccessSession } from "./cloudflare-access-oauth";
import type { CloudflareSetupState } from "./cloudflare-setup-service";

function stateFile(name: string) {
  return path.join(path.dirname(resolveDesktopConfigPath()), "state", name);
}

const SETUP_FILE = "cloudflare-federation.enc";
const SESSION_FILE = "cloudflare-access-session.enc";
const DRAFT_FILE = "cloudflare-federation-draft.json";
const CONNECT_FILE = "connect-personal-v3.enc";

export interface ConnectRegistration {
  host: string;
  hostname: string;
  // Absent on early direct-tunnel registrations. Never reconnect those.
  tailscale?: true;
  direct?: true;
  /** External HTTPS port for Serve (omitted when 443) or listen port for Direct over tailnet. */
  port?: number;
  gateway?: { applicationId: string; audience: string; team: string };
  devices: ConnectDevice[];
  /** Phones removed here, the last ones. They get nothing, but are told so when they come back. */
  removed?: string[];
  privateKeyPem: string;
}

/**
 * Derives the single phone route from a saved registration. Zero or multiple
 * route markers fail closed as an unrecognized legacy link.
 */
export function phoneRegistrationRoute(
  record: Pick<ConnectRegistration, "gateway" | "tailscale" | "direct"> | undefined,
): PhoneRoute | undefined {
  if (!record) return undefined;
  const markers: PhoneRoute[] = [];
  if (record.gateway) markers.push("cloudflare");
  if (record.tailscale === true) markers.push("tailscale-serve");
  if (record.direct === true) markers.push("tailscale-direct");
  return markers.length === 1 ? markers[0] : undefined;
}

export async function hasConnectRegistration(): Promise<boolean> {
  try {
    await fs.access(stateFile(CONNECT_FILE));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return true;
  }
}

export async function loadConnectRegistration(): Promise<ConnectRegistration | undefined> {
  const data = await readOptional(CONNECT_FILE);
  if (!data) return undefined;
  requireSecureStorage();
  const saved = JSON.parse(secretEncryption.decryptString(data)) as ConnectRegistration & { viaOnly?: boolean };
  // Builds 1.6.32 to 1.6.35 could register a computer that phones reached
  // only through another gateway. A phone now reaches it through Federation,
  // so it has no phone route of its own. Drop that mode's other options too.
  if (saved.viaOnly) return undefined;
  const { host, hostname, gateway, privateKeyPem } = saved;
  const port = typeof saved.port === "number" && Number.isInteger(saved.port) && saved.port >= 1 && saved.port <= 65_535
    ? saved.port
    : undefined;
  return {
    host,
    hostname,
    ...(saved.tailscale === true && { tailscale: true as const }),
    ...(saved.direct === true && { direct: true as const }),
    ...(port !== undefined && { port }),
    ...(gateway && { gateway }),
    privateKeyPem,
    devices: saved.devices.map(pairedDevice),
    ...(saved.removed && { removed: saved.removed }),
  };
}

export async function saveConnectRegistration(value?: ConnectRegistration) {
  if (!value) return fs.rm(stateFile(CONNECT_FILE), { force: true });
  requireSecureStorage();
  await writeAtomic(CONNECT_FILE, secretEncryption.encryptString(JSON.stringify(value)));
}

const PWRDRVR_CONNECT_FILE = "pwrdrvr-connect.enc";

/** This install's PwrDrvr Connect device key, and its login while signed in. */
export interface PwrDrvrConnectAccount {
  origin: string;
  privateKeyPem: string;
  login?: ConnectLogin;
}

/**
 * An account that cannot be read, such as one from another computer's keychain,
 * counts as none. Its file stays until a new sign-in replaces it.
 */
export async function loadPwrDrvrConnectAccount(): Promise<PwrDrvrConnectAccount | undefined> {
  const data = await readOptional(PWRDRVR_CONNECT_FILE);
  if (!data) return undefined;
  requireSecureStorage();
  try {
    const account = JSON.parse(secretEncryption.decryptString(data)) as Partial<PwrDrvrConnectAccount> | null;
    if (typeof account?.origin !== "string" || typeof account.privateKeyPem !== "string") return undefined;
    return account as PwrDrvrConnectAccount;
  } catch {
    return undefined;
  }
}

export async function savePwrDrvrConnectAccount(account?: PwrDrvrConnectAccount): Promise<void> {
  if (!account) return fs.rm(stateFile(PWRDRVR_CONNECT_FILE), { force: true });
  requireSecureStorage();
  await writeAtomic(PWRDRVR_CONNECT_FILE, secretEncryption.encryptString(JSON.stringify(account)));
}

let cloudflareSetupStorageVersion = 0;

export function getCloudflareSetupStorageVersion(): number {
  return cloudflareSetupStorageVersion;
}

export type CloudflareAccessVerificationTarget = {
  applicationAud: string;
  teamDomain: string;
};

const VERIFICATION_TARGET_CACHE_TTL_MS = 30_000;

/**
 * Single-flight, version-checked, TTL-bounded in-memory cache of the gateway's
 * Cloudflare Access JWT verification metadata (`applicationAud`, `teamDomain`).
 * Prevents per-request disk reads and OS keychain decryptions when verifying
 * Cloudflare-proxied pairing HTTP requests.
 */
export class CloudflareAccessVerificationTargetCache {
  private cached?: {
    version: number;
    fetchedAt: number;
    target: CloudflareAccessVerificationTarget | undefined;
  };
  private inFlight?: {
    version: number;
    promise: Promise<CloudflareAccessVerificationTarget | undefined>;
  };
  private readonly loadSetup: () => Promise<CloudflareSetupState | undefined>;
  private readonly getVersion: () => number;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly warn?: (message: string) => void;

  constructor(options?: {
    loadSetup?: () => Promise<CloudflareSetupState | undefined>;
    getVersion?: () => number;
    now?: () => number;
    ttlMs?: number;
    warn?: (message: string) => void;
  }) {
    this.warn = options?.warn;
    this.loadSetup = options?.loadSetup ?? loadCloudflareSetup;
    this.getVersion = options?.getVersion ?? getCloudflareSetupStorageVersion;
    this.now = options?.now ?? (() => Date.now());
    this.ttlMs = options?.ttlMs ?? VERIFICATION_TARGET_CACHE_TTL_MS;
  }

  invalidate(): void {
    this.cached = undefined;
    this.inFlight = undefined;
  }

  isCurrent(target: CloudflareAccessVerificationTarget): boolean {
    return this.cached?.target === target && this.cached.version === this.getVersion();
  }

  async resolve(): Promise<CloudflareAccessVerificationTarget | undefined> {
    const version = this.getVersion();
    const now = this.now();
    if (
      this.cached
      && this.cached.version === version
      && now >= this.cached.fetchedAt
      && now - this.cached.fetchedAt < this.ttlMs
    ) {
      return this.cached.target;
    }
    if (this.inFlight?.version === version) return await this.inFlight.promise;
    const pending = this.loadSetup().catch(() => undefined).then(setup => {
      // A save or clear advances the version. Explicit invalidation can
      // replace a pending read even when the version is unchanged.
      if (this.inFlight?.promise !== pending || this.getVersion() !== version) return undefined;
      const target: CloudflareAccessVerificationTarget | undefined =
        setup?.dnsId && setup.applicationId && setup.applicationAud && setup.teamDomain
          ? {
              applicationAud: setup.applicationAud,
              teamDomain: setup.teamDomain,
            }
          : undefined;
      // The management API token only lives in the setup service's memory.
      // Its authenticated audit can repair pre-Access-verification records.
      if (!target && setup?.dnsId) {
        this.warn?.("Cloudflare Access JWT verification is unavailable. Connect a Cloudflare API token and run Audit Cloudflare settings on this gateway.");
      }
      this.cached = { version, fetchedAt: this.now(), target };
      return target;
    }).finally(() => {
      if (this.inFlight?.promise === pending) {
        this.inFlight = undefined;
      }
    });
    this.inFlight = { version, promise: pending };
    return await pending;
  }
}

export function requireSecureStorage() {
  if (!secretEncryption.isEncryptionAvailable()
    || (process.platform === "linux" && secretEncryption.getSelectedStorageBackend?.() === "basic_text")
    || isSecretStorageDisabledByEnv()) {
    throw new Error("Secure storage is unavailable. Use a signed PwrAgent build with OS credential storage enabled.");
  }
}

async function readOptional(name: string): Promise<Buffer | undefined> {
  try { return await fs.readFile(stateFile(name)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

/** Write-then-rename, so a crash never leaves a truncated file in place. */
async function writeAtomic(name: string, data: Buffer | string): Promise<void> {
  const destination = stateFile(name);
  await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally { await handle.close(); }
    await fs.rename(temporary, destination);
  } finally { await fs.rm(temporary, { force: true }); }
}

export async function loadCloudflareSetup(): Promise<CloudflareSetupState | undefined> {
  const data = await readOptional(SETUP_FILE);
  if (!data) return undefined;
  requireSecureStorage();
  try {
    const state = JSON.parse(secretEncryption.decryptString(data)) as CloudflareSetupState;
    // A service-token setup has no certificate authority, so the validator —
    // which every gate has — is what proves the record is complete.
    if (state.version !== 1 || !state.verifier || !Array.isArray(state.clients)) throw new Error();
    return state;
  } catch (error) {
    if (error instanceof SecretCiphertextError) throw error;
    throw new Error("The Cloudflare setup could not be decrypted. Its encrypted data has been preserved.");
  }
}

export async function saveCloudflareSetup(state: CloudflareSetupState): Promise<void> {
  requireSecureStorage();
  await writeAtomic(SETUP_FILE, secretEncryption.encryptString(JSON.stringify(state)));
  cloudflareSetupStorageVersion += 1;
}

/** Forget the gateway setup record. Callers delete what it names in Cloudflare first. */
export async function clearCloudflareSetup(): Promise<void> {
  await fs.rm(stateFile(SETUP_FILE), { force: true });
  cloudflareSetupStorageVersion += 1;
}

/**
 * This instance's own Cloudflare Access sign-in. It holds a refresh token, so
 * it is encrypted like the gateway setup; unlike it, a record that no longer
 * decrypts is simply a signed-out state — signing in again recreates it.
 */
export async function loadCloudflareAccessSession(): Promise<CloudflareAccessSession | undefined> {
  const data = await readOptional(SESSION_FILE);
  if (!data) return undefined;
  requireSecureStorage();
  try {
    const session = JSON.parse(secretEncryption.decryptString(data)) as CloudflareAccessSession;
    return session.version === 1 && typeof session.endpoint === "string" ? session : undefined;
  } catch (error) {
    if (error instanceof SecretCiphertextError) throw error;
    return undefined;
  }
}

export async function saveCloudflareAccessSession(session: CloudflareAccessSession | undefined): Promise<void> {
  if (!session) {
    await fs.rm(stateFile(SESSION_FILE), { force: true });
    return;
  }
  requireSecureStorage();
  await writeAtomic(SESSION_FILE, secretEncryption.encryptString(JSON.stringify(session)));
}

/**
 * The half-finished form. Account and zone IDs, a hostname, and an email list
 * are not secrets, and the API token is never part of a draft, so this is plain
 * JSON: saving a draft must work even where secure storage does not.
 */
export async function loadCloudflareSetupDraft(): Promise<CloudflareSetupDraft | undefined> {
  const data = await readOptional(DRAFT_FILE);
  if (!data) return undefined;
  try { return sanitizeCloudflareDraft(JSON.parse(data.toString("utf8"))); }
  catch { return undefined; }
}

export async function saveCloudflareSetupDraft(draft: CloudflareSetupDraft): Promise<CloudflareSetupDraft> {
  const clean = sanitizeCloudflareDraft(draft);
  await writeAtomic(DRAFT_FILE, JSON.stringify(clean));
  return clean;
}

/**
 * Keeps a draft to the shape and size of what the form can hold. It checks
 * type and length only — a draft is allowed to be wrong; `connect` and
 * `provision` are where values are validated.
 */
export function sanitizeCloudflareDraft(value: unknown): CloudflareSetupDraft {
  const input = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const text = (entry: unknown, max: number) =>
    typeof entry === "string" && entry.trim() ? entry.trim().slice(0, max) : undefined;
  const gate = input.gate === "service-token" || input.gate === "oauth" || input.gate === "mtls" ? input.gate : undefined;
  const emails = Array.isArray(input.emails)
    ? input.emails.map((entry) => text(entry, 254)).filter((entry): entry is string => Boolean(entry)).slice(0, 50)
    : undefined;
  return {
    accountId: text(input.accountId, 64),
    zoneId: text(input.zoneId, 64),
    hostname: text(input.hostname, 253),
    gate,
    emails: emails?.length ? emails : undefined,
  };
}

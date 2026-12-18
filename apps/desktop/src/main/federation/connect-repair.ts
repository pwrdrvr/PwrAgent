import type {
  AccessTeamDomainReadFailure, ConnectRepairStep, ConnectRepairStop, ConnectVerificationField,
} from "@pwragent/shared/contracts/federation-cloudflare";

/** What the one-click iPhone repair reads and drives, by shape, so it stays testable without Electron. */
export type ConnectRepairPort = {
  /** Whether the setup holds an account authorization it can audit with. */
  accountConnected(): Promise<boolean>;
  /** Whether this build can sign in to Cloudflare in the browser. */
  browserAuthorization: boolean;
  authorize(signal: AbortSignal): Promise<void>;
  /** The saved Access values phones lack; undefined when the gateway is not a published sign-in gateway. */
  verification(): Promise<{ missing: readonly ConnectVerificationField[]; teamDomainRead?: AccessTeamDomainReadFailure } | undefined>;
  /** Reads the Access values back from Cloudflare and saves them. Changes nothing in Cloudflare. */
  audit(): Promise<void>;
  linked(): boolean;
  connect(action: "connect-gateway" | "connect-retry"): Promise<void>;
  step(step: ConnectRepairStep): void;
};

/**
 * Take a sign-in gateway that lacks the Access values phones are checked
 * against to a running Connect: sign in only when no account authorization is
 * held (or the operator asked to replace one, or Cloudflare refuses the one
 * held), read the values back, then check Connect. Connect never starts
 * while a value is still missing; the returned reason says why the repair
 * stopped, naming no value.
 */
export async function repairConnect(
  port: ConnectRepairPort,
  options: { reauthorize?: boolean; signal: AbortSignal },
): Promise<ConnectRepairStop | undefined> {
  const { signal } = options;
  let signedIn = false;
  const signIn = async () => {
    if (!port.browserAuthorization) return false;
    port.step("sign-in");
    await port.authorize(signal);
    signedIn = true;
    return true;
  };
  const before = await port.verification();
  if (before?.missing.length) {
    if (options.reauthorize || !await port.accountConnected()) {
      if (!await signIn()) return "account-token";
    }
    signal.throwIfAborted();
    port.step("read");
    try {
      await port.audit();
    } catch (error) {
      // Cloudflare refused a held authorization, which the setup then drops:
      // sign in again once and repeat the read. Any other failure stands.
      if (signedIn || signal.aborted || await port.accountConnected()) throw error;
      if (!await signIn()) return "account-token";
      signal.throwIfAborted();
      port.step("read");
      await port.audit();
    }
    signal.throwIfAborted();
    const after = await port.verification();
    if (after?.missing.length) return after.teamDomainRead ?? "missing";
  }
  signal.throwIfAborted();
  port.step("check");
  await port.connect(port.linked() ? "connect-retry" : "connect-gateway");
  return undefined;
}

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
  verification(): Promise<{ missing: readonly ConnectVerificationField[]; teamDomainRead?: AccessTeamDomainReadFailure; renewBy?: string } | undefined>;
  /** Reads the Access values back from Cloudflare and saves them. Changes nothing in Cloudflare. */
  audit(): Promise<void>;
  /**
   * Checks the gateway in full, extending its validator token if it is still
   * due. Names a failed check before an unextended token, because the token is
   * extended only once every other audit check passes.
   */
  validate(): Promise<"checks" | "renewal" | undefined>;
  linked(): boolean;
  connect(action: "connect-gateway" | "connect-retry"): Promise<void>;
  step(step: ConnectRepairStep): void;
};

/**
 * Take a sign-in gateway that lacks the Access values phones are checked
 * against, or whose validator token is due for renewal, to a running Connect:
 * sign in only when no account authorization is held (or the operator asked to
 * replace one, or Cloudflare refuses the one held), read the values back, then
 * check Connect. Connect never starts while a value is still missing; the
 * returned reason says why the repair stopped, naming no value.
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
  if (before?.missing.length || before?.renewBy) {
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
    // Even a token someone already refreshed in Cloudflare needs the live
    // check: the refused token may have left an earlier check failed.
    if (before?.renewBy || after?.renewBy) {
      const failed = await port.validate();
      // A token that still works opens the route. Failing to extend it early
      // must not hold back the values this repair was run to restore.
      const works = Date.parse(after?.renewBy ?? "") > Date.now();
      if (failed && !(failed === "renewal" && works && before?.missing.length)) return failed;
    }
  }
  signal.throwIfAborted();
  port.step("check");
  await port.connect(port.linked() ? "connect-retry" : "connect-gateway");
  return undefined;
}

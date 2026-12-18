import { runFederationPairingHandshake, type PairingFetch } from "@pwragent/federation/federation-pairing";
import { connectComputerEndpoint } from "@pwragent/shared/federation-pairing";
import type { CloudflareAccessOAuth, CloudflareAccessSession } from "./cloudflare-access-oauth";

type Attempt = {
  owner: number;
  id: string;
  endpoint: string;
  controller: AbortController;
  session?: CloudflareAccessSession;
  timer?: ReturnType<typeof setTimeout>;
};

/** The IPC latch serializes sign-in and claims. Cancellation can interrupt either. */
export class ConnectComputerJoin {
  private attempt?: Attempt;

  constructor(private readonly deps: {
    access: () => Pick<CloudflareAccessOAuth, "signIn" | "cancel">;
    checkClient: (endpoint: string) => Promise<void>;
    enroll: (session: CloudflareAccessSession, invite: string) => Promise<void>;
    fetch?: PairingFetch;
  }) {}

  cancel(owner: number, id: string) {
    const current = this.attempt;
    if (!current || current.owner !== owner || current.id !== id) return;
    this.clear();
    if (!current.session) this.deps.access().cancel();
    current.controller.abort();
  }

  private clear() {
    clearTimeout(this.attempt?.timer);
    this.attempt = undefined;
  }

  async authorize(owner: number, id: string, address: string) {
    const endpoint = connectComputerEndpoint(address);
    if (!endpoint || typeof id !== "string" || !id || id.length > 100) throw new Error("Check the gateway address.");
    if (this.attempt && this.attempt.owner !== owner) throw new Error("Finish pairing in the other window first.");
    this.clear();
    const attempt: Attempt = { owner, id, endpoint, controller: new AbortController() };
    this.attempt = attempt;
    try {
      await this.deps.checkClient(endpoint);
      attempt.controller.signal.throwIfAborted();
      await this.deps.access().signIn(endpoint, { stage: session => { attempt.session = session; } });
      attempt.controller.signal.throwIfAborted();
      if (attempt.session?.endpoint !== endpoint || !attempt.session.accessToken) throw new Error("Sign in to this gateway again.");
      // Do not retain an abandoned browser grant or expose it to the renderer.
      attempt.timer = setTimeout(() => this.cancel(owner, id), 5 * 60_000);
      attempt.timer.unref();
    } catch (error) {
      if (this.attempt === attempt) this.clear();
      if (attempt.controller.signal.aborted) throw new Error("Sign-in cancelled. Nothing was saved.", { cause: error });
      throw error;
    }
  }

  async join(owner: number, id: string, code: string): Promise<string> {
    const attempt = this.attempt;
    if (!attempt || attempt.owner !== owner || attempt.id !== id || !attempt.session?.accessToken
      || (attempt.session.accessExpiresAt ?? Infinity) <= Date.now()) {
      throw new Error("Pairing sign-in expired. Start again to sign in.");
    }
    if (typeof code !== "string" || code.length > 64) throw new Error("Enter the short code shown on the gateway.");
    const { endpoint, controller } = attempt;
    const result = await runFederationPairingHandshake({
      baseUrl: `https://${new URL(endpoint).hostname}/pwragent-federation/pair`,
      code,
      headers: { Authorization: `Bearer ${attempt.session.accessToken}` },
      signal: controller.signal,
      fetchImpl: this.deps.fetch,
    });
    controller.signal.throwIfAborted();
    if (!result.ok) {
      switch (result.errorCode) {
        case "wrong-code":
        case "bad-format": throw new Error("The code didn’t match. Check the code on the gateway and try again.");
        case "locked":
        case "expired":
        case "not-open": throw new Error("This code is closed or expired. Open a new code on the gateway.");
        case "auth-required": throw new Error("Access refused the sign-in. Check the allowed email and start again.");
        case "rate-limited": throw new Error("Too many attempts. Wait a minute and try again.");
        default: throw new Error("Could not reach pairing on this gateway. Check its address and try again.");
      }
    }
    // A valid code alone cannot authorize moving the client to another route.
    const invite = result.invite;
    if (invite.gatewayUrl !== endpoint || invite.gatewayEndpoints?.some(url => url !== endpoint)
      || invite.expiresAt <= Date.now()) {
      throw new Error("The code expired or belongs to another gateway. Check the address and request a new code.");
    }
    await this.deps.checkClient(endpoint);
    controller.signal.throwIfAborted();
    this.clear();
    await this.deps.enroll(attempt.session, result.encodedInvite);
    return endpoint;
  }
}

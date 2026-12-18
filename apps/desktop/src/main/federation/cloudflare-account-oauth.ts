import { randomBytes } from "node:crypto";
import { listenForCallback, pkceChallenge, pkceVerifier } from "./cloudflare-access-oauth";

// Public client registered by the distributor. Never accept a client, redirect
// or scope list from the renderer. Managed OAuth for phones is a separate grant.
declare const __CLOUDFLARE_SETUP_CLIENT_ID__: string;
export const setupClientId = typeof __CLOUDFLARE_SETUP_CLIENT_ID__ === "string" ? __CLOUDFLARE_SETUP_CLIENT_ID__ : "";
const scopes = [
  "zone.read", "dns.write", "zone-access.read", "argotunnel.write",
  "access.write", "access-org.read", "access-service-token.write",
];

export async function authorizeCloudflareAccount(
  open: (url: string) => Promise<void>,
  signal: AbortSignal,
  clientId = setupClientId,
  fetcher: typeof fetch = fetch,
  port = 47839,
): Promise<string> {
  if (!clientId) throw new Error("This build has no Cloudflare OAuth client. Use an account token instead.");
  const state = randomBytes(32).toString("base64url");
  const verifier = pkceVerifier();
  const listener = await listenForCallback(undefined, { port, state });
  const cancel = () => listener.cancel();
  signal.addEventListener("abort", cancel);
  try {
    signal.throwIfAborted();
    const url = new URL("https://dash.cloudflare.com/oauth2/auth");
    url.search = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: listener.redirectUri,
      scope: scopes.join(" "), state, code_challenge_method: "S256", code_challenge: pkceChallenge(verifier),
    }).toString();
    const callback = listener.next(180_000);
    void open(url.href).catch(cancel);
    const { code } = await callback;
    signal.throwIfAborted();
    const grant = await fetcher("https://dash.cloudflare.com/oauth2/token", {
      method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      body: new URLSearchParams({
        grant_type: "authorization_code", code, code_verifier: verifier,
        client_id: clientId, redirect_uri: listener.redirectUri,
      }),
    }).then(async response => {
      if (response.ok) return await response.json() as { access_token?: unknown; token_type?: unknown; scope?: unknown };
    }).catch(() => undefined);
    signal.throwIfAborted();
    if (typeof grant?.access_token !== "string" || typeof grant.token_type !== "string"
      || grant.token_type.toLowerCase() !== "bearer") throw new Error("Cloudflare did not issue a setup token. Sign in again.");
    // OAuth permits omitting scope only when it is identical to the request.
    if (grant.scope !== undefined) {
      const granted = new Set(typeof grant.scope === "string" ? grant.scope.split(" ") : []);
      const missing = scopes.filter(scope => !granted.has(scope));
      if (missing.length) throw new Error(`Cloudflare did not grant ${missing.join(", ")}. Sign in again or use an account token.`);
    }
    return grant.access_token;
  } finally {
    signal.removeEventListener("abort", cancel);
    listener.close();
  }
}

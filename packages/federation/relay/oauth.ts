import { record, type Scope } from "./policy";

const BEARER = /^Bearer [A-Za-z0-9._~-]{16,2048}$/;

/**
 * PwrApps validates its own opaque access token via a private service binding.
 * The relay authorizes a single action using only the returned scoped grant.
 */
export async function authorizeOAuth(
  issuer: Fetcher, request: Request, federation: string, resource: string, action: string | null, scope: Scope,
): Promise<boolean> {
  const authorization = request.headers.get("Authorization");
  if (!authorization || !BEARER.test(authorization)) return false;
  const required = action === "invite" ? `federation:enroll:${scope}`
    : action === "revoke" || action === "status" || action === "members" ? "federation:manage" : undefined;
  if (!required) return false;
  try {
    const response = await issuer.fetch("https://pwrapps-oauth.internal/introspect", {
      method: "POST", headers: { Authorization: authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ resource, federation }),
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return false;
    const grant = record(await response.json());
    return grant?.active === true
      && grant.resource === resource
      && grant.federation === federation
      && typeof grant.exp === "number" && Number.isSafeInteger(grant.exp) && grant.exp > Date.now() / 1000
      && typeof grant.scope === "string" && grant.scope.split(" ").includes(required);
  } catch {
    return false;
  }
}

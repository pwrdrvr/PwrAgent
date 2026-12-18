import type { CloudflareSetupLink } from "@pwragent/shared/contracts/federation-cloudflare";

/**
 * Fixed reference table for `open-link`.
 *
 * `:account`, `:zone`, and `:application` are the only interpolation, filled
 * from setup state, so an operator lands on their own dashboard page rather
 * than a generic one. Cloudflare One lives in the unified dashboard under
 * `dash.cloudflare.com/:account/one/…`; the older `one.dash…/?to=` deep links
 * now land on its overview. Each path mirrors the dashboard's own navigation
 * (Access controls → Service credentials, Networks → Connectors).
 */
export const CLOUDFLARE_LINKS: Record<CloudflareSetupLink, string> = {
  "mtls-docs":
    "https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/mutual-tls-authentication/",
  // The plan comparison, not the docs availability note: that note currently
  // reads "Enterprise and pay-as-you-go", which contradicts the summary of the
  // pull request that added it ("requires a Zero Trust contract plan") and the
  // plan table's own mTLS row. Send operators to the table.
  "mtls-plans": "https://www.cloudflare.com/sase/products/access/",
  "signature-algorithms":
    "https://developers.cloudflare.com/ssl/client-certificates/byo-ca/",
  "service-token-docs":
    "https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/",
  "oauth-docs":
    "https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/",
  "github-login-docs":
    "https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/github/",
  // Mutual TLS is a tab of the service credentials page.
  "dash-mtls": "https://dash.cloudflare.com/:account/one/access-controls/service-credentials",
  "dash-service-tokens": "https://dash.cloudflare.com/:account/one/access-controls/service-credentials",
  // The endpoint's own application; its policies are app-scoped, so they are
  // managed there rather than on the account's reusable Policies page.
  "dash-endpoint-application":
    "https://dash.cloudflare.com/:account/one/access-controls/apps/self-hosted/:application/edit?tab=basic-info",
  "dash-tunnels": "https://dash.cloudflare.com/:account/one/networks/connectors",
  "dash-login-methods": "https://dash.cloudflare.com/:account/one/integrations/identity-providers",
  "dash-zone-overview": "https://dash.cloudflare.com/:account/:zone",
  // Zero Trust's own home: an account without an organization is offered
  // the one-time team setup there.
  "dash-zero-trust": "https://dash.cloudflare.com/:account/one",
  "cloudflared-update-docs":
    "https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/update-cloudflared/",
};

/**
 * A link table entry with its placeholders filled, or the nearest page that
 * needs none of them. Only a well-formed id is interpolated: a draft is
 * unvalidated, and a deep link with a bad placeholder 404s, which is worse than
 * a list page.
 */
export function resolveCloudflareLink(
  template: string,
  ids: { accountId?: string; zoneId?: string; applicationId?: string },
): string {
  const hex = (value: string | undefined) => value && /^[a-f0-9]{32}$/.test(value) ? value : undefined;
  const account = hex(ids.accountId);
  const zone = hex(ids.zoneId);
  const application = ids.applicationId
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(ids.applicationId)
    ? ids.applicationId
    : undefined;
  if (template.includes(":application") && !application) {
    template = "https://dash.cloudflare.com/:account/one/access-controls/apps";
  }
  if ((template.includes(":account") && !account) || (template.includes(":zone") && !zone)) {
    return "https://dash.cloudflare.com/";
  }
  return template
    .replace(":account", account ?? "")
    .replace(":zone", zone ?? "")
    .replace(":application", application ?? "");
}

const CLOUDFLARE_ID = /^[a-f0-9]{32}$/;

/**
 * The dashboard's API-token form, pre-filled with the permissions setup uses.
 *
 * `argotunnel` is Cloudflare Tunnel. Cloudflare publishes no user-token template key for
 * Access: Service Tokens or zone-level Access apps, so the setup's permission
 * list names those for the operator to add. The token is scoped to the first
 * well-formed account and zone id among the candidates — the setup record's,
 * then the form's, then the saved draft's — and to all of them only when none
 * is known; an unvalidated id never narrows it to the wrong place.
 */
export function cloudflareTokenTemplateUrl(
  accountIds: Array<string | undefined>,
  zoneIds: Array<string | undefined>,
): string {
  const first = (ids: Array<string | undefined>) => ids.find((id) => id !== undefined && CLOUDFLARE_ID.test(id));
  const url = new URL("https://dash.cloudflare.com/profile/api-tokens");
  url.searchParams.set("permissionGroupKeys", JSON.stringify([
    { key: "argotunnel", type: "edit" }, { key: "access", type: "edit" },
    { key: "dns", type: "edit" }, { key: "zone", type: "read" },
  ]));
  url.searchParams.set("accountId", first(accountIds) ?? "*");
  url.searchParams.set("zoneId", first(zoneIds) ?? "all");
  url.searchParams.set("name", "PwrAgent Federation setup");
  return url.toString();
}

/**
 * Account templates accept stable permission group IDs, including the two
 * different groups named Access: Apps and Policies. The account picker and
 * resource constraints stay in Cloudflare. User templates only accept keys.
 */
export function cloudflareAccountTokenUrl(mtls: boolean): string {
  const url = new URL("https://dash.cloudflare.com/?to=/:account/api-tokens");
  url.searchParams.set("permissionGroupKeys", JSON.stringify([
    { key: "c07321b023e944ff818fec44d8203567", type: "edit" },
    { key: "1e13c5124ca64b72b1969a67e8829049", type: "edit" }, // Account apps and policies
    { key: "eb258a38ea634c86a0c89da6b27cb6b6", type: "read" }, // Zone apps and policies
    { key: "26bc23f853634eb4bff59983b9064fde", type: "read" }, // Access organization
    { key: mtls ? "29d3afbfd4054af9accdd1118815ed05" : "a1c0fec57cf94af79479a6d827fa518c", type: "edit" },
    { key: "4755a26eedb94da69e1066d98aa820be", type: "edit" },
    { key: "c8fed203ed3043cba015a93ad1616f1f", type: "read" },
  ]));
  url.searchParams.set("name", "PwrAgent Connect setup");
  return url.toString();
}

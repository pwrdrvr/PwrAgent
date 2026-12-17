export interface Platform {
  ACCOUNT_ID: string;
  ZONE_ID: string;
  TUNNEL_DOMAIN: string;
  TUNNEL_API_TOKEN: string;
  ACCESS_TEAM: string;
  ACCESS_AUD: string;
  CONSOLE_ORIGIN: string;
}

export interface Machine {
  id: string;
  key: string;
  label: string;
  hostname: string;
  tunnel?: string;
  dns?: string;
  deleting?: boolean;
  lastChange: number;
  linkedAt: number;
}

// Only the service operator supplies resource IDs and the zone. A host may
// select its loopback port, never a URL or another customer's tunnel.
export class Cloudflare {
  constructor(private readonly env: Platform, private readonly fetcher: typeof fetch = fetch) {}

  private async request<T>(path: string, method = "GET", data?: object): Promise<T> {
    const response = await this.fetcher("https://api.cloudflare.com/client/v4" + path, {
      method, redirect: "manual", signal: AbortSignal.timeout(5000),
      headers: { Authorization: "Bearer " + this.env.TUNNEL_API_TOKEN, "Content-Type": "application/json" },
      body: data && JSON.stringify(data),
    });
    if (response.status === 404 && method === "DELETE") return undefined as T;
    if (!response.ok) throw new Error("Cloudflare operation failed");
    const result = await response.json<{ success: boolean; result: T }>();
    if (!result.success) throw new Error("Cloudflare operation failed");
    return result.result;
  }

  // Recover a lost create response by reconciling the service-generated name
  // and the exact destination. Never update or delete a conflicting DNS row.
  async reconcile(host: Machine, save: () => Promise<void>, port?: number) {
    const tunnels = "/accounts/" + this.env.ACCOUNT_ID + "/cfd_tunnel";
    const records = "/zones/" + this.env.ZONE_ID + "/dns_records";
    const name = "pwragent-" + host.id;
    if (!host.tunnel) {
      const found = await this.request<{ id: string; name: string }[]>(tunnels + "?is_deleted=false&name=" + name);
      if (found.length > 1 || found.some(row => row.name !== name)) throw new Error("Ambiguous tunnel");
      if (!found.length && host.deleting) return;
      const tunnel = found[0] ?? await this.request<{ id: string }>(tunnels, "POST", { name, config_src: "cloudflare" });
      host.tunnel = tunnel.id;
      await save();
    }
    const base = tunnels + "/" + host.tunnel;
    const content = host.tunnel + ".cfargotunnel.com";
    if (!host.deleting) {
      if (!port) throw new Error("Missing port");
      await this.request(base + "/configurations", "PUT", {
        config: { ingress: [
          { hostname: host.hostname, path: "^/v3/fed/ws$", service: "http://127.0.0.1:" + port },
          { service: "http_status:404" },
        ] },
      });
    }
    type RecordRow = { id: string; type: string; name: string; content: string; proxied: boolean };
    const rows = await this.request<RecordRow[]>(records + "?name=" + host.hostname);
    const own = rows.find(row => row.type === "CNAME" && row.name === host.hostname && row.content === content);
    if (host.deleting) {
      if (own && (!host.dns || host.dns === own.id)) await this.request(records + "/" + own.id, "DELETE");
      await this.request(base + "/connections", "DELETE");
      await this.request(base, "DELETE");
      return;
    }
    if (rows.length && (rows.length !== 1 || !own?.proxied)) throw new Error("DNS conflict");
    const dns = own ?? await this.request<RecordRow>(records, "POST", {
      type: "CNAME", name: host.hostname, content, proxied: true, ttl: 1,
    });
    if (host.dns !== dns.id) {
      host.dns = dns.id;
      await save();
    }
    return this.request<string>(base + "/token");
  }
}

const decoder = new TextDecoder();
export function decode(value: string) {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
}

let certs: { issuer: string; keys: (JsonWebKey & { kid: string })[]; until: number } | undefined;

export async function accountFor(request: Request, env: Platform, fetcher: typeof fetch = fetch) {
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token || token.length > 16384 || !env.ACCESS_AUD || !/^[a-z0-9-]+$/.test(env.ACCESS_TEAM)) return;
  const parts = token.split(".");
  if (parts.length !== 3) return;
  const header = JSON.parse(decoder.decode(decode(parts[0])));
  if (header.alg !== "RS256" || typeof header.kid !== "string") return;
  const issuer = "https://" + env.ACCESS_TEAM + ".cloudflareaccess.com";
  if (!certs || certs.issuer !== issuer || Date.now() >= certs.until) {
    const response = await fetcher(issuer + "/cdn-cgi/access/certs", {
      redirect: "manual", signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return;
    const { keys } = await response.json<{ keys: (JsonWebKey & { kid: string })[] }>();
    certs = { issuer, keys, until: Date.now() + 300000 };
  }
  const jwk = certs.keys.find(key => key.kid === header.kid && key.kty === "RSA");
  if (!jwk) return;
  const algorithm = "RSASSA-PKCS1-v1_5";
  const key = await crypto.subtle.importKey("jwk", jwk, { name: algorithm, hash: "SHA-256" }, false, ["verify"]);
  if (!await crypto.subtle.verify(algorithm, key, decode(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]))) return;
  const claims = JSON.parse(decoder.decode(decode(parts[1])));
  const now = Date.now() / 1000;
  if (claims.iss !== issuer || !Array.isArray(claims.aud) || !claims.aud.includes(env.ACCESS_AUD)
    || !Number.isSafeInteger(claims.exp) || claims.exp <= now
    || (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > now))
    || claims.type !== "app" || typeof claims.sub !== "string" || !claims.sub
    || typeof claims.email !== "string" || !claims.email) return;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(issuer + "\0" + claims.sub));
  const account = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return { account, email: claims.email, expires: claims.exp * 1000 };
}

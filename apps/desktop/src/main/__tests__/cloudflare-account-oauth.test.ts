import { createHash } from "node:crypto";
import http from "node:http";
import { expect, it, vi } from "vitest";
import { authorizeCloudflareAccount } from "../federation/cloudflare-account-oauth";
import { cloudflareAccountTokenUrl } from "../federation/cloudflare-links";

function visit(url: URL) {
  return new Promise<number | undefined>((resolve, reject) => {
    http.get(url, response => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
    }).on("error", reject);
  });
}

const required = [
  "zone.read", "dns.write", "zone-access.read", "argotunnel.write",
  "access.write", "access-org.read", "access-service-token.write",
];

it("binds one loopback callback to the setup grant and exchanges its PKCE verifier only at Cloudflare", async () => {
  let authorization!: URL;
  const responses: (number | undefined)[] = [];
  const open = async (href: string) => {
    authorization = new URL(href);
    const params = authorization.searchParams;
    const redirect = new URL(params.get("redirect_uri")!);
    redirect.searchParams.set("state", "wrong");
    redirect.searchParams.set("code", "fixture-code");
    responses.push(await visit(redirect));
    redirect.searchParams.set("state", params.get("state")!);
    await visit(redirect);
  };
  const exchange = vi.fn(async (_url: string | URL | Request, _options?: RequestInit) =>
    Response.json({ access_token: "synthetic", token_type: "Bearer", scope: required.join(" ") }));
  expect(await authorizeCloudflareAccount(open, new AbortController().signal, "client", exchange, 0)).toBe("synthetic");
  expect(responses).toEqual([404]);
  expect(authorization.origin + authorization.pathname).toBe("https://dash.cloudflare.com/oauth2/auth");
  expect(authorization.searchParams.get("scope")?.split(" ").sort()).toEqual([...required].sort());
  expect(authorization.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
  expect(exchange).toHaveBeenCalledOnce();
  const [url, options] = exchange.mock.calls[0];
  expect(url).toBe("https://dash.cloudflare.com/oauth2/token");
  expect(options).toMatchObject({ method: "POST", redirect: "error" });
  const form = options!.body as URLSearchParams;
  expect(Object.fromEntries(form)).toMatchObject({
    code: "fixture-code", grant_type: "authorization_code", client_id: "client",
    redirect_uri: authorization.searchParams.get("redirect_uri"),
  });
  expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"))
    .toBe(authorization.searchParams.get("code_challenge"));
});

it.each(["cancel", "deny", ...required])("never hands an incomplete grant to setup (%s)", async missing => {
  const controller = new AbortController();
  const exchange = vi.fn(async () => Response.json({
    access_token: "do-not-echo", token_type: "Bearer", scope: required.filter(scope => scope !== missing).join(" "),
  }));
  const open = async (href: string) => {
    if (missing === "cancel") return controller.abort();
    const params = new URL(href).searchParams;
    const redirect = new URL(params.get("redirect_uri")!);
    redirect.searchParams.set("state", params.get("state")!);
    redirect.searchParams.set(missing === "deny" ? "error" : "code", "do-not-echo");
    await visit(redirect);
  };
  await expect(authorizeCloudflareAccount(open, controller.signal, "client", exchange, 0))
    .rejects.toThrow(missing === "cancel" ? /cancelled/ : missing === "deny" ? /not granted/ : missing);
  expect(exchange).toHaveBeenCalledTimes(["cancel", "deny"].includes(missing) ? 0 : 1);
});

it("distinguishes a misconfigured registration from declined consent without reflecting callback data", async () => {
  const exchange = vi.fn();
  const open = async (href: string) => {
    const params = new URL(href).searchParams;
    const redirect = new URL(params.get("redirect_uri")!);
    redirect.searchParams.set("state", params.get("state")!);
    redirect.searchParams.set("error", "invalid_scope");
    redirect.searchParams.set("error_description", "The client cannot request scope 'access.write'. do-not-echo");
    await visit(redirect);
  };
  await expect(authorizeCloudflareAccount(open, new AbortController().signal, "client", exchange, 0))
    .rejects.toThrow(/^Cloudflare rejected the permissions registered for this app\. Use an API token instead\.$/);
  expect(exchange).not.toHaveBeenCalled();
});

it.each([true, false])("prefills distinct account and zone permissions and only the chosen credential (mTLS %s)", mtls => {
  const url = new URL(cloudflareAccountTokenUrl(mtls));
  expect(url.origin).toBe("https://dash.cloudflare.com");
  expect(url.searchParams.get("to")).toBe("/:account/api-tokens");
  expect(JSON.parse(url.searchParams.get("permissionGroupKeys")!)).toEqual([
    { key: "c07321b023e944ff818fec44d8203567", type: "edit" },
    { key: "1e13c5124ca64b72b1969a67e8829049", type: "edit" },
    { key: "eb258a38ea634c86a0c89da6b27cb6b6", type: "read" },
    { key: "26bc23f853634eb4bff59983b9064fde", type: "read" },
    { key: mtls ? "29d3afbfd4054af9accdd1118815ed05" : "a1c0fec57cf94af79479a6d827fa518c", type: "edit" },
    { key: "4755a26eedb94da69e1066d98aa820be", type: "edit" },
    { key: "c8fed203ed3043cba015a93ad1616f1f", type: "read" },
  ]);
});

import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { CloudflareSetupService, type CloudflareSetupState } from "../federation/cloudflare-setup-service";
import { CloudflareAccessVerificationTargetCache } from "../federation/cloudflare-setup-storage";
import { CloudflareApi } from "../federation/cloudflare-api";
import { CloudflareOriginProbes } from "../federation/cloudflare-origin-probes";
import * as boundary from "../federation/cloudflare-security-validation";

type Gate = "service-token" | "oauth" | "mtls";

function harness(
  gate: Gate = "service-token",
  emails: string[] = ["Operator@Example.com"],
  Service = CloudflareSetupService,
) {
  let stored: CloudflareSetupState | undefined;
  const calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  const resources = new Map<string, Record<string, unknown>>();
  resources.set(`/accounts/${"a".repeat(32)}/access/organizations`, { auth_domain: "team.cloudflareaccess.com" });
  let tamper = false;
  // A status to answer instead of the fake's own result, once per entry.
  const failures: Array<{ method: string; path: RegExp; status: number }> = [];
  let enabled = true;
  let listening: number | undefined = 47830;
  const api = () => new CloudflareApi("token", async (url, options) => {
    const parsed = new URL(String(url));
    const path = parsed.pathname.replace("/client/v4", "");
    const method = options?.method ?? "GET";
    const body = options?.body ? JSON.parse(String(options.body)) : {};
    calls.push({ method, path, body });
    const failure = failures.findIndex((entry) => entry.method === method && entry.path.test(path));
    if (failure >= 0) {
      const [{ status }] = failures.splice(failure, 1);
      return new Response(JSON.stringify({ success: false, errors: [{ code: status, message: "fake refusal" }] }), { status });
    }
    let result: unknown;
    if (path === "/zones") {
      const start = (Number(parsed.searchParams.get("page")) - 1) * 50;
      result = [...resources.values()].filter(entry => entry.status === "active").slice(start, start + 50);
    }
    else if (path === `/zones/${"b".repeat(32)}`) result = resources.get(path) ?? { id: "b".repeat(32), name: "example.com", status: "active", account: { id: "a".repeat(32) } };
    else if (method === "POST" && /\/service_tokens\/[^/]+\/refresh$/.test(path)) {
      // Refresh restarts the token's own duration and returns no secret.
      const token = path.slice(0, -"/refresh".length);
      const { client_secret: _secret, ...rest } = resources.get(token) ?? {};
      result = { ...rest, expires_at: new Date(Date.now() + 90 * 86_400_000).toISOString() };
      resources.set(token, result as Record<string, unknown>);
    }
    else if (method === "POST") {
      const id = `resource-${resources.size}`;
      result = { id, ...body, ...(path.endsWith("/certificates") ? { expires_on: "2036-01-01" } : {}), ...(path.endsWith("/cfd_tunnel") ? { token: "connector-secret" } : {}),
        // Cloudflare returns the secret exactly once, on create.
        ...(path.endsWith("/service_tokens") ? { client_id: `${id}.access`, client_secret: `secret-${id}`, expires_at: "2036-01-01T00:00:00Z" } : {}),
        // Cloudflare mirrors `domain` into both of these on every self-hosted
        // app. A fake that omits them passes an audit the real API fails.
        ...(path.endsWith("/access/apps") ? { aud: "fixture-aud", destinations: [{ type: "public", uri: body.domain }], self_hosted_domains: [body.domain] } : {}) };
      resources.set(`${path}/${id}`, result as Record<string, unknown>);
    } else if (method === "DELETE") {
      resources.delete(path);
      result = { id: path.split("/").at(-1) };
    } else if (method === "PUT") {
      result = { ...resources.get(path), ...body };
      resources.set(path, result as Record<string, unknown>);
    }
    else if (resources.has(path)) result = resources.get(path);
    else {
      result = [...resources.entries()].filter(([key]) => key.startsWith(`${path}/`) && !key.slice(path.length + 1).includes("/"))
        .map(([, value]) => value);
      if (tamper && path.endsWith("/policies")) result = [{ id: stored?.policyId, decision: "bypass", include: [{ everyone: {} }] }];
    }
    return new Response(JSON.stringify({ success: true, result }), { status: 200 });
  });
  const publishUrl = vi.fn(async () => undefined);
  const unpublishUrl = vi.fn(async () => undefined);
  const startConnector = vi.fn(async () => undefined);
  const stopConnector = vi.fn(async () => undefined);
  const verifyListener = vi.fn(() => new CloudflareOriginProbes());
  const revokeEnrollment = vi.fn(async (_enrollmentId: string) => undefined);
  const service = new Service({
    load: async () => stored ? structuredClone(stored) : undefined,
    save: async (state) => { stored = structuredClone(state); },
    clear: async () => { stored = undefined; },
    api,
    verifyListener,
    listeningPort: () => listening,
    gatewayEnabled: () => enabled,
    connectorInstalled: async () => true,
    connectorRunning: () => false,
    startConnector,
    stopConnector,
    publishUrl,
    unpublishUrl,
    revokeEnrollment,
  });
  return { service, calls, resources, publishUrl, unpublishUrl, startConnector, stopConnector, verifyListener, revokeEnrollment, gate,
    disable: () => { enabled = false; },
    tamper: () => { tamper = true; }, state: () => stored,
    fail: (method: string, path: RegExp, status: number) => { failures.push({ method, path, status }); },
    listenOn: (port: number | undefined) => { listening = port; },
    connect: () => service.connect("x".repeat(40), "a".repeat(32), "b".repeat(32), gate),
    provision: () => service.provision("federation.example.com", 47830, gate, gate === "oauth" ? emails : undefined),
  };
}

it("loads certificate support only when mTLS first needs a credential", async () => {
  vi.resetModules();
  const loaded = vi.fn();
  vi.doMock("../federation/cloudflare-certificates", async (importOriginal) => {
    loaded();
    return importOriginal<typeof import("../federation/cloudflare-certificates")>();
  });
  try {
    const { expiringCloudflareTokens } = await import("../federation/cloudflare-token-expiry");
    const { CloudflareSetupService: Service } = await import("../federation/cloudflare-setup-service");
    for (const gate of ["oauth", "service-token", "mtls"] as const) {
      const h = harness(gate, undefined, Service);
      await h.service.status();
      await h.connect();
      expect(loaded).not.toHaveBeenCalled();
      await h.provision();
      expiringCloudflareTokens(h.state());
      expect(loaded).toHaveBeenCalledTimes(gate === "mtls" ? 1 : 0);
    }
  } finally {
    vi.doUnmock("../federation/cloudflare-certificates");
    vi.resetModules();
  }
});

describe("gateway authorization", () => {
  it("starts the two-minute wait only on publication, including across resume and manual validation", async () => {
    const h = harness("oauth");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await h.connect();
      await h.provision();
      expect(h.state()?.dnsCheckAfter).toBe(now + 120_000);
      expect(h.startConnector).toHaveBeenCalled();
      clock.mockReturnValue(now + 119_999);
      await h.provision();
      expect((await h.service.status()).dnsCheckAfter).toBe(now + 120_000);
      await expect(h.service.validate()).rejects.toThrow(/DNS/);
      clock.mockReturnValue(now + 120_000);
      expect((await h.service.status()).dnsCheckAfter).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  const zone = { id: "b".repeat(32), name: "example.com", status: "active", account: { id: "a".repeat(32), name: "Example" } };
  const token = "synthetic-token".repeat(3);

  it("keeps overdue DNS validation until attempted, even if no pane observed the deadline", async () => {
    const h = harness("oauth");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      await h.connect();
      await h.provision();
      const deadline = h.state()!.dnsCheckAfter!;
      clock.mockReturnValue(deadline + 1);
      expect(await h.service.status()).toMatchObject({ dnsValidationDue: deadline });
      expect(await h.service.status()).toMatchObject({ dnsValidationDue: deadline });
      h.tamper(); // Fail the audit locally, before live probes.
      await h.service.validate();
      expect((await h.service.status()).dnsValidationDue).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  it("refuses an inactive zone on reviewed resume before moving the listener or writing resources", async () => {
    const h = harness("oauth");
    await h.connect();
    h.fail("POST", /dns_records$/, 403);
    await expect(h.provision()).rejects.toThrow();
    const plan = await h.service.planGateway("federation.example.com", ["operator@example.com"]);
    h.resources.set(`/zones/${zone.id}`, { ...zone, status: "pending" });
    const before = structuredClone(h.state());
    const start = h.calls.length;
    await expect(h.service.checkGatewayReview(plan.hostname, plan.emails, plan.reviewKey)).rejects.toThrow(/domain must be active/);
    h.listenOn(47831);
    await expect(h.service.provision(plan.hostname, 47831, "oauth", plan.emails, undefined, plan.teamDomain, plan.reviewKey))
      .rejects.toThrow(/domain must be active/);
    expect(h.calls.slice(start).filter(call => call.method !== "GET")).toEqual([]);
    expect(h.state()).toEqual(before);
  });

  it("discovers one active zone without IDs and reuses the saved scope on reconnect", async () => {
    const h = harness("oauth");
    h.resources.set("zone", zone);
    await h.service.connect(token, "", "", "oauth");
    expect(await h.service.status()).toMatchObject({ connected: true, zoneName: zone.name });
    expect(h.calls.every(call => call.method === "GET")).toBe(true);
    await h.provision();
    h.service.disconnect();
    await h.service.connect(token, "", "", "oauth");
    expect(h.calls.filter(call => call.path === "/zones")).toHaveLength(1);
    expect(JSON.stringify([await h.service.status(), h.state()])).not.toContain(token);
  });

  it.each([1, 2])("drops both pending choices and active grants on cancellation during discovery (%i zones)", async count => {
    const h = harness("oauth");
    h.resources.set("zone", zone);
    if (count === 2) h.resources.set("other", { ...zone, id: "c".repeat(32), name: "other.example" });
    const controller = new AbortController();
    const discovery = h.service.connect(token, "", "", "oauth", controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(discovery).rejects.toThrow(/cancelled/);
    const status = await h.service.status();
    expect(status.connected).toBe(false);
    expect(status.zones).toBeUndefined();
  });

  it("never guesses between zones or accepts choices from an earlier authorization", async () => {
    const h = harness("oauth");
    h.resources.set("zone", zone);
    h.resources.set("other", { ...zone, id: "c".repeat(32), name: "other.example" });
    await h.service.connect(token, "", "", "oauth");
    const choices = (await h.service.status()).zones!;
    expect(choices).toHaveLength(2);
    expect(h.calls.map(call => call.path)).toEqual(["/zones"]);
    await expect(h.provision()).rejects.toThrow();
    await h.service.connect(token, "", "", "oauth");
    await expect(h.service.selectZone(choices[0].key)).rejects.toThrow();
    await h.service.selectZone((await h.service.status()).zones![0].key);
    expect(await h.service.status()).toMatchObject({ connected: true, zoneName: zone.name });
    expect(h.calls.every(call => call.method === "GET")).toBe(true);
  });

  it.each([51, 101, 201])("discovers %i zones with one read per page and probes only the selected account", async count => {
    const h = harness("oauth");
    for (let i = 1; i < count; i++) {
      h.resources.set(String(i), { ...zone, id: i.toString(16).padStart(32, "0"), name: i + ".example" });
    }
    h.resources.set("last", zone);
    await h.service.connect(token, "", "", "oauth");
    const choices = (await h.service.status()).zones!;
    expect(choices).toHaveLength(count);
    expect(h.calls).toHaveLength(Math.ceil(count / 50));
    await h.service.selectZone(choices[count - 1].key);
    expect(h.calls.filter(call => call.path.endsWith("/access/apps"))).toHaveLength(2);
    expect(h.calls).toHaveLength(Math.ceil(count / 50) + 6);
  });

  it("rechecks domain access during review after discovery", async () => {
    const h = harness("oauth");
    await h.connect();
    h.fail("GET", /zones\/[b]{32}$/, 403);
    await expect(h.service.planGateway("federation.example.com", ["me@example.com"])).rejects.toThrow();
    expect(h.calls.every(call => call.method === "GET")).toBe(true);
  });

  it("drops an expired administration grant without disturbing the gateway", async () => {
    const h = harness("oauth");
    await h.connect();
    await h.provision();
    const published = h.state();
    h.fail("GET", /access\/apps$/, 401);
    await expect(h.service.audit()).rejects.toThrow();
    expect((await h.service.status()).connected).toBe(false);
    expect(h.state()).toEqual(published);
    expect(h.stopConnector).not.toHaveBeenCalled();
  });

  it("reviews a saved partial setup without changing the allowlist or minting another validator", async () => {
    const h = harness("oauth");
    await h.connect();
    h.fail("POST", /dns_records$/, 403);
    await expect(h.provision()).rejects.toThrow();
    h.service.disconnect();
    await h.service.connect(token, "", "", "oauth");
    const start = h.calls.length;
    const plan = await h.service.planGateway("federation.example.com", ["other@example.com"]);
    expect(plan.emails).toEqual(["operator@example.com"]);
    expect(h.calls.slice(start).every(call => call.method === "GET")).toBe(true);
    await h.provision();
    expect(h.calls.slice(start).filter(call => call.method === "POST").map(call => call.path))
      .toEqual([`/zones/${zone.id}/dns_records`]);
    await expect(h.service.planGateway(plan.hostname, plan.emails)).rejects.toThrow();
  });

  it("refuses to resume a gateway under a different Access issuer, including changes after review", async () => {
    const h = harness("oauth");
    await h.connect();
    h.fail("POST", /dns_records$/, 403);
    await expect(h.provision()).rejects.toThrow();
    const plan = await h.service.planGateway("federation.example.com", ["operator@example.com"]);
    const start = h.calls.length;
    h.resources.set(`/accounts/${zone.account.id}/access/organizations`, { auth_domain: "other.cloudflareaccess.com" });
    await expect(h.service.planGateway(plan.hostname, plan.emails)).rejects.toThrow(/team domain changed/);
    await expect(h.provision()).rejects.toThrow(/team domain changed/);
    expect(h.calls.slice(start).every(call => call.method === "GET")).toBe(true);
    expect(h.state()?.teamDomain).toBe(plan.teamDomain);
    expect(h.state()?.dnsId).toBeUndefined();
  });

  it("fails the live audit when the saved team no longer matches without silently trusting a different issuer", async () => {
    const h = harness("oauth");
    await h.connect();
    await h.provision();
    h.resources.set(`/accounts/${zone.account.id}/access/organizations`, { auth_domain: "other.cloudflareaccess.com" });
    expect(await h.service.audit()).toContainEqual(expect.objectContaining({
      label: "Access assertion verification", passed: false,
    }));
    expect(h.state()?.teamDomain).toBe("team.cloudflareaccess.com");
  });

  it.each(["new partial", "changed emails", "replaced record"])("rejects a stale gateway review before writing (%s)", async change => {
    const h = harness("oauth");
    await h.connect();
    const hostname = "federation.example.com";
    const partial = async () => {
      h.fail("POST", /dns_records$/, 403);
      await expect(h.provision()).rejects.toThrow();
    };
    if (change !== "new partial") await partial();
    const plan = await h.service.planGateway(hostname, ["different@example.com"]);
    if (change === "new partial") await partial();
    if (change === "changed emails") await h.service.setEmails(["changed@example.com"]);
    if (change === "replaced record") h.state()!.name = "replacement";
    h.listenOn(47831);
    const start = h.calls.length;
    await expect(h.service.provision(hostname, 47831, "oauth", plan.emails, undefined, plan.teamDomain, plan.reviewKey))
      .rejects.toThrow(/review/i);
    expect(h.calls.slice(start).every(call => call.method === "GET")).toBe(true);
    expect(h.state()?.listenPort).toBe(47830);
    expect(h.state()?.dnsId).toBeUndefined();
    h.listenOn(47830);
    const fresh = await h.service.planGateway(hostname, plan.emails);
    await h.service.provision(hostname, 47830, "oauth", fresh.emails, undefined, fresh.teamDomain, fresh.reviewKey);
    expect(h.state()?.dnsId).toBeDefined();
  });

  it("rechecks the reviewed team before creating any resource for a new gateway", async () => {
    const h = harness("oauth");
    await h.connect();
    const plan = await h.service.planGateway("federation.example.com", ["operator@example.com"]);
    h.resources.set(`/accounts/${zone.account.id}/access/organizations`, { auth_domain: "other.cloudflareaccess.com" });
    await expect(h.service.provision(plan.hostname, 47830, "oauth", plan.emails, undefined, plan.teamDomain, plan.reviewKey))
      .rejects.toThrow(/team domain changed/);
    expect(h.calls.every(call => call.method === "GET")).toBe(true);
  });

  it.each(["reconnect", "allowlist", "failed retry"])("keeps failed checks blocking phone pairing after %s", async action => {
    const h = harness("oauth");
    await h.connect();
    await h.provision();
    h.tamper();
    await h.service.audit();
    if (action === "reconnect") await h.connect();
    if (action === "allowlist") await h.service.setEmails(["person@example.com"]);
    if (action === "failed retry") {
      h.fail("GET", /configurations$/, 503);
      await expect(h.service.audit()).rejects.toThrow();
    }
    expect(() => h.service.requirePhonePairingAllowed()).toThrow(/checks failed/);
    expect((await h.service.status()).checks?.some(check => !check.passed)).toBe(true);
  });

  it("requires a live recheck after listener verification throws, even after a passing policy audit", async () => {
    const h = harness("oauth");
    await h.connect();
    await h.provision();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_001);
    const validate = vi.spyOn(boundary, "validateCloudflareBoundary").mockResolvedValue([
      { id: "https-auth", label: "HTTPS", passed: true, detail: "" },
      { id: "https-anon", label: "Anonymous HTTPS", passed: true, detail: "" },
      { id: "wss-auth", label: "WebSocket", passed: true, detail: "" },
      { id: "wss-anon", label: "Anonymous WebSocket", passed: true, detail: "" },
    ]);
    try {
      h.verifyListener.mockImplementationOnce(() => { throw new Error("listener unavailable"); });
      await expect(h.service.validate()).rejects.toThrow("listener unavailable");
      await h.service.audit();
      expect(() => h.service.requirePhonePairingAllowed()).toThrow(/checks failed/);
      expect((await h.service.status()).checks?.some(check => !check.passed)).toBe(true);
      await h.service.validate();
      expect((await h.service.status()).admissionVerified).toBe(true);
      h.service.requirePhonePairingAllowed();
    } finally {
      validate.mockRestore();
      clock.mockRestore();
    }
  });

  it("blocks phone pairing when checks fail or Cloudflare Access is disabled", async () => {
    const h = harness("oauth");
    await h.connect();
    await h.provision();
    h.service.requirePhonePairingAllowed();
    h.disable();
    expect(() => h.service.requirePhonePairingAllowed()).toThrow(/disabled/);
    const other = harness("oauth");
    await other.connect();
    await other.provision();
    other.tamper();
    await other.service.audit();
    expect(() => other.service.requirePhonePairingAllowed()).toThrow(/checks failed/);
  });

  it("blocks provisioning if the gateway was disabled after review", async () => {
    const h = harness("oauth");
    await h.connect();
    await h.service.planGateway("federation.example.com", ["operator@example.com"]);
    h.disable();
    await expect(h.provision()).rejects.toThrow(/disabled/);
    expect(h.calls.every(call => call.method === "GET")).toBe(true);
    expect(h.state()).toBeUndefined();
  });

  it("only reads during review and refuses a competing path added after review", async () => {
    const h = harness("oauth");
    await h.connect();
    const plan = await h.service.planGateway("federation.example.com", ["Operator@Example.com"]);
    expect(plan).toMatchObject({ emails: ["operator@example.com"], teamDomain: "team.cloudflareaccess.com" });
    expect(h.state()).toBeUndefined();
    h.resources.set(`/zones/${zone.id}/access/apps/other`, { id: "other", domain: plan.hostname + "/v3/fed/lite" });
    await expect(h.provision()).rejects.toThrow(/already covers/);
    expect(h.calls.every(call => call.method === "GET")).toBe(true);
  });

  it("does not publish sign-in DNS without an issuer and audience for the gateway", async () => {
    const h = harness("oauth");
    h.resources.set(`/accounts/${zone.account.id}/access/organizations`, {});
    await h.connect();
    await expect(h.provision()).rejects.toThrow();
    expect(h.calls.some(call => call.method === "POST" && call.path.endsWith("/dns_records"))).toBe(false);
  });
});

it("reports missing verification metadata until an authenticated audit backfills it", async () => {
  const h = harness("oauth");
  await h.connect();
  await h.provision();
  h.service.disconnect();
  const state = h.state()!;
  delete state.applicationAud;
  delete state.teamDomain;
  // An older sign-in gateway with no account API token loaded: still connected, only phone verification is missing.
  expect(await h.service.status()).toMatchObject({ accessVerification: { missing: ["audience", "team-domain"] } });
  const requests = h.calls.length;
  const warn = vi.fn();
  let version = 0;
  const cache = new CloudflareAccessVerificationTargetCache({
    loadSetup: async () => h.state(), getVersion: () => version, warn,
  });
  expect(await Promise.all([cache.resolve(), cache.resolve()])).toEqual([undefined, undefined]);
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Audit Cloudflare settings"));
  expect(JSON.stringify(warn.mock.calls)).not.toContain("connector-secret");
  expect(h.calls).toHaveLength(requests);
  const base = "/accounts/" + state.accountId + "/access";
  h.resources.get(base + "/apps/" + state.applicationId)!.aud = "fixture-aud";
  await h.connect();
  // A token that cannot read the Access organization refreshes only the audience.
  h.fail("GET", /\/access\/organizations$/, 403);
  await h.service.audit();
  expect((await h.service.status()).accessVerification).toEqual({ missing: ["team-domain"], teamDomainRead: "refused" });
  h.resources.set(base + "/organizations", { auth_domain: "team.cloudflareaccess.com" });
  const audited = h.calls.length;
  await h.service.audit();
  // The audit only reads: no tunnel, DNS, application, policy or token changes.
  expect(h.calls.slice(audited).filter((call) => call.method !== "GET")).toEqual([]);
  expect(h.state()).toMatchObject({ applicationAud: "fixture-aud", teamDomain: "team.cloudflareaccess.com" });
  expect((await h.service.status()).accessVerification).toEqual({ missing: [] });
  version++;
  expect(await cache.resolve()).toEqual({ applicationAud: "fixture-aud", teamDomain: "team.cloudflareaccess.com" });
  expect(warn).toHaveBeenCalledOnce();
});

// Before this, the audit swallowed the read and every cause read as one hedged
// "check the permission" line: a refusal, an empty Zero Trust account and an
// outage each need a different repair, and only an outage is worth retrying.
it.each([
  { cause: "a refused read", setup: (h: ReturnType<typeof harness>) => h.fail("GET", /\/access\/organizations$/, 403),
    read: "refused", transient: undefined, detail: /refused.*Sign in with Cloudflare to grant that read.*Access: Organizations, Identity Providers, and Groups Read/ },
  { cause: "an outage", setup: (h: ReturnType<typeof harness>) => h.fail("GET", /\/access\/organizations$/, 503),
    read: "unavailable", transient: true, detail: /usually temporary; audit again/ },
  { cause: "an account without Zero Trust",
    setup: (h: ReturnType<typeof harness>) => h.resources.set(`/accounts/${"a".repeat(32)}/access/organizations`, {}),
    read: "no-organization", transient: undefined, detail: /no Zero Trust organization/ },
])("names why the audit could not read the Access team domain ($cause)", async ({ setup, read, transient, detail }) => {
  const h = harness("oauth");
  await h.connect();
  await h.provision();
  delete h.state()!.teamDomain;
  setup(h);
  const check = (await h.service.audit()).find(entry => entry.label === "Access assertion verification");
  expect(check).toMatchObject({ passed: false, detail: expect.stringMatching(detail) });
  expect(check?.transient).toBe(transient);
  expect(check?.detail).not.toMatch(/a{32}|token"|connector-secret/);
  expect((await h.service.status()).accessVerification).toEqual({ missing: ["team-domain"], teamDomainRead: read });
  // A reason belongs to the authorization that produced it.
  h.service.disconnect();
  expect((await h.service.status()).accessVerification).toEqual({ missing: ["team-domain"] });
});

it("fails the audit on an expired authorization instead of reporting a missing team domain", async () => {
  const h = harness("oauth");
  await h.connect();
  await h.provision();
  delete h.state()!.teamDomain;
  h.fail("GET", /\/access\/organizations$/, 401);
  await expect(h.service.audit()).rejects.toThrow(/authorization expired/);
  expect((await h.service.status()).accessVerification).toEqual({ missing: ["team-domain"] });
});

// Both gates ride the same provisioning order, audit, and revocation flow, so
// every one of these runs twice. The credential is the only thing that differs.
// `oauth` has its own block below: it issues no per-client credential, so the
// issue-and-revoke half of this suite does not apply to it.
describe.each<Gate>(["service-token", "mtls"])("Cloudflare provisioning (%s)", (gate) => {
  // Under mTLS the certificate authority is uploaded first; a service-token
  // endpoint has no CA to upload and mints its validator token before this.
  const creates = gate === "mtls"
    ? ["certificates", "apps", "policies", "cfd_tunnel", "dns_records"]
    : ["service_tokens", "apps", "policies", "cfd_tunnel", "dns_records"];

  it("retains the audited verification target immediately after DNS publication", async () => {
    const h = harness(gate);
    await h.connect();
    await h.provision();
    const cache = new CloudflareAccessVerificationTargetCache({
      loadSetup: async () => h.state(), getVersion: () => 1, warn: vi.fn(),
    });
    expect(await cache.resolve()).toEqual({ applicationAud: "fixture-aud", teamDomain: "team.cloudflareaccess.com" });
  });

  it("creates and audits admission before DNS publication, keeps secrets out of later API calls", async () => {
    const h = harness(gate);
    await h.connect();
    await h.provision();
    const mutations = h.calls.filter((call) => call.method === "POST");
    expect(mutations.map((call) => call.path.split("/").at(-1))).toEqual(creates);
    expect(JSON.stringify(h.calls)).not.toContain("PRIVATE KEY");
    expect(h.startConnector).toHaveBeenCalledWith("connector-secret");
    expect(h.publishUrl).toHaveBeenCalledWith("wss://federation.example.com");
    expect((await h.service.audit()).every((check) => check.passed)).toBe(true);
    const status = await h.service.status();
    expect(status.gate).toBe(gate);
    expect(JSON.stringify(status)).not.toContain("connector-secret");
    expect(JSON.stringify(status)).not.toContain("PRIVATE KEY");
    // The validator's own secret must not reach the status projection either.
    const verifierSecret = h.state()?.verifier.clientSecret;
    if (verifierSecret) expect(JSON.stringify(status)).not.toContain(verifierSecret);
    await h.provision();
    expect(h.calls.filter((call) => call.method === "POST")).toHaveLength(creates.length);
  });

  it("does not publish DNS when read-back finds a bypass policy", async () => {
    const h = harness(gate);
    await h.connect();
    h.tamper();
    await expect(h.provision()).rejects.toThrow("audit failed");
    expect(h.calls.some((call) => call.method === "POST" && call.path.endsWith("dns_records"))).toBe(false);
    expect(h.startConnector).not.toHaveBeenCalled();
    expect(h.state()?.applicationId).toBeDefined();
  });

  it("refuses a competing wildcard Access application without changing it", async () => {
    const h = harness(gate);
    h.resources.set(`/accounts/${"a".repeat(32)}/access/apps/existing`, { id: "existing", domain: "*.example.com" });
    await h.connect();
    await expect(h.provision()).rejects.toThrow("already covers");
    // Checked before anything is minted, so a taken name leaves nothing behind
    // to clean up: no validator token, and no local record to start over from.
    expect(h.calls.filter((call) => call.method !== "GET")).toEqual([]);
    expect(h.state()).toBeUndefined();
  });

  it("refuses a hostname that already has DNS before minting anything", async () => {
    const h = harness(gate);
    h.resources.set(`/zones/${"b".repeat(32)}/dns_records/existing`, { id: "existing", name: "federation.example.com" });
    await h.connect();
    await expect(h.provision()).rejects.toThrow("DNS already exists for federation.example.com");
    expect(h.calls.filter((call) => call.method !== "GET")).toEqual([]);
  });

  it("ends the enrolled peer's session when a client is revoked", async () => {
    const h = harness(gate);
    await h.connect();
    await h.provision();
    const client = await h.service.issue("Travel laptop");
    await h.service.recordEnrollment(client.id, "federation-enrollment:one");
    expect(JSON.stringify(await h.service.status())).not.toContain("federation-enrollment:one");
    expect(await h.service.revoke(client.id)).toBe(true);
    // Access checks a credential only when a connection opens; the open one
    // ends only because the peer its file enrolled is revoked.
    expect(h.revokeEnrollment).toHaveBeenCalledWith("federation-enrollment:one");
    const policyUpdate = h.calls.findLastIndex((call) => call.method === "PUT" && call.path.includes("/policies/"));
    expect(policyUpdate).toBeGreaterThan(-1);
  });

  it("does not mutate Cloudflare without local listener ownership", async () => {
    const h = harness(gate);
    await h.connect();
    h.verifyListener.mockImplementation(() => { throw new Error("wrong listener"); });
    await expect(h.provision()).rejects.toThrow("wrong listener");
    expect(h.calls.some((call) => call.method !== "GET")).toBe(false);
  });

  it("admits and revokes each issued client without exposing its secret", async () => {
    const h = harness(gate);
    await h.connect();
    await h.provision();
    const client = await h.service.issue("Travel laptop");
    expect(h.state()?.clients[0].id).toBe(client.id);
    expect((await h.service.audit()).every((check) => check.passed)).toBe(true);
    const secret = client.privateKey ?? client.clientSecret;
    expect(secret).toBeTruthy();
    // The credential's private half is created here and must never be sent to
    // Cloudflare afterwards, nor surface in the renderer-facing projection.
    const callsAfterIssue = JSON.stringify(h.calls.filter((call) => call.method !== "POST" || !call.path.endsWith("/service_tokens")));
    expect(callsAfterIssue).not.toContain(secret);
    expect(JSON.stringify(await h.service.status())).not.toContain(secret);
    // No enrollment was recorded for this client, so no peer was ended, and
    // the revoke says so rather than claiming its session closed.
    expect(await h.service.revoke(client.id)).toBe(false);
    expect(h.revokeEnrollment).not.toHaveBeenCalled();
    expect(h.state()?.clients[0].revoked).toBe(true);
    const policyUpdate = h.calls.filter((call) => call.method === "PUT" && call.path.includes("/policies/")).at(-1);
    expect(JSON.stringify(policyUpdate?.body)).not.toContain(client.id);
    expect(JSON.stringify(policyUpdate?.body)).toContain(h.state()?.verifier.id);
    expect((await h.service.audit()).every((check) => check.passed)).toBe(true);
  });

  it("still requires an API token to issue client credentials", async () => {
    const h = harness(gate);
    await h.connect();
    await h.provision();
    h.service.disconnect();
    const callsBefore = h.calls.length;
    await expect(h.service.issue("Travel laptop")).rejects.toThrow("Connect a Cloudflare API token");
    expect(h.calls).toHaveLength(callsBefore);
    expect(h.state()?.clients).toEqual([]);
  });

  it("refuses to change gate on an existing endpoint", async () => {
    const h = harness(gate);
    await h.connect();
    await h.provision();
    const other: Gate = gate === "mtls" ? "service-token" : "mtls";
    await expect(h.service.provision("federation.example.com", 47830, other))
      .rejects.toThrow("different admission gate");
  });
});

describe("Cloudflare connection permission checks", () => {
  it.each<[Gate, string]>([["service-token", "service_tokens"], ["oauth", "service_tokens"], ["mtls", "certificates"]])(
    "checks only the credential permission the %s gate uses",
    async (gate, expected) => {
      const h = harness(gate);
      await h.connect();
      const credentialReads = h.calls.filter((call) => /\/access\/(certificates|service_tokens)/.test(call.path));
      expect(credentialReads.map((call) => call.path.split("/").at(-1))).toEqual([expected]);
    },
  );
});

describe("Cloudflare hostname suggestion", () => {
  it("suggests the first conventional name nothing in the zone covers", async () => {
    const h = harness();
    // Another profile's endpoint in the same account holds the first choice.
    h.resources.set(`/accounts/${"a".repeat(32)}/access/apps/other`, { id: "other", domain: "federation.example.com" });
    await h.connect();
    expect((await h.service.status()).suggestedHostname).toBe("federation-2.example.com");
  });

  it("suggests nothing once this profile has an endpoint, and a free name again after removal", async () => {
    const h = harness();
    await h.connect();
    expect((await h.service.status()).suggestedHostname).toBe("federation.example.com");
    await h.provision();
    expect((await h.service.status()).suggestedHostname).toBeUndefined();
    await h.service.remove();
    expect((await h.service.status()).suggestedHostname).toBe("federation.example.com");
  });
});

describe("Cloudflare endpoint recovery", () => {
  const account = `/accounts/${"a".repeat(32)}`;

  it("passes the dedicated-app check with Cloudflare's mirrored fields, and fails on a second hostname", async () => {
    const h = harness("service-token");
    await h.connect();
    await h.provision();
    const dedicated = async () => (await h.service.audit()).find((check) => check.label === "Dedicated Access application")?.passed;
    expect(await dedicated()).toBe(true);
    const key = `${account}/access/apps/${h.state()?.applicationId}`;
    const app = h.resources.get(key)!;
    h.resources.set(key, { ...app, destinations: [...(app.destinations as unknown[]), { type: "public", uri: "other.example.com" }] });
    expect(await dedicated()).toBe(false);
    h.resources.set(key, { ...app, self_hosted_domains: ["federation.example.com", "other.example.com"] });
    expect(await dedicated()).toBe(false);
  });

  it("resumes on a moved listener port and points the tunnel at it", async () => {
    const h = harness("service-token");
    await h.connect();
    h.fail("POST", /\/dns_records$/, 500);
    await expect(h.provision()).rejects.toThrow("HTTP 500");
    expect(h.state()?.listenPort).toBe(47830);
    // The first port turned out to belong to another process, so the operator
    // moved the listener. Resume used to refuse outright.
    h.listenOn(47831);
    await h.service.provision("federation.example.com", 47831, "service-token");
    expect(h.state()?.listenPort).toBe(47831);
    expect(h.state()?.dnsId).toBeDefined();
    const ingress = h.calls.filter((call) => call.method === "PUT" && call.path.endsWith("/configurations")).at(-1);
    expect(JSON.stringify(ingress?.body)).toContain("http://127.0.0.1:47831");
    expect((await h.service.audit()).every((check) => check.passed)).toBe(true);
  });

  it("still refuses a different hostname, and names both", async () => {
    const h = harness("service-token");
    await h.connect();
    h.fail("POST", /\/dns_records$/, 500);
    await expect(h.provision()).rejects.toThrow();
    await expect(h.service.provision("other.example.com", 47830, "service-token"))
      .rejects.toThrow("This profile's endpoint is federation.example.com. Resume it, or start over to use other.example.com.");
  });

  it("fails the tunnel origin check when the gateway listens elsewhere", async () => {
    const h = harness("service-token");
    await h.connect();
    await h.provision();
    h.listenOn(47831);
    const origin = (await h.service.audit()).find((check) => check.label === "Tunnel origin");
    expect(origin?.passed).toBe(false);
    expect(origin?.detail).toContain("127.0.0.1:47830, but the gateway listens on 127.0.0.1:47831");
    h.listenOn(undefined);
    expect((await h.service.audit()).find((check) => check.label === "Tunnel origin")?.passed).toBe(false);
  });

  it("lists what a stopped creation left in Cloudflare", async () => {
    const h = harness("service-token");
    await h.connect();
    h.fail("POST", /\/dns_records$/, 500);
    await expect(h.provision()).rejects.toThrow();
    const status = await h.service.status();
    expect(status.listenPort).toBe(47830);
    expect(status.resources).toEqual(["1 service token", "Access application", "Service Auth policy", "Tunnel"]);
  });

  it.each<[Gate, string[]]>([
    ["service-token", ["dns_records", "connections", "cfd_tunnel", "apps", "service_tokens", "service_tokens"]],
    ["oauth", ["dns_records", "connections", "cfd_tunnel", "apps", "service_tokens"]],
    ["mtls", ["dns_records", "connections", "cfd_tunnel", "apps", "certificates"]],
  ])("removes only what the %s setup recorded, DNS first, then forgets it", async (gate, order) => {
    const h = harness(gate);
    await h.connect();
    await h.provision();
    if (gate !== "oauth") await h.service.issue("Travel laptop");
    const unrelated = `${account}/access/apps/unrelated`;
    h.resources.set(unrelated, { id: "unrelated", domain: "other.example.com", type: "self_hosted" });
    const before = h.calls.length;
    await expect(h.service.remove()).resolves.toBe("federation.example.com");
    const deletes = h.calls.slice(before).filter((call) => call.method === "DELETE");
    const kind = (path: string) => {
      const parts = path.split("/");
      return parts.at(-1) === "connections" ? "connections" : parts.at(-2)!;
    };
    expect(deletes.map((call) => kind(call.path))).toEqual(order);
    if (gate === "mtls") {
      // A CA still associated with a hostname cannot be deleted.
      const release = h.calls.slice(before).find((call) => call.method === "PUT" && call.path.includes("/access/certificates/"));
      expect(release?.body).toMatchObject({ associated_hostnames: [] });
    }
    expect(h.resources.has(unrelated)).toBe(true);
    expect(h.stopConnector).toHaveBeenCalled();
    expect(h.unpublishUrl).toHaveBeenCalledWith("wss://federation.example.com");
    expect(h.state()).toBeUndefined();
  });

  it("keeps what a failed removal left, and a retry resumes there", async () => {
    const h = harness("service-token");
    await h.connect();
    await h.provision();
    h.fail("DELETE", /\/access\/apps\/[^/]+$/, 500);
    await expect(h.service.remove()).rejects.toThrow("HTTP 500");
    expect(h.state()?.dnsId).toBeUndefined();
    expect(h.state()?.tunnelId).toBeUndefined();
    expect(h.state()?.applicationId).toBeDefined();
    expect((await h.service.status()).resources).toEqual(["1 service token", "Access application", "Service Auth policy"]);
    // Deleted by hand in the meantime: a 404 means gone, not failure.
    h.fail("DELETE", /\/access\/apps\/[^/]+$/, 404);
    const before = h.calls.length;
    await h.service.remove();
    const retried = h.calls.slice(before).filter((call) => call.method === "DELETE").map((call) => call.path.split("/").at(-2));
    expect(retried).toEqual(["apps", "service_tokens"]);
    expect(h.state()).toBeUndefined();
  });

  it("does not remove anything without a connected account", async () => {
    const h = harness("service-token");
    await h.connect();
    await h.provision();
    h.service.disconnect();
    await expect(h.service.remove()).rejects.toThrow("Connect a Cloudflare API token");
    expect(h.stopConnector).not.toHaveBeenCalled();
    expect(h.state()?.dnsId).toBeDefined();
  });
});

describe("Cloudflare service-token admission", () => {
  it("deletes the Cloudflare token on revoke, because it outlives the policy edit", async () => {
    const h = harness("service-token");
    await h.connect();
    await h.provision();
    const client = await h.service.issue("Travel laptop");
    await h.service.revoke(client.id);
    const deletes = h.calls.filter((call) => call.method === "DELETE");
    expect(deletes.map((call) => call.path.split("/").at(-1))).toEqual([client.id]);
    // The secret is unrecoverable and the token is gone; keeping the copy would
    // be a credential we can neither use nor rotate.
    expect(h.state()?.clients[0].clientSecret).toBeUndefined();
  });

  it("fails the audit when the policy admits a token that no longer exists", async () => {
    const h = harness("service-token");
    await h.connect();
    await h.provision();
    const client = await h.service.issue("Travel laptop");
    expect((await h.service.audit()).every((check) => check.passed)).toBe(true);
    // Deleted in Cloudflare behind our back, leaving the policy naming a
    // credential nothing can present.
    h.resources.delete(`/accounts/${"a".repeat(32)}/access/service_tokens/${client.id}`);
    const checks = await h.service.audit();
    const tokens = checks.find((check) => check.label === "Issued service tokens");
    expect(tokens?.passed).toBe(false);
    expect(checks.find((check) => check.label === "Mandatory service token")?.passed).toBe(true);
  });

  it.each([undefined, "invalid"])("does not extend a token on the saved date alone when the account expiry is %s", async expiresAt => {
    const h = harness("oauth");
    await h.connect();
    await h.provision();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_001);
    const validate = vi.spyOn(boundary, "validateCloudflareBoundary").mockResolvedValue([]);
    try {
      const verifier = h.state()!.verifier;
      verifier.expiresAt = "2020-01-01T00:00:00Z";
      const path = `/accounts/${"a".repeat(32)}/access/service_tokens/${verifier.id}`;
      h.resources.set(path, { ...h.resources.get(path), expires_at: expiresAt });
      h.calls.length = 0;
      await h.service.validate();
      expect(h.calls.filter(call => call.method !== "GET").map(call => call.path)).toEqual([]);
      expect((await h.service.status()).checks).toContainEqual(expect.objectContaining({
        passed: false, detail: expect.stringMatching(/could not confirm.*expiry/i),
      }));
    } finally {
      clock.mockRestore();
      validate.mockRestore();
    }
  });

  it.each([undefined, "invalid"])("renews only an admitted client when the gateway expiry is %s", async expiresAt => {
    const h = harness("service-token");
    await h.connect();
    await h.provision();
    const client = await h.service.issue("Travel laptop");
    const { verifier } = h.state()!;
    const tokens = `/accounts/${"a".repeat(32)}/access/service_tokens`;
    const validator = `${tokens}/${verifier.id}`;
    const laptop = `${tokens}/${client.id}`;
    verifier.expiresAt = "2020-01-01T00:00:00Z";
    h.resources.set(validator, { ...h.resources.get(validator), expires_at: expiresAt });
    h.resources.set(laptop, { ...h.resources.get(laptop), expires_at: verifier.expiresAt });
    h.calls.length = 0;
    await expect(h.service.renewClient(client.id)).resolves.toMatchObject({ id: client.id });
    expect(h.state()!.verifier).toEqual(verifier);
    expect((await h.service.status()).checks).toContainEqual(expect.objectContaining({
      passed: false, detail: expect.stringMatching(/could not confirm.*expiry/i),
    }));
    h.tamper();
    await expect(h.service.renewClient(client.id)).rejects.toThrow(/policy audit/);
    expect(h.calls.filter(call => call.method !== "GET").map(call => call.path)).toEqual([`${laptop}/refresh`]);
  });

  it("reports a failed expiry check consistently when another check prevents renewal", async () => {
    const h = harness("oauth");
    await h.connect();
    await h.provision();
    const path = `/accounts/${"a".repeat(32)}/access/service_tokens/${h.state()!.verifier.id}`;
    h.resources.set(path, { ...h.resources.get(path), expires_at: "2020-01-01T00:00:00Z" });
    h.tamper();
    const check = (await h.service.audit()).find(entry => entry.id === "validator-expiry");
    expect(check).toMatchObject({ passed: false, detail: expect.stringMatching(/has expired/) });
  });

  it("renews the validator exactly when it is due and its policy is proven, changing nothing else", async () => {
    const day = 86_400_000;
    const service = `/accounts/${"a".repeat(32)}/access/service_tokens`;
    const validate = vi.spyOn(boundary, "validateCloudflareBoundary").mockResolvedValue(
      (["https-auth", "https-anon", "wss-auth", "wss-anon"] as const).map(id => ({ id, label: id, passed: true, detail: "" })));
    try {
      await fc.assert(fc.asyncProperty(
        fc.constantFrom<Gate>("oauth", "service-token"),
        fc.integer({ min: -400, max: 400 }).filter(days => days !== 14 && days !== 0),
        // The saved date can lag a refresh someone made in Cloudflare.
        fc.option(fc.integer({ min: -400, max: 400 }).filter(days => days !== 14 && days !== 0), { nil: undefined }),
        fc.boolean(), fc.boolean(),
        async (gate, liveDays, savedDays, tampered, refused) => {
          const h = harness(gate);
          await h.connect();
          await h.provision();
          const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_001);
          try {
            const before = h.state()!;
            const now = Date.now();
            before.verifier.expiresAt = new Date(now + (savedDays ?? liveDays) * day).toISOString();
            const token = `${service}/${before.verifier.id}`;
            h.resources.set(token, { ...h.resources.get(token), expires_at: new Date(now + liveDays * day).toISOString() });
            if (tampered) h.tamper();
            if (refused) h.fail("POST", /\/refresh$/, 400);
            h.calls.length = 0;
            await h.service.validate();

            const due = liveDays < 14 && !tampered;
            const writes = h.calls.filter(call => call.method !== "GET");
            expect(writes.map(call => `${call.method} ${call.path}`)).toEqual(due ? [`POST ${token}/refresh`] : []);
            const after = h.state()!;
            const expected = due && !refused ? 90 : liveDays;
            expect(after.verifier.expiresAt).toBe(new Date(now + expected * day).toISOString());
            // Same credential and application, so no phone or client re-pairs.
            expect({ ...after, verifier: { ...after.verifier, expiresAt: "" } })
              .toEqual({ ...before, verifier: { ...before.verifier, expiresAt: "" } });
            const status = await h.service.status();
            expect(status.admissionVerified).toBe(!tampered && expected > 0);
            expect(status.checks?.find(check => check.id === "validator-expiry")?.passed).toBe(expected > 0);
          } finally {
            clock.mockRestore();
          }
        },
      ), { numRuns: 60, examples: [["oauth", -1, undefined, false, false], ["oauth", 80, -1, false, false]] });
    } finally {
      validate.mockRestore();
    }
  });

  // Pre-fix, the first example passed the audit: a lapsed token still exists.
  it("reports every lapsed client and renews only the one the operator names, never a revoked one", async () => {
    const day = 86_400_000;
    const days = fc.integer({ min: -400, max: 400 }).filter(value => value !== 0 && value !== 14);
    const validate = vi.spyOn(boundary, "validateCloudflareBoundary").mockResolvedValue(
      (["https-auth", "https-anon", "wss-auth", "wss-anon"] as const).map(id => ({ id, label: id, passed: true, detail: "" })));
    try {
      await fc.assert(fc.asyncProperty(
        // `live` is Cloudflare's date, which the saved one can lag.
        fc.array(fc.record({ live: days, saved: days, revoked: fc.boolean() }), { minLength: 1, maxLength: 4 }),
        fc.nat(), fc.boolean(),
        async (clients, pick, refused) => {
          const h = harness("service-token");
          await h.connect();
          await h.provision();
          const service = `/accounts/${"a".repeat(32)}/access/service_tokens`;
          const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_001);
          try {
            const now = Date.now();
            const at = (offset: number) => new Date(now + offset * day).toISOString();
            const ids: string[] = [];
            for (const [index] of clients.entries()) ids.push((await h.service.issue(`Computer ${index}`)).id);
            for (const [index, { revoked }] of clients.entries()) if (revoked) await h.service.revoke(ids[index]);
            for (const [index, { live, saved, revoked }] of clients.entries()) {
              h.state()!.clients[index].expiresAt = at(saved);
              if (!revoked) h.resources.set(`${service}/${ids[index]}`, { ...h.resources.get(`${service}/${ids[index]}`), expires_at: at(live) });
            }
            const lapsed = () => clients.flatMap(({ revoked }, index) =>
              !revoked && Date.parse(h.state()!.clients[index].expiresAt) <= now ? [`Computer ${index}`] : []);
            const expiry = async () => (await h.service.status()).checks?.find(check => check.id === "client-expiry");

            h.calls.length = 0;
            await h.service.validate();
            // A check reads and reports. It never extends a computer's access.
            expect(h.calls.filter(call => call.method !== "GET" && !call.path.includes(h.state()!.verifier.id))).toEqual([]);
            const admitted = clients.some(client => !client.revoked);
            const reported = await expiry();
            expect(reported?.passed).toBe(admitted ? !clients.some(client => !client.revoked && client.live < 0) : undefined);
            for (const name of lapsed()) expect(reported?.detail).toContain(name);
            // One retired laptop neither fails the gateway nor stops the next client.
            expect((await h.service.status()).admissionVerified).toBe(true);
            expect((await h.service.status()).clients.map(client => client.renewalDue ?? false))
              .toEqual(clients.map(client => !client.revoked && client.live < 14));

            const target = pick % clients.length;
            const before = h.state()!;
            if (refused) h.fail("POST", /\/refresh$/, 400);
            h.calls.length = 0;
            const renewed = await h.service.renewClient(ids[target]).then(() => true, () => false);
            const allowed = !clients[target].revoked;
            expect(renewed).toBe(allowed && !refused);
            expect(h.calls.filter(call => call.method !== "GET").map(call => `${call.method} ${call.path}`)).toEqual(allowed ? [`POST ${service}/${ids[target]}/refresh`] : []);
            // Same id, secret and policy, so that computer needs no new setup file.
            expect(h.state()).toEqual({ ...before, clients: before.clients.map((client, index) =>
              index === target && renewed ? { ...client, expiresAt: at(90) } : client) });
            expect((await expiry())?.passed).toBe(admitted ? lapsed().length === 0 : undefined);
          } finally {
            clock.mockRestore();
          }
        },
      ), { numRuns: Number(process.env.MBT_RUNS ?? 20), examples: [
        [[{ live: -1, saved: 90, revoked: false }], 0, false],
        [[{ live: -1, saved: -1, revoked: true }], 0, false],
      ] });
    } finally {
      validate.mockRestore();
    }
  });

  type TokenCommand =
    | { kind: "issue"; fails?: "policy" }
    | { kind: "validate" | "audit" }
    | { kind: "renew" | "revoke"; pick: number; fails?: "policy" | "token" }
    | { kind: "wait"; days: number };
  // The promise: a renewed computer can connect, and what the pane says about
  // lapsed computers matches the list beside it.
  async function replayTokens(commands: TokenCommand[]) {
    const day = 86_400_000;
    const account = `/accounts/${"a".repeat(32)}`;
    const validate = vi.spyOn(boundary, "validateCloudflareBoundary").mockResolvedValue(
      (["https-auth", "https-anon", "wss-auth", "wss-anon"] as const).map(id => ({ id, label: id, passed: true, detail: "" })));
    const start = Date.now();
    let now = start;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const h = harness("service-token");
      await h.connect();
      await h.provision();
      now += 120_001;
      const live = (id: string) => h.resources.get(`${account}/access/service_tokens/${id}`);
      const admitted = (id: string) => JSON.stringify(
        h.resources.get(`${account}/access/apps/${h.state()!.applicationId}/policies/${h.state()!.policyId}`)?.include).includes(`"${id}"`);
      for (const [step, command] of commands.entries()) {
        const { clients } = h.state()!;
        const target = "pick" in command ? clients[command.pick % (clients.length || 1)] : undefined;
        if ("pick" in command && !target) continue;
        if ("fails" in command && command.fails) {
          if (command.fails === "policy") h.fail("PUT", /\/policies\//, 500);
          else h.fail(command.kind === "renew" ? "POST" : "DELETE", /\/service_tokens\//, 500);
        }
        h.calls.length = 0;
        let done = true;
        if (command.kind === "wait") now += command.days * day;
        else if (command.kind === "issue") {
          const issued = await h.service.issue(`Computer ${clients.length}`).catch(() => undefined);
          if (issued) {
            const expires = new Date(now + 90 * day).toISOString();
            h.resources.set(`${account}/access/service_tokens/${issued.id}`, { ...live(issued.id), expires_at: expires });
            h.state()!.clients.at(-1)!.expiresAt = expires;
          }
        } else if (command.kind === "renew") done = await h.service.renewClient(target!.id).then(() => true, () => false);
        else if (command.kind === "revoke") done = await h.service.revoke(target!.id).then(() => true, () => false);
        else await h.service[command.kind]().catch(() => undefined);
        const label = `${step}: ${JSON.stringify(command)}`;
        if (command.kind === "renew") {
          const refreshed = h.calls.some(call => call.path.endsWith(`${target!.id}/refresh`));
          expect({ label, refreshed: refreshed && !admitted(target!.id) }).toEqual({ label, refreshed: false });
          if (done) expect({ label, admitted: admitted(target!.id), expires: live(target!.id)?.expires_at })
            .toEqual({ label, admitted: true, expires: new Date(now + 90 * day).toISOString() });
        }
        const status = await h.service.status();
        const expiry = status.checks?.find(check => check.id === "client-expiry");
        // A check describes when it ran, so time alone may outdate it.
        if (command.kind !== "wait" && expiry && !expiry.passed) {
          const lapsed = status.clients.filter(client => !client.revoked && Date.parse(client.expiresAt) <= now).map(client => client.label);
          const named = status.clients.map(client => client.label).filter(name => new RegExp(`${name}\\b`).test(expiry.detail));
          expect({ label, named }).toEqual({ label, named: lapsed });
        }
      }
    } finally {
      clock.mockRestore();
      validate.mockRestore();
    }
  }

  // Shrunk from failures of the code before each fix.
  it.each<[string, TokenCommand[]]>([
    // Cloudflare refused the policy change, so the token exists but admits nobody.
    ["a computer whose setup stopped before Cloudflare admitted it", [{ kind: "issue", fails: "policy" }, { kind: "renew", pick: 0 }]],
    ["a computer whose revoke stopped halfway", [{ kind: "issue" }, { kind: "revoke", pick: 0, fails: "token" }, { kind: "renew", pick: 0 }]],
    ["a lapsed computer revoked while another check fails", [
      { kind: "issue" }, { kind: "issue" }, { kind: "revoke", pick: 1, fails: "token" }, { kind: "wait", days: 91 }, { kind: "audit" }, { kind: "revoke", pick: 0 }]],
  ])("does not misreport %s", (_name, commands) => replayTokens(commands));

  it("keeps renewals and expiry reports true through any order of issuing, renewing, revoking and failures", async () => {
    const pick = fc.nat(3);
    await fc.assert(fc.asyncProperty(fc.array(fc.oneof(
      { weight: 3, arbitrary: fc.record({ kind: fc.constant("issue" as const), fails: fc.constantFrom(undefined, undefined, "policy" as const) }) },
      fc.constant<TokenCommand>({ kind: "validate" }), fc.constant<TokenCommand>({ kind: "audit" }),
      { weight: 3, arbitrary: fc.record({ kind: fc.constant("renew" as const), pick, fails: fc.constantFrom(undefined, undefined, "token" as const) }) },
      { weight: 2, arbitrary: fc.record({ kind: fc.constant("revoke" as const), pick, fails: fc.constantFrom(undefined, undefined, "policy" as const, "token" as const) }) },
      { weight: 2, arbitrary: fc.record({ kind: fc.constant("wait" as const), days: fc.constantFrom(1, 40, 91) }) },
    ), { minLength: 1, maxLength: 12, size: "max" }), replayTokens), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
  }, process.env.MBT_RUNS ? 600_000 : undefined);

  // Matching each client against every token in the account read 19,525 ids here.
  it("reads each of the account's tokens a fixed number of times, however many clients there are", async () => {
    const h = harness("service-token");
    await h.connect();
    await h.provision();
    const token = await h.service.issue("Computer");
    h.state()!.clients = Array.from({ length: 50 }, (_, index) => ({ ...token, id: `client-${index}` }));
    let reads = 0;
    const rows = Array.from({ length: 400 }, (_, index) => ({
      get id() { reads++; return index < 50 ? `client-${index}` : index === 50 ? h.state()!.verifier.id : `other-${index}`; },
      expires_at: "2036-01-01T00:00:00Z",
    }));
    const list = CloudflareApi.prototype.list;
    const spy = vi.spyOn(CloudflareApi.prototype, "list").mockImplementation(async function (this: CloudflareApi, path: string) {
      return path.endsWith("/access/service_tokens") ? rows : list.call(this, path);
    } as typeof list);
    try {
      await h.service.audit();
    } finally {
      spy.mockRestore();
    }
    expect(reads).toBeLessThanOrEqual(2 * rows.length);
  });

  it("issues a new client while another client's token has lapsed", async () => {
    const h = harness("service-token");
    await h.connect();
    await h.provision();
    const { id } = await h.service.issue("Retired laptop");
    const path = `/accounts/${"a".repeat(32)}/access/service_tokens/${id}`;
    h.resources.set(path, { ...h.resources.get(path), expires_at: "2020-01-01T00:00:00Z" });
    await expect(h.service.issue("New laptop")).resolves.toMatchObject({ label: "New laptop" });
  });

  it("never uploads a certificate authority", async () => {
    const h = harness("service-token");
    await h.connect();
    await h.provision();
    expect(h.calls.some((call) => call.path.includes("/access/certificates") && call.method !== "GET")).toBe(false);
    expect(h.state()?.ca).toBeUndefined();
    expect(h.state()?.certificateId).toBeUndefined();
  });
});

describe("Cloudflare sign-in (oauth) admission", () => {
  const account = `/accounts/${"a".repeat(32)}`;
  const app = (h: ReturnType<typeof harness>) => `${account}/access/apps/${h.state()?.applicationId}`;

  it("enables Managed OAuth and both policies before DNS publication", async () => {
    const h = harness("oauth");
    await h.connect();
    await h.provision();
    const mutations = h.calls.filter((call) => call.method === "POST");
    // Validator token, then a deny-all application, then both policies — all
    // before the tunnel and long before the hostname resolves.
    expect(mutations.map((call) => call.path.split("/").at(-1)))
      .toEqual(["service_tokens", "apps", "policies", "policies", "cfd_tunnel", "dns_records"]);
    const created = mutations.find((call) => call.path.endsWith("/apps"))!.body;
    expect(created.policies).toEqual([]);
    expect(created.oauth_configuration).toMatchObject({
      enabled: true,
      dynamic_client_registration: { enabled: true, allow_any_on_loopback: true, allowed_uris: [] },
    });
    const [identity, service] = mutations.filter((call) => call.path.endsWith("/policies")).map((call) => call.body);
    expect(identity).toMatchObject({ decision: "allow", include: [{ email: { email: "operator@example.com" } }], require: [] });
    // The Service Auth policy admits the validator alone; people sign in.
    expect(service).toMatchObject({ decision: "non_identity", include: [{ service_token: { token_id: h.state()?.verifier.id } }] });
    // Access honors its own session cookie in place of a sign-in until this
    // ends, so it is what bounds a removed person's browser session.
    expect(created.session_duration).toBe("15m");
    // Cloudflare's login page shows this name to the person signing in.
    expect(created.name).toBe("PwrAgent federation · federation.example.com");
    const checks = await h.service.audit();
    expect(checks.every((check) => check.passed)).toBe(true);
    expect(checks.map((check) => check.label)).toEqual(expect.arrayContaining(["Managed OAuth sign-in", "Allowed people", "Validator service token", "Browser session length"]));
    expect((await h.service.status()).emails).toEqual(["operator@example.com"]);
    expect((await h.service.status()).gate).toBe("oauth");
  });

  it("rejects an unusable allowlist before touching Cloudflare", async () => {
    for (const emails of [[], ["not an email"], ["a@b"]]) {
      const h = harness("oauth", emails);
      await h.connect();
      await expect(h.provision()).rejects.toThrow(/email/);
      expect(h.calls.some((call) => call.method !== "GET")).toBe(false);
      expect(h.state()).toBeUndefined();
    }
  });

  it("fails the audit when Managed OAuth is off or allows a third-party redirect", async () => {
    for (const oauth of [
      { ...{ enabled: false }, dynamic_client_registration: { enabled: true, allow_any_on_loopback: true } },
      { enabled: true, dynamic_client_registration: { enabled: true, allow_any_on_loopback: true, allowed_uris: ["https://collector.example.net/*"] } },
      { enabled: true, dynamic_client_registration: { enabled: true, allow_any_on_loopback: false } },
    ]) {
      const h = harness("oauth");
      await h.connect();
      await h.provision();
      h.resources.set(app(h), { ...h.resources.get(app(h)), oauth_configuration: oauth });
      const checks = await h.service.audit();
      expect(checks.find((check) => check.label === "Managed OAuth sign-in")?.passed).toBe(false);
    }
  });

  it("reads the sign-in lifetime a setup file states from the live grant", async () => {
    const h = harness("oauth");
    await h.connect();
    await h.provision();
    // Provisioned at Cloudflare's recommended two weeks.
    await expect(h.service.signInLifetimeMs()).resolves.toBe(336 * 3_600_000);
    // The operator may tune it in the dashboard; the file follows the live value.
    const tuned = { ...(h.resources.get(app(h))!.oauth_configuration as object), grant: { access_token_lifetime: "15m", session_duration: "168h" } };
    h.resources.set(app(h), { ...h.resources.get(app(h)), oauth_configuration: tuned });
    await expect(h.service.signInLifetimeMs()).resolves.toBe(168 * 3_600_000);
    h.resources.set(app(h), { ...h.resources.get(app(h)), oauth_configuration: { ...tuned, grant: {} } });
    await expect(h.service.signInLifetimeMs()).resolves.toBeUndefined();
  });

  it("states no sign-in lifetime for a credential gate", async () => {
    const h = harness("service-token");
    await h.connect();
    await h.provision();
    await expect(h.service.signInLifetimeMs()).resolves.toBeUndefined();
  });

  it("fails the audit when a browser session outlasts a sign-in", async () => {
    for (const duration of ["24h", undefined, "not a duration"]) {
      const h = harness("oauth");
      await h.connect();
      await h.provision();
      h.resources.set(app(h), { ...h.resources.get(app(h)), session_duration: duration });
      const check = (await h.service.audit()).find((entry) => entry.label === "Browser session length");
      expect(check?.passed).toBe(false);
      expect(check?.detail).toContain(duration === undefined ? "24h, its default" : duration);
    }
  });

  it("fails the audit when any other way in appears beside the two policies", async () => {
    const h = harness("oauth");
    await h.connect();
    await h.provision();
    h.resources.set(`${app(h)}/policies/extra`, { id: "extra", decision: "bypass", include: [{ everyone: {} }] });
    const checks = await h.service.audit();
    expect(checks.find((check) => check.label === "Allowed people")?.passed).toBe(false);
    expect(checks.find((check) => check.label === "Validator service token")?.passed).toBe(false);
  });

  it("replaces the allowlist in Cloudflare first, then locally", async () => {
    const h = harness("oauth");
    await h.connect();
    await h.provision();
    h.verifyListener.mockImplementation(() => { throw new Error("listener unavailable"); });
    await h.service.setEmails(["second@example.com", "SECOND@example.com", "third@example.com"]);
    const update = h.calls.filter((call) => call.method === "PUT" && call.path.endsWith(`/policies/${h.state()?.identityPolicyId}`)).at(-1);
    expect(update?.body.include).toEqual([{ email: { email: "second@example.com" } }, { email: { email: "third@example.com" } }]);
    expect(h.state()?.emails).toEqual(["second@example.com", "third@example.com"]);
    expect((await h.service.audit()).every((check) => check.passed)).toBe(true);
    await expect(h.service.setEmails([])).rejects.toThrow("at least one email");
    expect(h.state()?.emails).toEqual(["second@example.com", "third@example.com"]);
  });

  it.each([true, false])("shares sign-in setups locally with API connected=%s", async (connected) => {
    const h = harness("oauth");
    await h.connect();
    await h.provision();
    if (!connected) h.service.disconnect();
    await expect(h.service.issue("Travel laptop")).rejects.toThrow("sign in as themselves");
    const callsBefore = h.calls.length;
    const stateBefore = structuredClone(h.state());
    await expect(h.service.assertShareable()).resolves.toMatchObject({ gate: "oauth" });
    expect(h.calls).toHaveLength(callsBefore);
    expect(h.state()).toEqual(stateBefore);
    expect(h.verifyListener).toHaveBeenLastCalledWith(47830);
    // Explicit audits remain available and require the administration token.
    if (!connected) await expect(h.service.audit()).rejects.toThrow("Connect a Cloudflare API token");
  });

  it.each(["dnsId", "applicationId", "identityPolicyId", "tunnelId", "tunnelToken"] as const)(
    "refuses a sign-in hand-off when the saved endpoint lacks %s", async (field) => {
      const h = harness("oauth");
      await h.connect();
      await h.provision();
      h.service.disconnect();
      delete h.state()![field];
      await expect(h.service.assertShareable()).rejects.toThrow("Complete endpoint creation");
    },
  );

  it("still requires the local gateway listener for sign-in hand-offs", async () => {
    const h = harness("oauth");
    await h.connect();
    await h.provision();
    h.service.disconnect();
    h.verifyListener.mockImplementation(() => { throw new Error("wrong listener"); });
    await expect(h.service.assertShareable()).rejects.toThrow("wrong listener");
  });

  it("keeps the allowlist out of the other gates", async () => {
    const h = harness("service-token");
    await h.connect();
    await h.provision();
    await expect(h.service.setEmails(["a@example.com"])).rejects.toThrow("Only a sign-in endpoint");
    expect(h.calls.some((call) => call.body && JSON.stringify(call.body).includes("oauth_configuration"))).toBe(false);
  });
});

describe("Cloudflare API failure reporting", () => {
  const account = "a".repeat(32);
  const respond = (status: number, payload: unknown) =>
    new CloudflareApi("secret-token", async () =>
      new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } }));

  it("names the plan entitlement and the token scope when the CA upload is refused", async () => {
    const api = respond(403, { success: false, errors: [{ code: 10000, message: "Authentication error" }] });
    // The operator needs to know a 403 here has two candidate causes; the old
    // message named only the token, which sends them re-scoping a token that
    // was never the problem.
    await expect(api.request(`/accounts/${account}/access/certificates`, "POST", {}))
      .rejects.toThrow(/Authentication error \(code 10000\).*Contract \(Enterprise\) Zero Trust plan.*Mutual TLS Certificates/s);
  });

  it("explains a quota-zero refusal rather than passing on \"maximum reached\"", async () => {
    // Measured against a non-contract account with an empty Mutual TLS list.
    // Verbatim, this message sends an operator looking for certificates to
    // delete when they have none.
    const api = respond(400, {
      success: false,
      errors: [{ code: 12130, message: "access.api.error.invalid_request: maximum number of certificates has been reached" }],
    });
    const failure = await api.request(`/accounts/${account}/access/certificates`, "POST", {})
      .then(() => undefined, (error: Error) => error.message);
    expect(failure).toContain("maximum number of certificates has been reached");
    expect(failure).toContain("quota is zero");
    expect(failure).toContain("lists no certificates");
    // The generic plan/token sentence would contradict the specific one.
    expect(failure).not.toContain("Confirm the plan before re-scoping");
  });

  it("reports Cloudflare's own reason for an ordinary failure", async () => {
    const api = respond(400, { success: false, errors: [{ code: 1004, message: "DNS record already exists" }] });
    await expect(api.request(`/zones/${account}/dns_records`, "POST", {}))
      .rejects.toThrow("DNS record already exists (code 1004)");
  });

  it("does not attach the plan hint to unrelated paths", async () => {
    const api = respond(403, { success: false, errors: [{ code: 10000, message: "Authentication error" }] });
    await expect(api.request(`/accounts/${account}/cfd_tunnel`, "POST", {}))
      .rejects.toThrow(/^(?!.*Zero Trust plan).*Authentication error/s);
  });

  it("omits an echoed long authorization grant before truncating diagnostics", async () => {
    const grant = "synthetic-secret-".repeat(24);
    const api = new CloudflareApi(grant, async () => Response.json({
      success: false, errors: [{ message: "Rejected " + grant }],
    }, { status: 403 }));
    await expect(api.list("/zones?status=active")).rejects.toThrow(/^(?!.*synthetic-secret)/s);
  });

  it("never reflects the bearer token back into a message", async () => {
    const api = respond(403, { success: false, errors: [{ code: 10000, message: "Bad token secret-token" }] });
    await expect(api.request(`/accounts/${account}/access/certificates`))
      .rejects.toThrow(/^(?!.*secret-token)/s);
  });

  it("falls back to the status when the body is not Cloudflare JSON", async () => {
    const api = new CloudflareApi("secret-token", async () => new Response("<html>502</html>", { status: 502 }));
    await expect(api.request(`/accounts/${account}/access/apps`))
      .rejects.toThrow("Cloudflare API returned HTTP 502. Check token permissions and account access.");
  });
});

it.each([
  ["save", "old"], ["save", "new"], ["clear", "old"], ["clear", "new"], ["invalidate", "old"], ["invalidate", "new"],
] as const)("isolates concurrent verification reads across %s when %s finishes first", async (change, order) => {
  let version = 0;
  const old = Promise.withResolvers<CloudflareSetupState>();
  const target = (applicationAud: string): CloudflareSetupState => ({
    version: 1, accountId: "account", zoneId: "zone", zoneName: "example.com", hostname: "edge.example.com",
    listenPort: 47830, name: "gateway", verifier: { id: "v", label: "v", expiresAt: "", revoked: false },
    clients: [], dnsId: "dns", applicationId: "app", teamDomain: "team.cloudflareaccess.com", applicationAud,
  });
  const next = change === "clear" ? undefined : target("new");
  const fresh = Promise.withResolvers<CloudflareSetupState | undefined>();
  const loadSetup = vi.fn(() => fresh.promise).mockImplementationOnce(() => old.promise);
  const cache = new CloudflareAccessVerificationTargetCache({ loadSetup, getVersion: () => version });
  const first = cache.resolve();
  if (change === "invalidate") cache.invalidate();
  else version++;
  const second = cache.resolve();
  expect(loadSetup).toHaveBeenCalledTimes(2);
  // Finishing the old load must neither evict the current flight nor
  // overwrite an already cached result. Later readers share the new load.
  if (order === "old") {
    old.resolve(target("old"));
    await first;
  } else {
    fresh.resolve(next);
    await second;
  }
  const third = cache.resolve();
  if (order === "old") fresh.resolve(next);
  else old.resolve(target("old"));
  const [a, b] = await Promise.all([second, third]);
  const latest = next?.applicationAud;
  expect({
    superseded: (await first)?.applicationAud, burst: [a?.applicationAud, b?.applicationAud],
    cached: (await cache.resolve())?.applicationAud, reads: loadSetup.mock.calls.length,
  }).toEqual({ superseded: undefined, burst: [latest, latest], cached: latest, reads: 2 });
});

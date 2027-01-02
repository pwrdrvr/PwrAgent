import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { ConnectClient, connectOrigin, type ConnectLogin } from "../client";
import { ConnectError } from "../errors";
import { DeviceKey } from "../key";

const origin = "https://connect.example.com";
const workspace = { id: "0".repeat(32), name: "Home" };
const key = DeviceKey.generate();
const json = (body: unknown, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const tokens = (n: number, more = {}) => ({
  token_type: "DPoP", access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 900,
  scope: "connect", product: "pwragent", workspace, principal: "p", ...more,
});
const login = (refreshToken: string): ConnectLogin => ({ origin, deviceId: key.id, workspace, refreshToken });
const bodyOf = (init?: RequestInit) => new URLSearchParams(init?.body as string);

describe("Connect client", () => {
  it("never brings back a login that a sign-in or a sign-out replaced", async () => {
    const step = fc.constantFrom("signIn", "signOut", "token", "expire");
    await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(step, { maxLength: 12 }), async (s, steps) => {
      let now = 0;
      let count = 0;
      const live = new Set<string>(["refresh-0"]);
      const saved: (string | undefined)[] = ["refresh-0"];
      const client = new ConnectClient({
        origin, key, login: login("refresh-0"), now: () => now,
        changed: next => saved.push(next?.refreshToken),
        fetch: async (url, init) => {
          const form = bodyOf(init);
          await s.schedule(Promise.resolve(), String(url));
          if (String(url).endsWith("/oauth/revoke")) {
            live.delete(form.get("token")!);
            return json({});
          }
          if (form.get("grant_type") === "authorization_code") {
            const n = ++count;
            live.add(`refresh-${n}`);
            return json(tokens(n));
          }
          const token = form.get("refresh_token")!;
          return live.has(token)
            ? json(tokens(Number(token.split("-")[1]), { access_token: "access-of-" + token }))
            : json({ error: "invalid_grant" }, 400);
        },
      });
      // The last thing the person did decides what is left.
      let expected: string | undefined = "refresh-0";
      const running: Promise<unknown>[] = [];
      for (const kind of steps) {
        if (kind === "expire") now += 900_000;
        else if (kind === "signIn") {
          await s.waitFor(client.signIn({ grant_type: "authorization_code" }));
          expected = `refresh-${count}`;
        } else if (kind === "signOut") {
          running.push(client.signOut());
          expected = undefined;
        } else {
          const before = expected;
          running.push(client.token().then(token => {
            // A token belongs to the login that was current when it was asked for.
            expect([`access-of-${before}`, before?.replace("refresh", "access")]).toContain(token);
          }, (error: unknown) => {
            expect((error as ConnectError).code).toBe("signed_out");
          }));
        }
        expect(client.login?.refreshToken).toBe(expected);
        expect(saved.at(-1)).toBe(expected);
      }
      await s.waitIdle();
      await Promise.all(running);
      expect(client.login?.refreshToken).toBe(expected);
      expect(saved.at(-1)).toBe(expected);
    }), { numRuns: 60 });
  });

  it("shares one refresh between callers and keeps the login through an outage", async () => {
    let refreshes = 0;
    let status = 200;
    const client = new ConnectClient({
      origin, key, login: login("refresh-1"),
      fetch: async () => {
        refreshes++;
        return status === 200 ? json(tokens(1)) : json({ error: "identity_unavailable" }, status);
      },
    });
    status = 503;
    await expect(client.token()).rejects.toMatchObject({ code: "identity_unavailable", temporary: true });
    expect(client.login?.refreshToken).toBe("refresh-1");
    status = 200;
    await expect(Promise.all([client.token(), client.token(), client.token()])).resolves
      .toEqual(["access-1", "access-1", "access-1"]);
    expect(refreshes).toBe(2);
  });

  it("ignores a stored login for another service or device key", () => {
    for (const change of [{ origin: "https://other.example.com" }, { deviceId: "x" }]) {
      expect(new ConnectClient({ origin, key, login: { ...login("r"), ...change } }).login).toBeUndefined();
    }
  });

  it("corrects its clock once, renews a refused token once, and then gives up", async () => {
    const calls: string[] = [];
    const refusals = [
      { error: "invalid_dpop_proof", serverTime: Date.now() + 3_600_000 }, { error: "invalid_token" },
      { error: "invalid_token" },
    ];
    const client = new ConnectClient({
      origin, key, login: login("refresh-1"),
      fetch: async (url, init) => {
        calls.push(new URL(String(url)).pathname);
        if (String(url).endsWith("/oauth/token")) return json(tokens(1));
        const proof = new Headers(init?.headers).get("dpop")!.split(".")[1]!;
        const { iat } = JSON.parse(Buffer.from(proof, "base64url").toString()) as { iat: number };
        if (refusals.length < 3) expect(iat * 1000).toBeGreaterThan(Date.now() + 3_500_000);
        return json(refusals.shift(), 401);
      },
    });
    await expect(client.devices()).rejects.toMatchObject({ code: "invalid_token" });
    expect(calls).toEqual(["/oauth/token", "/v1/devices", "/v1/devices", "/oauth/token", "/v1/devices"]);
  });

  it("stays quiet for as long as a 429 asks, or one minute when it does not say", async () => {
    for (const [headers, wait] of [[{ "Retry-After": "90" }, 90_000], [{}, 60_000]] as const) {
      let now = 0;
      let calls = 0;
      const client = new ConnectClient({
        origin, key, login: login("refresh-1"), elapsed: () => now,
        fetch: async () => {
          calls++;
          return now < wait ? json({ error: "rate_limited" }, 429, headers) : json(tokens(1));
        },
      });
      await expect(client.token()).rejects.toMatchObject({ retryAfterMs: wait });
      now = wait - 1;
      await expect(client.token()).rejects.toMatchObject({ code: "rate_limited", temporary: true });
      expect(calls).toBe(1);
      now = wait;
      await expect(client.token()).resolves.toBe("access-1");
    }
  });

  it("stays quiet no longer than a 429 asks when the computer's clock moves", async () => {
    // A clock that was an hour fast used to keep every request back for that hour.
    await fc.assert(fc.asyncProperty(fc.integer({ min: -86_400_000, max: 86_400_000 }), async moved => {
      let now = 1_700_000_000_000;
      let elapsed = 0;
      let limited = true;
      const client = new ConnectClient({
        origin, key, login: login("refresh-1"), now: () => now, elapsed: () => elapsed,
        fetch: async () => limited ? json({ error: "rate_limited" }, 429, { "Retry-After": "60" }) : json(tokens(1)),
      });
      await expect(client.token()).rejects.toMatchObject({ code: "rate_limited" });
      limited = false;
      now += moved + 59_999;
      elapsed += 59_999;
      await expect(client.token()).rejects.toMatchObject({ code: "rate_limited" });
      now += 1;
      elapsed += 1;
      await expect(client.token()).resolves.toBe("access-1");
    }), { numRuns: 20 });
  });

  it("shows a refusal by the plan until the same request works, and never drops the login for it", async () => {
    const answers = {
      ok: () => json({ devices: [], id: "s", peer: {}, expiresAt: 1 }),
      unpaid: () => json({ error: "subscription_required", upgradeUrl: origin + "/billing" }, 402),
      full: () => json({ error: "limit_reached" }, 429),
      away: () => json({ error: "unavailable" }, 503),
    };
    const step = fc.record({
      request: fc.constantFrom("devices" as const, "session" as const, "decline" as const, "token" as const),
      answer: fc.constantFrom(...Object.keys(answers) as (keyof typeof answers)[]),
      id: fc.constantFrom("one", "two"), ms: fc.integer({ min: 0, max: 600_000 }),
    });
    await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 15 }), async steps => {
      let now = 0;
      let answer: keyof typeof answers = "ok";
      let sent = 0;
      let refreshing = false;
      const changed = vi.fn();
      const client = new ConnectClient({
        origin, key, login: login("refresh-1"), changed, now: () => now, elapsed: () => now,
        fetch: async url => {
          sent++;
          const path = new URL(String(url)).pathname;
          // Only a "token" step decides how a refresh is answered.
          return path === "/oauth/token" && (answer === "ok" || !refreshing) ? json(tokens(1)) : answers[answer]();
        },
      });
      /** The model: when each kind of request was refused, in order. */
      let refused: { request: string; code: string; at: number }[] = [];
      for (const { request, id, ms, ...next } of steps) {
        now += ms;
        // A held access token would hide the answer to a refresh.
        refreshing = request === "token";
        if (refreshing) now += 900_000;
        else {
          const before = sent;
          await client.token();
          if (sent > before) refused = refused.filter(other => other.request !== "token");
        }
        answer = next.answer;
        const before = sent;
        const result = await (request === "devices" ? client.devices() : request === "session" ? client.session(id)
          : request === "decline" ? client.decline(id) : client.token()).then(() => undefined, (error: unknown) => error);
        // No refusal by the plan holds the next request back.
        expect(sent).toBe(before + 1);
        expect(result === undefined).toBe(answer === "ok");
        if (answer !== "away") refused = refused.filter(other => other.request !== request);
        if (answer === "unpaid") refused.push({ request, code: "subscription_required", at: now });
        if (answer === "full") refused.push({ request, code: "limit_reached", at: now });
        const shown = refused.filter(({ at }) => now < at + 900_000).at(-1);
        expect(client.refusal).toEqual(shown && {
          code: shown.code, ...(shown.code === "subscription_required" ? { upgradeUrl: origin + "/billing" } : {}),
        });
        expect(client.login?.refreshToken).toBe("refresh-1");
      }
      expect(changed).not.toHaveBeenCalled();
    }), { numRuns: 60 });
  });

  it("tells the service about a sign-out while the account is full", async () => {
    // `limit_reached` used to hold every request back for a minute, also this one.
    const calls: string[] = [];
    const client = new ConnectClient({
      origin, key, login: login("refresh-1"),
      fetch: async url => {
        const path = new URL(String(url)).pathname;
        calls.push(path);
        return path === "/v1/sessions" ? json({ error: "limit_reached" }, 429) : json(tokens(1));
      },
    });
    await expect(client.offer("target", [])).rejects.toMatchObject({ code: "limit_reached" });
    await client.signOut();
    expect(calls.at(-1)).toBe("/oauth/revoke");
    expect(client.refusal).toBeUndefined();
  });

  it("does not repeat what a refusal says unless it is a contract code", async () => {
    const client = new ConnectClient({
      origin, key, login: login("refresh-1"), fetch: async () => json({ error: "Bearer secret-token" }, 400),
    });
    await expect(client.token()).rejects.toMatchObject({ code: "http_error" });
  });

  it("lists only devices whose name can be shown", async () => {
    const device = { deviceId: "d", publicKey: "k", roles: ["host"], name: "Studio" };
    const client = new ConnectClient({
      origin, key, login: login("refresh-1"), fetch: async url => json(String(url).endsWith("/oauth/token") ? tokens(1)
        : { devices: [device, { ...device, name: { text: "Studio" } }, { ...device, name: undefined }] }),
    });
    await expect(client.devices()).resolves.toEqual([device]);
  });

  it("allows http only on this computer", () => {
    expect(connectOrigin("https://Connect.Example.com:443/")).toBe(origin);
    expect(connectOrigin("http://127.0.0.1:8790")).toBe("http://127.0.0.1:8790");
    for (const bad of ["", "connect.example.com", "http://connect.example.com", "https://u:p@connect.example.com",
      "https://connect.example.com/path", "https://connect.example.com?x=1", "ftp://connect.example.com",
      "http://127.0.0.1.example.com"]) {
      expect(() => connectOrigin(bad)).toThrow(ConnectError);
    }
  });
});

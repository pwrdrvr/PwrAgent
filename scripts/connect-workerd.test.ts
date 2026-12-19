import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createServer } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { ConnectReads } from "../apps/desktop/src/main/federation/connect-reads";
import { Pwf3IdentityKeyStore } from "../apps/desktop/src/main/federation/pwf3-identity-key-store";
import { ConnectService, startConnectHost } from "../packages/federation/src/pwf3-transport/connect-host";
import { generateFederationIdentityKeyPair } from "../packages/federation/src/federation-identity";

const root = createRequire(resolve("package.json"));
const { Miniflare, convertV4MiniflareOptions } = root(process.env.CONNECT_MINIFLARE ?? "miniflare");
const { chromium, expect } = createRequire(resolve("apps/desktop/package.json"))("@playwright/test");
const { buildSync } = root("esbuild");
const relay = resolve("packages/federation/relay");
const origin = "https://console.pwa.test";
const issuer = "https://fixture.cloudflareaccess.com";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function token(overrides = {}) {
  const jwt = encode({ kid: "fixture", alg: "RS256" }) + "." + encode({
    type: "app", iss: issuer, sub: "alice", email: "alice@example.test", aud: ["connect"],
    exp: Math.floor(Date.now() / 1000) + 600, ...overrides,
  });
  return jwt + "." + sign("sha256", Buffer.from(jwt), privateKey).toString("base64url");
}

function bundle(file: string) {
  return buildSync({ entryPoints: [join(relay, file)], bundle: true, format: "esm",
    write: false, external: ["cloudflare:workers"], platform: "browser" }).outputFiles[0].text;
}

test("Connect account, PWF3 browser and owner interoperate over a managed tunnel", { timeout: 60000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pwragent-connect-"));
  const web = bundle("browser.ts");
  const fixture = bundle("fixture.ts");
  let tunnel, dns, port, loseResponse = true;
  const calls = [];
  const options = {
    modules: true, script: fixture, compatibilityDate: "2026-07-01",
    durableObjectsPersist: join(dir, "objects"),
    durableObjects: { ACCOUNTS: { className: "LocalAccount", useSQLite: true } },
    bindings: {
      ACCOUNT_ID: "operator", ZONE_ID: "isolated", ACCESS_TEAM: "fixture", ACCESS_AUD: "connect",
      CONSOLE_ORIGIN: origin, TUNNEL_DOMAIN: "pwa.test", TUNNEL_API_TOKEN: "fixture-token",
      JWK: { ...publicKey.export({ format: "jwk" }), kid: "fixture" },
    },
    serviceBindings: {
      ASSETS: async request => {
        const path = new URL(request.url).pathname;
        if (path === "/app.js") return new Response(web, { headers: { "Content-Type": "text/javascript" } });
        return new Response(await readFile(join(relay, "public", path === "/" ? "index.html" : "style.css")),
          { headers: { "Content-Type": path === "/" ? "text/html" : "text/css" } });
      },
      PLATFORM: async request => {
        const url = new URL(request.url);
        assert.equal(url.origin, "https://api.cloudflare.com");
        assert.equal(request.headers.get("Authorization"), "Bearer fixture-token");
        const op = request.method + " " + url.pathname.replace("/client/v4", "");
        calls.push(op);
        const ok = result => Response.json({ success: true, result });
        switch (op) {
          case "GET /accounts/operator/cfd_tunnel": return ok(tunnel ? [tunnel] : []);
          case "POST /accounts/operator/cfd_tunnel":
            tunnel = { ...await request.json(), id: "tunnel" };
            if (loseResponse) {
              loseResponse = false;
              return new Response("lost", { status: 503 });
            }
            return ok(tunnel);
          case "PUT /accounts/operator/cfd_tunnel/tunnel/configurations": {
            const { config } = await request.json();
            assert.deepEqual(config.ingress, [
              { path: "^/v3/fed/ws$", hostname: "pwa-" + link.host + ".pwa.test", service: "http://127.0.0.1:" + port },
              { service: "http_status:404" },
            ]);
            return ok({});
          }
          case "GET /zones/isolated/dns_records": return ok(dns ? [dns] : []);
          case "POST /zones/isolated/dns_records":
            dns = { ...await request.json(), id: "record" };
            return ok(dns);
          case "GET /accounts/operator/cfd_tunnel/tunnel/token": return ok("fixture-tunnel-token");
          case "DELETE /zones/isolated/dns_records/record": dns = undefined; return ok({});
          case "DELETE /accounts/operator/cfd_tunnel/tunnel/connections": return ok({});
          case "DELETE /accounts/operator/cfd_tunnel/tunnel": tunnel = undefined; return ok({});
          default: throw new Error(op);
        }
      },
    },
  };
  const launch = () => new Miniflare(convertV4MiniflareOptions
    ? { ...convertV4MiniflareOptions(options), resourcePersistencePath: options.durableObjectsPersist }
    : options);
  let mf = launch();
  let requests = 0, duration = 0, accountRequests = 0;
  const dispatch = async (url, init) => {
    requests++;
    if (init.method === "POST") accountRequests++;
    const start = performance.now();
    const response = await mf.dispatchFetch(String(url), init);
    duration += performance.now() - start;
    return response;
  };
  const jwt = token();
  const api = (path, data?, auth = jwt, from = origin) => dispatch(origin + "/api/" + path, {
    method: data ? "POST" : "GET", body: data && JSON.stringify(data),
    headers: { "Cf-Access-Jwt-Assertion": auth, Origin: from, "Content-Type": "application/json" },
  });
  let lifetime = new AbortController();
  let browser, proxy;
  const sockets = new Set();
  t.after(async () => {
    lifetime.abort();
    await browser?.close();
    for (const socket of sockets) socket.destroy();
    proxy?.close();
    await mf.dispose();
    await rm(dir, { force: true, recursive: true });
  });
  for (const invalid of ["", token({ aud: ["wrong"] }), token({ iss: "other" }), token({ exp: 1 }),
    token({ type: "service" }), token({ nbf: 4102444800 }), jwt.slice(0, -6) + "AAA"]) {
    assert.equal((await api("me", undefined, invalid)).status, 401);
  }
  const pem = generateFederationIdentityKeyPair().privateKeyPem;
  const key = Buffer.from(Pwf3IdentityKeyStore.fromPem("initial", pem).key).toString("base64url");
  const body = { key, label: "Studio" };
  assert.equal((await api("link", body, jwt, "https://foreign.test")).status, 403);
  assert.equal((await api("link", { ...body, extra: "x".repeat(4096) })).status, 400);
  const link = await (await api("link", body)).json();
  assert.match(link.host, /^[0-9a-f-]{36}$/);
  const account = link.account;
  const bob = token({ sub: "bob" });
  const other = await (await api("me", undefined, bob)).json();
  assert.notEqual(other.account, account);
  assert.equal((await api("list", { account }, bob)).status, 403);
  assert.equal((await api("remove", { account: other.account, host: link.host }, bob)).status, 404);
  assert.deepEqual((await (await api("list", { account: other.account }, bob)).json()).hosts, []);

  const owner = new ConnectService(origin, link, Pwf3IdentityKeyStore.fromPem(link.host, pem), dispatch);
  const stranger = new ConnectService(origin, link,
    Pwf3IdentityKeyStore.fromPem(link.host, generateFederationIdentityKeyPair().privateKeyPem), dispatch);
  await assert.rejects(stranger.call("start", lifetime.signal, 8080));
  assert.equal(calls.length, 0);
  const index = { threads: [
    { id: "foreign", source: "codex", title: "Invisible", federation: {} },
    ...Array.from({ length: 51 }, (_, i) => ({ id: "thread-" + i, source: "codex", title: "Local thread " + i, updatedAt: 10 })),
  ] };
  const reads = [];
  const service = new ConnectReads({
    canonicalReview: async pr => pr,
    index: async () => index,
    read: async request => {
      reads.push(request);
      assert.equal(request.threadId, "thread-0");
      assert.equal(request.viewOnly, true);
      assert.equal(request.countsAsActivity, false);
      assert.equal(request.preserveAutomaticArchive, true);
      assert.equal(request.limit, 10);
      return { replay: {
        messages: [{ id: request.before ?? "latest", role: "user", origin: { kind: "automation" },
          text: request.before ? "Earlier from owner" : "Latest from owner " + "x".repeat(70000) }],
        pagination: request.before ? { hasPreviousPage: false } : { hasPreviousPage: true, previousCursor: "cursor" },
      } };
    },
  });
  const start = async (refreshMs?: number) => {
    lifetime = new AbortController();
    port = await startConnectHost({
      origin, identity: owner.identity, handle: service.handle, closed: service.closed, signal: lifetime.signal,
      grants: async signal => (await owner.call("grants", signal)).devices, refreshMs,
    });
    if (loseResponse) await assert.rejects(owner.call("start", lifetime.signal, port));
    assert.equal((await owner.call("start", lifetime.signal, port)).token, "fixture-tunnel-token");
    assert.equal(calls.filter(op => op === "POST /accounts/operator/cfd_tunnel").length, 1);
  };
  await start();
  const idle = { requests, duration, accountRequests };
  const stored = async () => {
    const ns = await mf.getDurableObjectNamespace("ACCOUNTS");
    const resp = await ns.get(ns.idFromName(account)).fetch("https://proof.invalid/");
    return await resp.text();
  };
  const initial = await stored();
  await wait(1100);
  assert.equal(requests, idle.requests);
  assert.equal(await stored(), initial);
  console.log("idle 1100ms", { requests: 0, durationMs: 0, storedJsonBytes: Buffer.byteLength(initial) });
  for (const protocol of ["pwragent-fed.v1", "pwragent-fed.v2", "pwragent-fed.v3, pwragent-fed.v1"]) {
    const socket = connect(port, "127.0.0.1");
    socket.write("GET /v3/fed/ws HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Protocol: " + protocol + "\r\n\r\n");
    const [bytes] = await once(socket, "data");
    assert.match(String(bytes), /^HTTP\/1.1 426/);
    socket.destroy();
  }

  execFileSync("openssl", ["req", "-new", "-newkey", "rsa:2048", "-nodes", "-x509", "-days", "1",
    "-subj", "/CN=*.pwa.test", "-keyout", join(dir, "key"), "-out", join(dir, "cert")], { stdio: "ignore" });
  proxy = createServer({ key: await readFile(join(dir, "key")), cert: await readFile(join(dir, "cert")) }, async (req, res) => {
    assert.equal(req.headers.host, "console.pwa.test");
    const data = [];
    for await (const chunk of req) data.push(chunk);
    const response = await dispatch(origin + req.url, {
      method: req.method, body: data.length ? Buffer.concat(data) : undefined, headers: {
        "Cf-Access-Jwt-Assertion": jwt, Origin: req.headers.origin ?? "", "Content-Type": req.headers["content-type"] ?? "",
      },
    });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  proxy.on("upgrade", (request, socket, head) => {
    assert.equal(request.headers.host, dns.name);
    assert.equal(request.url, "/v3/fed/ws");
    const upstream = connect(port, "127.0.0.1");
    sockets.add(socket);
    socket.on("close", () => { sockets.delete(socket); upstream.destroy(); });
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
    upstream.on("close", () => socket.destroy());
    upstream.write("GET " + request.url + " HTTP/1.1\r\n" + Object.entries(request.headers)
      .map(([name, value]) => name + ": " + value).join("\r\n") + "\r\n\r\n");
    upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  browser = await chromium.launch({ args: ["--no-proxy-server", "--host-resolver-rules=MAP *.pwa.test 127.0.0.1:" + proxy.address().port] });
  const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(6000);
  page.on("pageerror", error => console.log(error.message));
  page.on("console", msg => { if (msg.type() === "error") console.log(msg.text().slice(0, 120)); });
  const tap = name => page.getByRole("button", { name }).first().click();
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  await page.goto(origin);
  await tap("Studio");
  await tap("More threads");
  await expect(page.getByText("Local thread 50")).toBeVisible();
  await expect(page.getByText("Invisible")).toHaveCount(0);
  await tap("Local thread 0");
  await expect(page.getByText(/Latest from owner/)).toBeVisible();
  await expect(page.getByText("Automation", { exact: true })).toBeVisible();
  assert.ok(await fits());
  await tap("Earlier messages");
  await expect(page.getByText("Earlier from owner")).toBeVisible();
  assert.equal(reads[1].before, "cursor");
  service.invalidate();
  await tap("New activity");
  await expect(page.getByText(/Latest from owner/)).toBeVisible();

  const active = await stored();
  assert.doesNotMatch(active, /thread-|Latest|cursor|fixture-token|@example|PRIVATE KEY/);
  console.log("active through event refresh", { requests: requests - idle.requests,
    accountRequests: accountRequests - idle.accountRequests, aggregateLocalMs: Math.round(duration - idle.duration),
    storedJsonBytes: Buffer.byteLength(active) });
  lifetime.abort();
  await expect(page.getByText(/Computer offline/)).toBeVisible();
  await mf.dispose();
  mf = launch();
  await start(500);
  await expect(page.getByText(/Latest from owner/)).toBeVisible({ timeout: 10000 });
  const [{ key: device }] = JSON.parse(active).devices;
  assert.equal((await api("revoke", { account, key: device })).status, 200);
  await expect(page.getByText(/Computer offline/)).toBeVisible();
  assert.equal((await api("activate", { account, key: device, label: "Old" })).status, 403);
  assert.deepEqual((await owner.call("grants", lifetime.signal)).devices, []);
  lifetime.abort();
  await owner.call("unlink", new AbortController().signal);
  assert.equal(dns, undefined);
  assert.equal(tunnel, undefined);
  assert.deepEqual((await (await api("list", { account })).json()).hosts, []);
});

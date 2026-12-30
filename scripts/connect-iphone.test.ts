// Standalone macOS proof. Only a disposable Simulator receives the test CA.
// Bundle into .local as described in apps/ios/README.md.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpsRequest } from "node:https";
import { createServer as createOrigin } from "node:http";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { buildThreadIdentityKey } from "../packages/shared/src/contracts/navigation";
import { ConnectReads } from "../apps/desktop/src/main/federation/connect-reads";
import { PhonePairing } from "../apps/desktop/src/main/federation/connect-pairing";
import { Pwf3IdentityKeyStore } from "../apps/desktop/src/main/federation/pwf3-identity-key-store";
import { ConnectBridge } from "../packages/federation/src/pwf3-transport/connect-bridge";
import { tuple } from "../packages/federation/src/pwf3-navigation/wire";
import { createConnectRoute, federationSocketPath } from "../packages/federation/src/pwf3-transport/connect-host";
import { generateFederationIdentityKeyPair } from "../packages/federation/src/federation-identity";
import { DurableTurnRequestService } from "../packages/owner-core/src/durable-turn-request-service";
import { durableFederationCallerScope } from "../packages/shared/src/contracts/durable-turn-requests";
import { DURABLE_TURN_REQUEST_SCHEMA } from "../packages/sqlite-storage/src/durable-turn-request-schema";
import { PWF3_COMMAND_RECEIPT_SCHEMA } from "../packages/sqlite-storage/src/pwf3-command-receipt-schema";
import { SqliteDurableTurnRequestStore } from "../packages/sqlite-storage/src/durable-turn-request-store";

const { buildSync } = createRequire(resolve("package.json"))("esbuild");
const tool = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { encoding: "utf8", timeout: 180000 }).trim();
const sim = (...args: string[]) => tool("xcrun", "simctl", ...args);

test("installed iPhone app pairs, reads, sends once and sees a new page over encrypted PWF3", { timeout: 300000 }, async t => {
  const dir = mkdtempSync(resolve(".local/iphone-test-"));
  const device = sim("create", "PwrAgent Connect Test", process.env.PHONE_TYPE ?? "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
    process.env.PHONE_RUNTIME ?? "com.apple.CoreSimulator.SimRuntime.iOS-26-2");
  t.after(() => {
    try { sim("shutdown", device); } finally { sim("delete", device); rmSync(dir, { recursive: true, force: true }); }
  });
  const capture = (name: string) => {
    // simctl is synchronous. A layout comparison only needs the list and
    // failure evidence; keep the complete diagnostic set for normal runs.
    if (process.env.PHONE_CAPTURE === "layout" && !["trusted", "threads", "filters", "failure"].includes(name)) return;
    sim("io", device, "screenshot", resolve(".local/iphone-" + name + ".png"));
  };
  sim("bootstatus", device, "-b");
  const id = randomUUID();
  const identity = Pwf3IdentityKeyStore.fromPem(id, generateFederationIdentityKeyPair().privateKeyPem);
  const pair = new PhonePairing();
  const qr = pair.begin();
  const params = new URLSearchParams({ id, name: "Mac-Mini.local", host: "gateway.example.com",
    access: "oauth", team: "fixture.cloudflareaccess.com",
    key: Buffer.from(identity.key).toString("base64url"), nonce: qr.nonce, expires: String(qr.expires) });
  const secondIdentity = Pwf3IdentityKeyStore.fromPem(randomUUID(), generateFederationIdentityKeyPair().privateKeyPem);
  const secondPair = new PhonePairing();
  const secondQr = secondPair.begin();
  const secondParams = new URLSearchParams({ id: secondIdentity.id, name: "Office", host: "office.example.com",
    access: "oauth", team: "fixture.cloudflareaccess.com", key: Buffer.from(secondIdentity.key).toString("base64url"),
    nonce: secondQr.nonce, expires: String(secondQr.expires) });
  let secondApproved: string | undefined;
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  let approved: string | undefined;
  let refresh = () => {};
  let sends = 0;
  let requestId: string | undefined;
  let receipts = 0;
  let refusedReply: string | undefined;
  let missing = 0;
  let drop = () => {};
  const messages = [
    { id: "0", role: "user", origin: { kind: "automation" }, text: "Check the preview." },
    { id: "1", role: "assistant", text: "## Preview ready\n\n- **Pairing** verified\n- Review the `catalog` screen\n\n[Read the notes](https://example.org/notes)\n\n```text\nPreview build 24\n```" },
  ];
  const Database = createRequire(resolve("packages/sqlite-storage/package.json"))("better-sqlite3");
  const file = join(dir, "receipts.db");
  let raw = new Database(file);
  raw.exec(DURABLE_TURN_REQUEST_SCHEMA);
  raw.exec(PWF3_COMMAND_RECEIPT_SCHEMA);
  const owner = () => new DurableTurnRequestService({
    ownerInstanceId: id,
    storage: new SqliteDurableTurnRequestStore({ raw } as ConstructorParameters<typeof SqliteDurableTurnRequestStore>[0]),
    authorize: async (scope, request) => {
      assert.equal(scope, durableFederationCallerScope(id, "phone:device-" + approved));
      assert.equal(request.threadId, "a");
      assert.equal(request.backend, "codex");
    },
    dispatch: async request => {
      sends++;
      assert.deepEqual(request.input, [{ type: "text", text: "Check pairing first." }]);
      messages.push({ id: "2", role: "user", text: "Check pairing first." },
        { id: "3", role: "assistant", text: "Pairing verified. Both screens show the same code." });
      return { backend: "codex", threadId: "a", turnId: "one" };
    },
  });
  let ledger = owner();
  let listed = false;
  const rotationStarted = Promise.withResolvers<void>();
  const resumeRotation = Promise.withResolvers<void>();
  // Same backend and thread ID as the gateway. This fixture shares only the
  // other computer's summary, so its row explains itself instead of opening.
  const revision = Buffer.alloc(32, 7);
  const owners = new Map([["Build Box", async () => ({ ok: true as const, value: {
    kind: "Page" as const, collection_rev: revision, resume_seq: 0n, metadata: tuple("complete"),
    items: [tuple("a", undefined, undefined, "Prepare the release", undefined, 1, undefined, Date.now() - 60000)
      .set(17, "codex").set(18, "recent").set(19, false)],
  } })]]);
  // A dev server on the computer, on ::1 only. The app rewrites that host, so
  // a request for 127.0.0.1 can only have come through the iPhone's listener.
  const loaded = Promise.withResolvers<void>();
  const upload = "u".repeat(700_000), download = "d".repeat(900_000);
  let pageHost: string | undefined, opens = 0;
  const preview = createOrigin(async (req, res) => {
    pageHost ??= req.headers.host;
    if (req.url === "/data") return res.end(download);
    if (req.url === "/echo") {
      let size = 0;
      for await (const chunk of req) size += chunk.length;
      return res.end(String(size));
    }
    if (req.url === "/done") {
      let text = "";
      for await (const chunk of req) text += chunk;
      res.end();
      return text === "ok" ? loaded.resolve() : loaded.reject(new Error("The page reported " + text));
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>Catalog</title>
      <body style="font:17px -apple-system;padding:24px"><h1>Catalog preview</h1><p>Served by the computer.</p>
      <p id="state">Loading…</p><script>(async () => {
        const [data, echo] = await Promise.all([fetch("/data").then(r => r.text()),
          fetch("/echo", { method: "POST", body: "u".repeat(${upload.length}) }).then(r => r.text())]);
        const text = data.length !== ${download.length} ? "download " + data.length : echo !== "${upload.length}" ? "upload " + echo
          : window.webkit?.messageHandlers?.phone ? "bridge" : "ok";
        document.getElementById("state").textContent = text === "ok" ? "Both directions work." : text;
        await fetch("/done", { method: "POST", body: text });
      })();</script>`);
  });
  preview.listen(0, "::1");
  await once(preview, "listening");
  const previewPort = preview.address().port;
  t.after(() => { preview.close(); preview.closeAllConnections(); });
  const service = new ConnectReads({
    links: {
      allows: () => !!approved,
      open: async (device, link) => {
        opens++;
        assert.equal(device, "device-" + approved);
        assert.equal(link.thread.threadId, "a");
        assert.deepEqual([link.protocol, link.host, link.port], ["http", "::1", previewPort]);
        return { check() {}, close() {}, connect: async () => {
          const socket = connect(previewPort, "::1");
          await once(socket, "connect");
          return { socket, touch() {}, close: () => socket.destroy() };
        } };
      },
    },
    gateway: { local: () => "studio", owners: () => owners, labels: () => new Map([["Build Box", "Build Box"]]) },
    canonicalReview: async pr => pr,
    ownerName: () => "Studio",
    index: async () => {
      listed = true;
      return { threads: [{
        id: "a", title: receipts === 4 ? "Renamed thread" : "Review the iPhone preview",
        source: "codex", updatedAt: Date.now(), inbox: { inInbox: true },
        checkoutProject: { label: "Mobile", key: "mobile" }, summary: "The preview is ready. Which screen should we check first?",
      }] };
    },
    read: async () => ({ replay: { messages, entries: messages.map(message => ({ ...message, type: "message" })), pagination: { hasPreviousPage: false } } }),
    replies: {
      ownerId: () => id,
      submit: async (scope, submission, digest) => {
        const { clientRequest, request } = submission;
        assert.equal(scope, "phone:device-" + approved);
        if (request.input[0].text === "Recover this draft.") {
          assert.equal(refusedReply, undefined);
          refusedReply = clientRequest.id;
          throw new Error("Refused before creating a receipt");
        }
        assert.deepEqual(request, { backend: "codex", threadId: "a", input: [{ type: "text", text: "Check pairing first." }] });
        requestId = clientRequest.id;
        const receipt = await ledger.submit(durableFederationCallerScope(id, scope), submission, digest);
        // Lose the reply after dispatch. Reconnect must query the receipt,
        // without resubmitting the user's text.
        drop();
        raw.close();
        raw = new Database(file);
        ledger = owner();
        return receipt;
      },
      get: async (scope, request) => {
        assert.equal(scope, "phone:device-" + approved);
        if (request.id === refusedReply) {
          missing++;
          return null;
        }
        assert.equal(request.id, requestId);
        receipts++;
        // Exercise the observable stages of a queued turn before replaying
        // the real, persisted dispatch result.
        const saved = await ledger.get(durableFederationCallerScope(id, scope), request);
        if (receipts <= 2) return { ...saved, state: receipts === 1 ? "accepted" : "dispatching", result: undefined };
        if (receipts === 3) return { ...saved, state: "accepted", result: { ...saved.result, queueStatus: "queued" } };
        messages.push({ id: "4", role: "assistant", text: "Back online. The [catalog preview](http://[::1]:" + previewPort + "/) is running." });
        service.invalidate(new Set([JSON.stringify(["codex", "a"])]));
        return saved;
      },
    },
  });
  const bridge = new ConnectBridge();
  const route = createConnectRoute({
    connected: bridge.phone, dashboard: true,
    identity, signal: lifetime.signal, origin: "null", handle: service.handle, closed: service.closed,
    local: {
      pins: () => approved ? [{ id: "device-" + approved, key: Buffer.from(approved, "base64url"), scopes: 7n }] : [],
      pairing: () => !!pair.current,
      observe: pair.observe,
      subscribe: callback => { refresh = callback; return () => {}; },
    },
  }, { hostname: "gateway.example.com", verify: async (_, token) => token === "edge-assertion" });
  // The read-only computer has the same backend and thread id.
  const updatedAt = Date.now();
  const second = new ConnectReads({
    gateway: { local: () => "office", owners: () => new Map() },
    canonicalReview: async pr => pr,
    ownerName: () => "Office",
    verify: async (_, pr) => ({
      pr: { ...pr, state: "merged", lifecycleState: "merged", checkState: "passing" },
      fetchedAt: Date.UTC(2026, 11, 19, 0, 15),
    }),
    index: async () => ({
      threads: [
        { id: "a", title: "Verify the checkout", source: "codex", updatedAt, inbox: { inInbox: true },
          checkoutProject: { label: "Workspace", key: "workspace" },
          prs: [{ provider: "gitlab.example.com", org: "mobile", repo: "ios", number: 16, title: "Refine checkout",
            url: "https://gitlab.example.com/mobile/ios/-/merge_requests/16",
            changedFiles: 3, additions: 43, deletions: 6, commitCount: 2, headSha: "1234567890abcdef".repeat(2) + "12345678",
            baseRefName: "main", headRefName: "checkout", state: "passing" },
            { provider: "github.com", org: "example", repo: "catalog", number: 24, title: "Improve the preview",
              url: "https://github.com/example/catalog/pull/24", state: "passing",
              headSha: "abcdef1234".repeat(4), baseRefName: "main", headRefName: "preview" }] },
        { id: "b", title: "Run the integration suite", source: "claude", threadStatus: "active",
          inbox: { inInbox: false }, updatedAt, summary: "The first 12 tests passed." },
        // Recent threads give Office a second page outside Attention.
        ...Array.from({ length: 49 }, (_, i) => ({
          id: "recent-" + i, source: "codex" as const, title: "Recent thread " + i, updatedAt,
        })),
      ],
      approvalRequestThreadKeys: new Set([buildThreadIdentityKey("codex", "a")]),
    }),
    read: async () => {
      const message = { id: "0", role: "assistant", text: "Read-only office thread.\n\nThe preview is ready in [the change](https://github.com/example/catalog/pull/24)\n\nRelated issue: https://github.com/example/catalog/issues/9" };
      return { replay: { messages: [message], entries: [{ ...message, type: "message" }], pagination: { hasPreviousPage: false } } };
    },
  });
  const office = createConnectRoute({
    connected: new ConnectBridge().phone, dashboard: true,
    identity: secondIdentity, signal: lifetime.signal, origin: "null", handle: second.handle, closed: second.closed,
    local: {
      pins: () => secondApproved ? [{ id: "device-" + secondApproved, key: Buffer.from(secondApproved, "base64url"), scopes: 3n }] : [],
      pairing: () => !!secondPair.current,
      observe: secondPair.observe,
      subscribe: () => () => {},
    },
  }, { hostname: "office.example.com", verify: async (_, token) => token === "edge-assertion" });
  let origins = 0, refreshes = 0, signIns = 0, refused = 0;
  const origin = createOrigin((_, response) => {
    origins++;
    response.writeHead(404).end();
  });
  origin.on("upgrade", (req, socket, head) => {
    origins++;
    assert.equal(req.headers["x-pwragent-device"], "1");
    (req.headers.host === "office.example.com" ? office : route).upgrade(req, socket, head);
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  const port = origin.address().port;
  t.after(() => origin.close());
  const cert = join(dir, "cert.pem"), key = join(dir, "key.pem");
  tool("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", key, "-out", cert,
    "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost", "-addext", "extendedKeyUsage=serverAuth");
  sim("keychain", device, "add-root-cert", cert);
  const result = Promise.withResolvers<void>();
  const seen = new Set<string>();
  let challenge = "", redirect = "";
  const proxy = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    const url = new URL(req.url!, edge);
    const json = (data: object) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk);
    const raw = Buffer.concat(body).toString();
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json({ authorization_endpoint: edge + "/authorize", registration_endpoint: edge + "/register",
        token_endpoint: edge + "/token", code_challenge_methods_supported: ["S256"] });
    }
    if (url.pathname === "/register") {
      const registration = JSON.parse(raw);
      if (registration.resource === "https://office.example.com") resumeRotation.resolve();
      assert.equal(registration.token_endpoint_auth_method, "none");
      redirect = registration.redirect_uris[0];
      assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      return json({ client_id: "phone" });
    }
    if (url.pathname === "/authorize") {
      const query = url.searchParams;
      assert.equal(query.get("redirect_uri"), redirect);
      assert.equal(query.get("resource"), approved ? "https://office.example.com" : "https://gateway.example.com");
      assert.equal(query.get("code_challenge_method"), "S256");
      challenge = query.get("code_challenge")!;
      return res.writeHead(302, { Location: redirect + "?code=fixture&state=" + query.get("state") }).end();
    }
    if (url.pathname === "/token") {
      const form = new URLSearchParams(raw);
      const officeToken = form.get("resource") === "https://office.example.com";
      if (!officeToken) assert.equal(form.get("resource"), "https://gateway.example.com");
      assert.equal(form.get("client_id"), "phone");
      if (form.get("grant_type") === "authorization_code") {
        assert.equal(form.get("code"), "fixture");
        assert.equal(form.get("redirect_uri"), redirect);
        assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), challenge);
        if (++signIns === 1) return json({ access_token: "denied", refresh_token: "unused", expires_in: 900 });
        if (officeToken) return json({ access_token: "office", refresh_token: "unused", expires_in: 900 });
        return json({ access_token: "first", refresh_token: "rotate+once", expires_in: 10 });
      }
      assert.equal(form.get("grant_type"), "refresh_token");
      if (form.get("refresh_token") !== (refreshes ? "rotated-" + refreshes : "rotate+once")) {
        result.reject(new Error("Reused a consumed refresh token after navigation"));
        return res.writeHead(401).end();
      }
      refreshes++;
      // Keep grants short until the first inventory is shown. Hold the next
      // rotation across navigation, after consuming the old token.
      if (listed) {
        rotationStarted.resolve();
        await resumeRotation.promise;
      }
      return json({ access_token: "next", refresh_token: "rotated-" + refreshes, expires_in: listed ? 900 : 10 });
    }
    res.writeHead(401).end();
  });
  proxy.on("upgrade", (request, socket, head) => {
    if (request.url?.startsWith("/test/")) {
      const event = request.url.slice(6);
      // Closing this socket advances the page. Capture the measured view first.
      if (event === "trusted" || event === "filters") capture(event);
      if (event.startsWith("visible/")) {
        console.log("Threads top (pt) and fully visible rows", event);
        capture("threads");
      }
      if (event === "review-thread" || event === "review" || event === "locked" || event === "storage") capture(event);
      if (event === "forge-links" || event === "forge-sheet") capture(event);
      if (event === "activity") second.invalidate();
      if (event === "paged" || event === "transcript") capture(event);
      if (event === "localhost") {
        void loaded.promise.then(async () => {
          await new Promise(done => setTimeout(done, 1500));
          capture(event);
          seen.add(event);
          socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        }, result.reject);
        return;
      }
      if (event === "switch-owner") {
        // The thread shares Studio's dashboard socket. Drop it so the real
        // reconnect consumes the short-lived grant before Office pairs.
        drop();
        void rotationStarted.promise.then(() => socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"));
        return;
      }
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      if (seen.has(event)) return;
      if (!event.startsWith("code/") || pair.current?.candidate) seen.add(event);
      if (event.startsWith("code/") && pair.current?.candidate) {
        const { code, key } = pair.current.candidate;
        if (event.slice(5) !== code) result.reject(new Error("Different approval code"));
        else {
          capture("approval");
          approved = pair.consume(qr.nonce, key);
        }
      }
      if (event.startsWith("code/") && secondPair.current?.candidate) {
        const { code, key } = secondPair.current.candidate;
        assert.equal(event.slice(5), code);
        assert.notEqual(key, approved);
        secondApproved = secondPair.consume(secondQr.nonce, key);
      }
      if (event === "dashboard") capture("dashboard");
      if (event === "sent") {
        capture("sent");
        approved = undefined;
        refresh();
      }
      if (event === "revoked") result.resolve();
      if (event.startsWith("error")) result.reject(new Error(event));
      return;
    }
    assert.equal(request.url, federationSocketPath);
    assert.equal(request.headers["x-pwragent-device"], "1");
    const officeRequest = request.headers.authorization === "Bearer office";
    if (!officeRequest && request.headers.authorization !== "Bearer " + (refreshes ? "next" : "first")) {
      if (request.headers.authorization === "Bearer denied") {
        assert.equal(origins, 0);
        refused++;
      }
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    delete request.headers.authorization;
    request.headers.host = officeRequest ? "office.example.com" : "gateway.example.com";
    request.headers["cf-access-jwt-assertion"] = "edge-assertion";
    const upstream = connect(port, "127.0.0.1");
    if (!officeRequest) drop = () => { socket.destroy(); upstream.destroy(); };
    socket.on("error", () => upstream.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
    upstream.on("close", () => socket.destroy());
    upstream.write("GET " + request.url + " HTTP/1.1\r\n" + Object.entries(request.headers)
      .map(([k, v]) => k + ": " + v).join("\r\n") + "\r\n\r\n");
    upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => { proxy.close(); proxy.closeAllConnections(); });
  const endpoint = "wss://127.0.0.1:" + proxy.address().port;
  const edge = endpoint.replace("wss:", "https:");
  for (const upgrade of [true, false]) {
    const denied = httpsRequest(edge + federationSocketPath, { ca: readFileSync(cert), agent: false, headers: upgrade
      ? { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Protocol": "pwragent-fed.v3", "X-PwrAgent-Device": "1" } : {} });
    denied.end();
    const [response] = await once(denied, "response");
    assert.equal(response.statusCode, 401);
    response.resume();
  }
  assert.equal(origins, 0);
  const app = join(dir, "ios");
  mkdirSync(app);
  for (const name of ["Web", ...readdirSync("apps/ios").filter(name => name.endsWith(".swift")), "Info.plist", "PwrAgent.xcodeproj", "Signing.xcconfig", "bundle-client.sh"]) {
    cpSync(resolve("apps/ios", name), join(app, name), { recursive: true });
  }
  cpSync("apps/desktop/build/icon.icon", join(dir, "desktop/build/icon.icon"), { recursive: true });
  const page = join(app, "Web/index.html");
  writeFileSync(page, readFileSync(page, "utf8").replace("connect-src 'none'", "connect-src " + endpoint));
  // Use the real native client, PKCE, callback listener and Keychain. Only the
  // disposable target maps Access to local TLS and replaces the browser click.
  const swift = readFileSync("apps/ios/Access.swift", "utf8")
    .replace('let origin = "https://" + host', 'let origin = "' + edge + '"')
    .replace('url.port == nil,', 'url.port == ' + proxy.address().port + ',')
    .replace("url.host == host || url.host == team", 'url.host == "127.0.0.1"')
    .replace('"wss://" + host + "/v3/fed/ws"', '"' + endpoint + federationSocketPath + '"')
    .replace(/let browser = ASWebAuthenticationSession[\s\S]*?if !browser.start\(\) \{ self.close\(\) \}/, `
              let http = URLSession(configuration: .ephemeral, delegate: Transport(), delegateQueue: .main)
              let (_, response) = try await http.data(from: url)
              guard let location = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Location"),
                let destination = URL(string: location), destination.host == "127.0.0.1"
              else { throw AccessError.invalid }
              let (_, result) = try await http.data(from: destination)
              guard (result as? HTTPURLResponse)?.statusCode == 302, let code = self.code else { throw AccessError.invalid }
              self.complete?(.success(code))
              self.complete = nil
    `);
  assert.ok(swift.includes(endpoint + federationSocketPath));
  assert.ok(!swift.includes("let browser = ASWebAuthenticationSession"));
  writeFileSync(join(app, "Access.swift"), swift);
  // Simulate the OSStatus at the Keychain boundary only in the disposable
  // target. Exercise the real Swift error mapping and WKWebView rejection.
  const phone = readFileSync("apps/ios/PwrAgent.swift", "utf8")
    .replace("enum Vault {", "enum Vault {\n  static var hostFailure: OSStatus? = errSecInteractionNotAllowed")
    .replace("let status = SecItemCopyMatching(q as CFDictionary, &item)", `
      let status = (name == "hosts" ? hostFailure : nil) ?? SecItemCopyMatching(q as CFDictionary, &item)
      // After the explicit Retry, require one quiet retry on an active phone.
      if name == "hosts" && hostFailure == errSecNotAvailable { hostFailure = nil }
    `)
    .replace("replyHandler(try Vault.handle(input), nil)", `
      if input["action"] == "simulateUnlock" {
        Vault.hostFailure = errSecDecode
        NotificationCenter.default.post(name: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil)
        replyHandler("", nil)
        return
      }
      if input["action"] == "simulateRetry" {
        Vault.hostFailure = errSecNotAvailable
        replyHandler("", nil)
        return
      }
      replyHandler(try Vault.handle(input), nil)
    `);
  assert.ok(phone.includes("? hostFailure : nil") && phone.includes("simulateUnlock") && phone.includes("simulateRetry"));
  writeFileSync(join(app, "PwrAgent.swift"), phone);
  buildSync({ entryPoints: ["apps/ios/client.ts"], bundle: true, platform: "browser", target: "safari18",
    outfile: join(app, "Web/client.js"), banner: { js: `
      const RealSocket = WebSocket;
      window.WebSocket = class { constructor() { throw Error("Unexpected browser socket"); } };
      function notify(event) { new RealSocket("${endpoint}/test/" + event); }
      window.onerror = (_, file, line) => notify("error/" + line);
    ` }, footer: { js: `
      window.pairPhone("pwragent-mobile://pair?${params}");
      // Scene activation can race the initial Keychain read. A second
      // read must still be locked until the explicit unlock notification.
      window.storageAvailable();
      let step = 0, sent = false, paired = false, readOnly = false, reviewed = false, capturing = false;
      let unlocked = false, repeatedDecode = false, retried = false;
      setInterval(() => {
        const q = s => document.querySelector(s);
        const action = name => [...document.querySelectorAll("#receipt button")].find(b => b.textContent === name);
        if (capturing) return;
        if (!retried && /unlock/i.test(document.body.textContent)) return notify("error/unlock-instruction");
        if (q("#main .primary")?.textContent === "Retry") {
          const waiting = q("#main h1")?.textContent === "Waiting for device storage";
          if (unlocked) {
            if (retried) return notify("error/storage");
            // The native notification can arrive after the bridge reply.
            if (waiting) return;
            if (q("#main h1")?.textContent !== "Couldn’t load your computers") return notify("error/decode");
            if (!repeatedDecode) {
              repeatedDecode = true;
              capturing = true;
              const gate = new RealSocket("${endpoint}/test/storage");
              gate.onclose = () => { capturing = false; window.storageAvailable(); };
              return;
            }
            const retry = q("#main .primary");
            // Queue the transition on the same bridge just before the
            // production click handler posts its read, without yielding.
            retry.addEventListener("click", () => {
              retried = true;
              window.webkit.messageHandlers.phone.postMessage({ action: "simulateRetry" });
            }, { capture: true, once: true });
            retry.click();
            return;
          }
          if (!waiting) return notify("error/locked");
          capturing = true;
          const gate = new RealSocket("${endpoint}/test/locked");
          gate.onclose = async () => {
            await window.webkit.messageHandlers.phone.postMessage({ action: "simulateUnlock" });
            unlocked = true;
            capturing = false;
          };
          return;
        }
        const inDetail = !q("#detail").hidden;
        if (q("#main .primary, #detail-main .primary") && !retried) return notify("error/missing-retry");
        if (inDetail && q("#detail-main .primary")) q("#detail-main .primary").click();
        if (inDetail && q("#detail-main code")) notify("code/" + q("#detail-main code").textContent);
        if (inDetail && q("#detail-title").textContent === "Review" && !reviewed) {
          if (q("#detail-status").textContent.includes("Checking with")) return;
          if (!q("#detail-main").textContent.includes("gitlab.example.com/mobile/ios !16")
            || !q("#detail-main").textContent.includes("Last checked")
            || !q("#detail-main").textContent.includes("merged")
            || !q("#detail-main").textContent.includes("passing")) return notify("error/review");
          capturing = true;
          const gate = new RealSocket("${endpoint}/test/review");
          gate.onclose = () => {
            reviewed = true;
            capturing = false;
            q("#detail-main .notice").click();
          };
          return;
        }
        if (inDetail && q("#detail-title").textContent === "Review") {
          if (q("#detail-status").textContent.includes("Checking with")) return;
          if (!readOnly || document.activeElement !== q("#detail-main .notice")
            || !q("#detail-main").textContent.includes("merged")) return notify("error/review-return");
          q("#back").click();
          if (!q(".review")?.textContent.includes("merged")) return notify("error/review-list");
          q("[data-tab=Attention]").click();
          return;
        }
        if (!inDetail && q(".review")) {
          if (!reviewed) q(".review").click();
          return;
        }
        if (!inDetail && q(".thread")) {
          if (!paired) {
            const [local, remote] = document.querySelectorAll("button.thread");
            if (document.querySelectorAll(".thread").length !== 2 || !local?.textContent.includes("iPhone preview")
              || !remote?.textContent.includes("Build Box") || !remote.textContent.includes("Summary only")
              || q("#status").textContent !== "2 computers live") return notify("error/dashboard");
            if (!window.trusted) {
              capturing = true;
              requestAnimationFrame(() => requestAnimationFrame(() => {
                const proof = new RealSocket("${endpoint}/test/trusted");
                proof.onclose = () => {
                  const anchor = q("button.thread");
                  const visibility = hidden => {
                    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
                    document.dispatchEvent(new Event("visibilitychange"));
                  };
                  visibility(true);
                  visibility(false);
                  delete document.hidden;
                  window.dispatchEvent(new Event("online"));
                  window.dispatchEvent(new Event("pwragent-network-change"));
                  if (q("button.thread") !== anchor) return notify("error/wake-remount");
                  window.trusted = true;
                  capturing = false;
                };
              }));
              return;
            }
            if (!window.checkedFilters) {
              capturing = true;
              q("#options").click();
              requestAnimationFrame(() => requestAnimationFrame(() => {
                const recheck = q("#filter-sheet[open] #recheck");
                if (!recheck || recheck.disabled) return notify("error/recheck-missing");
                const box = recheck.getBoundingClientRect();
                if (box.height < 44 || box.width < 44 || box.left < 0 || box.right > innerWidth
                  || document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) !== recheck) {
                  return notify("error/recheck-hit-target");
                }
                const proof = new RealSocket("${endpoint}/test/filters");
                proof.onclose = () => {
                  q("#close-filters").click();
                  window.checkedFilters = true;
                  capturing = false;
                };
              }));
              return;
            }
            paired = true;
            capturing = true;
            q(".thread").click();
            const gate = new RealSocket("${endpoint}/test/switch-owner");
            gate.onclose = () => {
              window.pairPhone("pwragent-mobile://pair?${secondParams}");
              capturing = false;
            };
            return;
          }
          const rows = [...document.querySelectorAll(".thread")];
          if (q("#title").textContent === "Threads") {
            // Both pairings and the computer behind the first one.
            if (q("#status").textContent !== "3 computers live") return;
            if (!window.broadList) {
              if (rows.length < 52) return;
              const area = q("#main");
              const bounds = area.getBoundingClientRect();
              const dockRect = q("#dock").getBoundingClientRect();
              const readable = rows.filter(row => {
                const rect = row.getBoundingClientRect();
                return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
              });
              if (!readable.length) return notify("error/no-readable-row");
              capturing = true;
              // Both verified gateways offer the catalog. A clipped live
              // button must fail even if it leaves room for more rows.
              const status = q("#status");
              const bar = status.getBoundingClientRect();
              const hit = document.elementFromPoint(bar.left + bar.width / 2, bar.top + bar.height / 2);
              status.focus({ preventScroll: true });
              if (!status.matches("button.live.has-catalog:enabled") || status.tabIndex < 0
                || document.activeElement !== status || !status.contains(hit) || status.getAttribute("aria-haspopup") !== "dialog"
                || Math.abs(bar.top) > 1 || Math.abs(bar.left) > 1 || Math.abs(bar.right - innerWidth) > 1
                || bar.height < 44 || bar.height > 46 || Math.abs(bounds.top - bar.bottom) > 1) {
                return notify("error/catalog-status-" + [bar.top, bar.width, bar.height, bounds.top, status.contains(hit)].join("-"));
              }
              status.blur();
              const top = rows[0].getBoundingClientRect().top;
              const minimum = Math.floor((bounds.height - 4) / 55);
              if (top < bounds.top || top - bounds.top > 5 || readable.length < minimum || readable.some(row =>
                row.getBoundingClientRect().height < 44) || area.scrollWidth > area.clientWidth
                || Math.abs(bounds.bottom - dockRect.top) > 1 || Math.abs(dockRect.bottom - innerHeight) > 2) {
                return notify("error/compact-layout-" + top + "-" + readable.length + "-expected-" + minimum + "-dock-" + Math.round(dockRect.bottom) + "-" + innerHeight);
              }
              const gate = new RealSocket("${endpoint}/test/visible/" + top + "/" + readable.length);
              gate.onclose = () => { capturing = false; };
              window.broadList = true;
              return;
            }
            if (!window.paging) {
              window.paging = true;
              const area = q("#main");
              area.scrollTop = area.scrollHeight;
              area.dispatchEvent(new Event("scroll"));
              return;
            }
            if (rows.length < 53) return;
            q("[data-tab=Attention]").click();
            return;
          }
          if (rows.length !== 3) return;
          const office = rows.find(row => row.textContent.includes("Office"));
          const studio = rows.find(row => row.textContent.includes("Studio"));
          if (!studio || !office) return notify("error/owner-collision");
          if (!window.dashboardSeen) { window.dashboardSeen = true; notify("dashboard"); return; }
          if (!window.invalidated) {
            window.invalidated = true;
            notify("activity");
            return;
          }
          if (!window.refreshed) {
            // Every pairing follows its dashboard, so activity needs no refresh.
            if (q(".recovery") || q("#status").textContent !== "3 computers live") return notify("error/freshness");
            capturing = true;
            const gate = new RealSocket("${endpoint}/test/paged");
            gate.onclose = () => { window.refreshed = true; capturing = false; };
            return;
          }
          if (!reviewed) {
            if (q(".recovery button:disabled")) return;
            if (q(".recovery") || q("#main").textContent.includes("More threads")) return notify("error/range");
            q("[data-tab=Reviews]").click();
            return;
          }
          (readOnly ? studio : office).click();
        }
        if (inDetail && !window.forgeDone && q("#detail-main article")?.textContent.includes("Read-only office")) {
          const chip = q("#detail-main button.forge-chip");
          // A chip in a line is as tall as its words. The room around it takes the finger too.
          if (!chip || parseFloat(getComputedStyle(chip, "::after").height) < 30 || !q("#detail-main a.forge-chip")) return notify("error/forge-links");
          if (!q("dialog.forge-sheet")) {
            capturing = true;
            const gate = new RealSocket("${endpoint}/test/forge-links");
            gate.onclose = () => { capturing = false; chip.click(); };
            return;
          }
          const sheet = q("dialog.forge-sheet");
          if (!sheet.querySelector(".facts")) return;
          if (!sheet.textContent.includes("Improve the preview") || !sheet.textContent.includes("Last checked")
            || sheet.scrollWidth > sheet.clientWidth || sheet.querySelector("a").href !== "https://github.com/example/catalog/pull/24")
            return notify("error/forge-sheet");
          capturing = true;
          const gate = new RealSocket("${endpoint}/test/forge-sheet");
          gate.onclose = () => { window.forgeDone = true; capturing = false; sheet.querySelector("button").click(); };
          return;
        }
        if (inDetail && !readOnly && q("#detail-main article")?.textContent.includes("Read-only office")) {
          if (q("footer").hidden || !q("footer").classList.contains("read-only")) return notify("error/office-grants");
          if (q("#back").textContent !== "‹ Review !16") return notify("error/review-back");
          capturing = true;
          const gate = new RealSocket("${endpoint}/test/review-thread");
          gate.onclose = () => {
            readOnly = true;
            capturing = false;
            q("#back").click();
          };
          return;
        }
        const editor = q("#composer textarea");
        // The computer said so itself. A lost link would keep the thread on the screen.
        if (sent && q("#detail-status").textContent.includes("removed access") && !q("#detail-main article")) notify("revoked");
        if (q("footer").hidden || q("footer").classList.contains("read-only")) return;
        if (step === 0 && q("#detail-main article")) {
          if (q("#detail-main article small").textContent !== "Automation") return notify("error/message-origin");
          if (!q("#detail-main article h2") || !q("#detail-main article pre code") || !q("#detail-main article li strong") || !q("#detail-main article a")
            || q("#detail-main").scrollWidth > q("#detail-main").clientWidth) return notify("error/transcript");
          step++;
          const captured = new RealSocket("${endpoint}/test/transcript");
          captured.onclose = () => {
            editor.value = "Recover this draft.";
            q("#send").click();
          };
        } else if (step === 1 && action("Check delivery")) {
          step++;
          action("Check delivery").click();
        } else if (step === 2 && action("Resolve")) {
          step++;
          editor.value = "Newer draft";
          editor.dispatchEvent(new Event("input"));
          action("Resolve").click();
          if (action("Restore draft") || q("#receipt textarea")?.value !== "Recover this draft."
            || editor.value !== "Newer draft") return notify("error/draft-conflict");
          action("Back").click();
          editor.value = "";
          editor.dispatchEvent(new Event("input"));
          action("Resolve").click();
          if (!action("Restore draft")) return notify("error/no-recovery");
          action("Restore draft").click();
        } else if (step === 3 && q("#send").ariaDisabled === "false") {
          if (editor.value !== "Recover this draft.") return notify("error/lost-text");
          step++;
          editor.value = "Check pairing first.";
          editor.dispatchEvent(new Event("input"));
          q("#send").click(); q("#send").click();
        } else if (step >= 4 && step <= 6 && action("Check delivery")) {
          const queued = q("#receipt").textContent.includes("Queued on Studio");
          if (queued !== (step === 6)) return notify("error/wrong-queue-status-" + step);
          step++;
          action("Check delivery").click();
        }
        if (!sent && q("#detail-main").textContent.includes("Back online.") && q("#receipt").textContent === "Sent") {
          if (q("#detail-title").textContent !== "Renamed thread" ) return notify("error/stale-view");
          const link = q("#detail-main button[data-localhost]");
          if (!link) return notify("error/localhost-link");
          capturing = true;
          // Revocation follows with the page still open over the client.
          const page = new RealSocket("${endpoint}/test/localhost");
          page.onclose = () => { capturing = false; sent = true; notify("sent"); };
          link.click();
        }
      }, 500);
    ` } });
  const output = join(dir, "DerivedData");
  tool("xcodebuild", "-quiet", "-project", join(app, "PwrAgent.xcodeproj"), "-scheme", "PwrAgent", "-configuration",
    "Debug", "-destination", "id=" + device, "-derivedDataPath", output, "-jobs", "4", "build");
  const product = join(output, "Build/Products/Debug-iphonesimulator/PwrAgent.app");
  const info = (key: string) => tool("plutil", "-extract", key, "raw", join(product, "Info.plist"));
  const bundleId = info("CFBundleIdentifier");
  assert.equal(bundleId, "org.example.PwrAgent.Simulator");
  const primaryIcon = "CFBundleIcons.CFBundlePrimaryIcon";
  assert.equal(info(primaryIcon + ".CFBundleIconName"), "icon");
  assert.ok(statSync(join(product, "Assets.car")).size > 0);
  // iOS 18 also needs the flattened Home Screen icon generated by actool.
  const fallback = info(primaryIcon + ".CFBundleIconFiles.0");
  assert.ok(statSync(join(product, fallback + "@2x.png")).size > 0);
  sim("install", device, product);
  sim("launch", device, bundleId);
  const timer = setTimeout(() => { capture("failure"); result.reject(new Error("Simulator did not finish")); }, 45000);
  try { await result.promise; } finally {
    clearTimeout(timer);
    sim("terminate", device, bundleId);
    raw.close();
  }
  assert.ok([...seen].some(event => event.startsWith("visible/")));
  assert.ok(seen.has("locked"));
  assert.ok(seen.has("storage"));
  assert.ok(seen.has("localhost"));
  assert.equal(opens, 1);
  // The listener took the server's own port, which nothing else held on 127.0.0.1.
  assert.equal(pageHost, "127.0.0.1:" + previewPort);
  assert.ok(origins >= 3);
  assert.equal(refused, 1);
  assert.equal(signIns, 3);
  assert.ok(refreshes >= 2);
  assert.equal(sends, 1);
  assert.equal(missing, 1);
  assert.equal(receipts, 4);
});

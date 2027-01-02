import { createHash } from "node:crypto";
import { connect } from "node:net";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { browserLogin, readCallback } from "../browser-login";
import { ConnectClient } from "../client";
import { DeviceKey } from "../key";

const origin = "https://connect.example.com";
const tokens = {
  access_token: "access", refresh_token: "refresh", expires_in: 900, product: "pwragent",
  workspace: { id: "0".repeat(32), name: "Home" },
};

function start(answer: () => Response, signal = new AbortController().signal, stored?: () => Promise<void>) {
  const exchange = vi.fn(async (_url: unknown, _init?: RequestInit) => answer());
  const client = new ConnectClient({ origin, key: DeviceKey.generate(), fetch: exchange as unknown as typeof fetch });
  let opened!: (url: URL) => void;
  const url = new Promise<URL>(resolve => { opened = resolve; });
  const done = browserLogin(client, address => opened(new URL(address)), signal, stored);
  done.catch(() => undefined);
  return { client, exchange, url, done };
}
const callback = (url: URL, fields: Record<string, string>) =>
  fetch(url.searchParams.get("redirect_uri")! + "?" + new URLSearchParams(fields).toString(), { redirect: "manual" });

describe("Connect browser sign-in", () => {
  it("reads a callback only for its own state, and trusts only its own issuer", () => {
    const text = fc.string({ maxLength: 12 });
    fc.assert(fc.property(
      fc.oneof(fc.constant("right"), text), fc.oneof(fc.constant(origin), text),
      fc.string({ minLength: 1, maxLength: 20 }), text, fc.nat(3), (state, iss, code, extra, turn) => {
        const fields = [["state", state], ["iss", iss], ["code", code], ["x", extra]];
        const query = new URLSearchParams([...fields.slice(turn), ...fields.slice(0, turn)] as [string, string][]);
        const got = readCallback(new URLSearchParams(query.toString()), "right", origin);
        if (state !== "right") expect(got).toBeUndefined();
        else if (iss !== origin) expect(got).toMatchObject({ error: { code: "protocol" } });
        else expect(got).toEqual({ code });
      },
    ));
    for (const repeated of ["state=right&state=right&code=c", "state=right&code=c&code=d"]) {
      expect(readCallback(new URLSearchParams(`${repeated}&iss=${origin}`), "right", origin)).toBeUndefined();
    }
    expect(readCallback(new URLSearchParams({ state: "right", iss: origin, error: "access_denied" }), "right", origin))
      .toMatchObject({ error: { code: "denied" } });
  });

  it("answers other requests, then answers the callback with a page and no redirect", async () => {
    const { client, exchange, url: opened, done } = start(() => new Response(JSON.stringify(tokens)));
    const url = await opened;
    const query = Object.fromEntries(url.searchParams);
    expect(query).toMatchObject({
      response_type: "code", client_id: "pwragent-desktop", scope: "connect", code_challenge_method: "S256",
      dpop_jkt: client.key.id,
    });
    expect(query.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    for (const other of [{ state: "wrong", iss: origin, code: "c" }, {}]) {
      expect((await callback(url, other as Record<string, string>)).status).toBe(404);
    }
    const page = await callback(url, { state: query.state!, iss: origin, code: "good" });
    expect(page.status).toBe(200);
    expect(page.headers.get("location")).toBeNull();
    const text = await page.text();
    expect(text).toContain("<title>PwrAgent is connected</title>");
    expect(text).toContain("You can close this tab.");
    expect(text).not.toMatch(/PwrApps|workspace|profile|Home/i);
    await expect(done).resolves.toMatchObject({ refreshToken: "refresh" });
    expect(exchange).toHaveBeenCalledOnce();
    const sent = new URLSearchParams(exchange.mock.calls[0]![1]!.body as string);
    expect(createHash("sha256").update(sent.get("code_verifier")!).digest("base64url")).toBe(query.code_challenge);
    expect(sent.get("redirect_uri")).toBe(query.redirect_uri);
    // The listener is gone, so the address cannot be used again.
    await expect(callback(url, { state: query.state! })).rejects.toThrow();
  });

  it("survives a request whose target is no address", async () => {
    // Any page in the browser can send these to a local port. One used to end the process.
    const stopping = new AbortController();
    const { url, done } = start(() => new Response(JSON.stringify(tokens)), stopping.signal);
    const port = Number(new URL((await url).searchParams.get("redirect_uri")!).port);
    for (const target of ["//", "///", "//[", "http://[", "*"]) {
      const reply = await new Promise<string>((resolve, reject) => {
        let text = "";
        const socket = connect(port, "127.0.0.1", () => socket.write(`GET ${target} HTTP/1.1\r\nHost: x\r\n\r\n`));
        socket.setEncoding("utf8").on("data", chunk => { text += chunk; }).on("end", () => resolve(text)).on("error", reject);
      });
      expect(reply).toMatch(/^HTTP\/1\.1 404/);
    }
    stopping.abort();
    await expect(done).rejects.toMatchObject({ code: "cancelled" });
  });

  it("shows a page when the exchange is refused, and names the reason", async () => {
    const { url, done } = start(() => new Response(JSON.stringify({ error: "device_revoked" }), { status: 400 }));
    const opened = await url;
    const page = await callback(opened, { state: opened.searchParams.get("state")!, iss: origin, code: "good" });
    expect([page.status, page.headers.get("location")]).toEqual([200, null]);
    const text = await page.text();
    expect(text).toContain("PwrAgent is not connected");
    expect(text).not.toContain("device_revoked");
    await expect(done).rejects.toMatchObject({ code: "device_revoked" });
  });

  it("says that PwrAgent is connected only once the login is stored", async () => {
    for (const outcome of ["stored", "failed", "cancelled"]) {
      let finish!: () => void;
      const stopping = new AbortController();
      const stored = () => new Promise<void>((resolve, reject) => {
        finish = () => outcome === "failed" ? reject(new Error("The key store is locked.")) : resolve();
      });
      const { url, done } = start(() => new Response(JSON.stringify(tokens)), stopping.signal, stored);
      const opened = await url;
      let answered = false;
      const page = callback(opened, { state: opened.searchParams.get("state")!, iss: origin, code: "good" })
        .then(response => response.text()).finally(() => { answered = true; });
      await vi.waitFor(() => expect(finish).toBeDefined());
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(answered).toBe(false);
      if (outcome === "cancelled") stopping.abort();
      finish();
      const text = await page;
      expect([outcome, text.includes("PwrAgent is connected"), text.includes("PwrAgent is not connected")])
        .toEqual([outcome, outcome === "stored", outcome !== "stored"]);
      expect(text).not.toContain("key store");
      if (outcome === "stored") await expect(done).resolves.toMatchObject({ refreshToken: "refresh" });
      else await expect(done).rejects.toThrow(outcome === "failed" ? "key store" : "cancelled");
    }
  });

  it("leaves no login behind when it is cancelled during the exchange", async () => {
    const stopping = new AbortController();
    const { client, exchange, url, done } = start(() => {
      stopping.abort();
      return new Response(JSON.stringify(tokens));
    }, stopping.signal);
    const opened = await url;
    await callback(opened, { state: opened.searchParams.get("state")!, iss: origin, code: "good" }).catch(() => undefined);
    await expect(done).rejects.toMatchObject({ code: "cancelled" });
    await vi.waitFor(() => expect(exchange.mock.calls.map(([to]) => new URL(String(to)).pathname))
      .toEqual(["/oauth/token", "/oauth/revoke"]));
    expect(client.login).toBeUndefined();
  });
});

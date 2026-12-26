import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ConnectClient } from "./client";
import { ConnectError } from "./errors";

const callbackPath = "/callback";
// The service forgets a sign-in after ten minutes.
const waitMs = 600_000;
const requestLimit = 8 << 10;

type Callback = { code: string } | { error: ConnectError };

const same = (left: string, right: string) => {
  const [a, b] = [left, right].map(text => createHash("sha256").update(text).digest());
  return timingSafeEqual(a, b);
};

/**
 * Reads a callback's query. `undefined` means it belongs to some other sign-in,
 * so the caller keeps waiting.
 */
export function readCallback(query: URLSearchParams, state: string, issuer: string): Callback | undefined {
  const one = (name: string) => {
    const values = query.getAll(name);
    return values.length > 1 ? null : values[0];
  };
  const [gotState, iss, code, error] = ["state", "iss", "code", "error"].map(one);
  if ([gotState, iss, code, error].includes(null) || !gotState || !same(gotState, state)) return undefined;
  // RFC 9207: an answer from another server must not reach this token endpoint.
  if (iss !== issuer) return { error: new ConnectError("protocol") };
  if (code && error === undefined) return { code };
  return { error: new ConnectError(code === undefined && error === "access_denied" ? "denied" : "protocol") };
}

function answer(response: ServerResponse, status: number, title: string, text: string) {
  // A page, never a redirect: the browser would block one, or open another sign-in.
  const body = "<!doctype html><html lang=\"en\" style=\"color-scheme:light dark\"><meta charset=\"utf-8\">"
    + `<meta name="viewport" content="width=device-width"><title>${title}</title>`
    + "<body style=\"font:16px/1.5 system-ui;margin:15vh auto;max-width:30em;padding:0 1em\">"
    + `<h1 style="font-size:1.5em">${title}</h1><p>${text}</p></body></html>`;
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
    Connection: "close",
  });
  response.end(body);
}

/**
 * Signs in through this computer's browser (RFC 8252 with PKCE). `opened`
 * receives the address to open, which stays valid until this settles. The page
 * says that PwrAgent is connected only after `stored`.
 */
export async function browserLogin(
  client: ConnectClient, opened: (url: string) => void, signal: AbortSignal, stored?: () => Promise<void>,
) {
  signal.throwIfAborted();
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const server = createServer({ maxHeaderSize: requestLimit, requestTimeout: 10_000, headersTimeout: 10_000 });
  await new Promise<void>((resolve, reject) => {
    server.once("error", () => reject(new ConnectError("network")));
    server.listen(0, "127.0.0.1", resolve);
  });
  const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}${callbackPath}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  try {
    return await new Promise<Awaited<ReturnType<ConnectClient["signIn"]>>>((resolve, reject) => {
      stop = () => reject(new ConnectError("cancelled"));
      signal.addEventListener("abort", stop, { once: true });
      timer = setTimeout(() => reject(new ConnectError("expired")), waitMs);
      let used = false;
      server.on("request", (request, response) => {
        // Any page in the browser can reach this port, also with a target like `//` that is no address.
        const url = URL.canParse(request.url ?? "", redirect) ? new URL(request.url ?? "", redirect) : undefined;
        const found = request.method === "GET" && url?.pathname === callbackPath && !used
          ? readCallback(url.searchParams, state, client.origin)
          : undefined;
        if (!found) return answer(response, 404, "PwrAgent", "Nothing here.");
        used = true;
        const failed = (error: unknown) => {
          answer(response, 200, "PwrAgent is not connected", "You can close this tab. PwrAgent shows what to do next.");
          reject(error instanceof Error ? error : new ConnectError("protocol"));
        };
        if ("error" in found) return failed(found.error);
        client.signIn({
          grant_type: "authorization_code", code: found.code, redirect_uri: redirect, code_verifier: verifier,
        }, signal).then(async login => {
          await stored?.();
          signal.throwIfAborted();
          return login;
        }).then(login => {
          answer(response, 200, "PwrAgent is connected", "You can close this tab.");
          resolve(login);
        }, failed);
      });
      opened(`${client.origin}/oauth/authorize?` + new URLSearchParams({
        response_type: "code", client_id: "pwragent-desktop", redirect_uri: redirect, state, scope: "connect",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
        dpop_jkt: client.key.id,
      }).toString());
    });
  } finally {
    clearTimeout(timer);
    if (stop) signal.removeEventListener("abort", stop);
    // Lets the page just written go out, and ends idle connections.
    server.close();
    server.closeIdleConnections();
  }
}

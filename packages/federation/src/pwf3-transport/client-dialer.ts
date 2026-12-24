import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { Duplex } from "node:stream";
import { outerSocketAgent } from "../outer-socket-agent";
import WebSocket from "ws";
import { offersUpgrade, type QuicOptions } from "../pwf3-quic/upgrade";
import { NegotiationError, pinnedScopes, type Pin } from "../pwf3-crypto/index";
import { RetrySupervisor } from "./retry";
import type { Options, Session } from "./session";
import { bindSocket, subprotocol } from "./ws-carrier";

export interface DialOptions extends Options {
  endpoint: string;
  headers?: Record<string, string>;
  clientCertificate?: string | Buffer;
  clientPrivateKey?: string | Buffer;
  createSocket?: () => Duplex;
  securePairing: boolean;
  pin: Pin;
  /** Outbound request ceiling when the local pin separately limits reverse calls. */
  requestScopes?: bigint;
  /** Offer a later move to native QUIC. The caller starts it with `dialUpgrade`. */
  quic?: QuicOptions;
  subscribePins(refresh: () => void): () => void;
}

export function carrierUrl(endpoint: string, securePairing: boolean, createSocket?: DialOptions["createSocket"]) {
  const url = new URL(endpoint);
  if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol === "http:") url.protocol = "ws:";
  if (createSocket && url.protocol !== "ws:") throw new Error("Invalid SSH federation route");
  if (url.username || url.password || (url.protocol !== "wss:" && ((securePairing && !createSocket) || url.protocol !== "ws:"))) {
    throw new Error("Invalid federation route");
  }
  return new URL("/v3/fed/ws", url);
}

// Only explicitly identified outages can interrupt a first migration trial.
// Ordinary dial errors (including TLS failures) never acquire this type.
export class Pwf3CarrierUnavailableError extends Error {}

// Only an explicit route rejection before authentication can select v1.
export async function dial(options: DialOptions, signal: AbortSignal) {
  signal.throwIfAborted();
  const { pin } = options;
  let scopes: bigint;
  try {
    const localGrant = pinnedScopes(pin, options.pins());
    scopes = options.scopes & (options.requestScopes ?? (localGrant & pin.scopes));
  } catch (cause) {
    throw new Error("Unexpected federation auth response (untrusted PWF3 peer)", { cause });
  }
  if (!scopes || pin.revoked) throw new Error("Unexpected federation auth response (PWF3 grant denied)");
  const { headers, clientCertificate, clientPrivateKey, createSocket, ...sessionOptions } = options;
  const url = carrierUrl(options.endpoint, options.securePairing, createSocket);
  return new Promise<{ session: Session; closed: Promise<void> } | undefined>((resolve, reject) => {
    const socket = new WebSocket(url, subprotocol, {
      // Let the dial promise install application handlers after SESSION_ROLE
      // even if the first application record arrived in the same socket read.
      allowSynchronousEvents: false,
      headers,
      ...(createSocket ? { agent: outerSocketAgent(createSocket) } : { cert: clientCertificate, key: clientPrivateKey }),
      perMessageDeflate: false, maxPayload: 65559, followRedirects: false, handshakeTimeout: 10000,
    });
    let opened = false;
    let receivedFlight = false;
    let unsubscribe: (() => void) | undefined;
    const abort = () => socket.terminate();
    const timer = setTimeout(abort, 15000);
    signal.addEventListener("abort", abort, { once: true });
    const closed = new Promise<void>(finish => socket.once("close", code => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      unsubscribe?.();
      // Only an interrupted, already upgraded socket can select trial fallback.
      // TLS errors precede open. Protocol and policy closes remain rejections.
      if (opened && !receivedFlight && code === 1006 && !signal.aborted) {
        reject(new Pwf3CarrierUnavailableError("PWF3 transport closed during handshake"));
      } else {
        reject(new Error(code === 1003 || code === 1008
          ? "Unexpected federation auth response (PWF3 handshake rejected)"
          : "PWF3 transport closed during handshake"));
      }
      finish();
    }));
    let missingProtocol = false;
    socket.on("error", error => {
      // Wait for ws to validate the 101 response and Sec-WebSocket-Accept.
      if (!signal.aborted && missingProtocol && error.message === "Server sent no subprotocol") resolve(undefined);
      else reject(error);
    });
    socket.once("unexpected-response", (_, response) => {
      if (!signal.aborted && (response.statusCode === 404 || response.statusCode === 426)) resolve(undefined);
      else if (response.statusCode === 401 || response.statusCode === 403) {
        reject(Object.assign(new Error("Unexpected federation auth response (PWF3 upgrade refused)"), {
          statusCode: response.statusCode,
        }));
      } else if (response.statusCode === 503 && response.headers["x-pwragent-error"] === "cloudflare-verifier-unavailable") {
        reject(Object.assign(new Pwf3CarrierUnavailableError(
          "PWF3 gateway Cloudflare Access verification unavailable (HTTP 503). Run Audit Cloudflare settings on the gateway.",
        ), { statusCode: 503 }));
      } else reject(new Error("PWF3 upgrade failed (HTTP " + response.statusCode + ")"));
      response.destroy();
      abort();
    });
    socket.once("upgrade", response => {
      if (!signal.aborted && response.statusCode === 101 && !response.headers["sec-websocket-protocol"]) {
        missingProtocol = true;
      }
    });
    socket.once("open", () => {
      opened = true;
      try {
        const session = bindSocket(socket, {
          ...sessionOptions, scopes, features: offersUpgrade(options.features, options.quic),
          ready(active) {
            clearTimeout(timer);
            signal.throwIfAborted();
            pinnedScopes(pin, options.pins());
            active.refresh();
            options.ready?.(active);
            resolve({ session: active, closed });
          },
        }, pin);
        // Session verifies ServerAccept synchronously. Preserve an explicit
        // authentication failure even if the peer never echoes our close code.
        socket.once("message", () => {
          receivedFlight = true;
          if (session.closeCode === E.ERR_UNSUPPORTED_VERSION) {
            reject(new NegotiationError(session.closeCode));
          } else if (!signal.aborted && socket.readyState === WebSocket.CLOSING) {
            reject(new Error("Unexpected federation auth response (invalid PWF3 ServerAccept)"));
          }
        });
        unsubscribe = options.subscribePins(() => session.refresh());
      } catch (error) {
        reject(error);
        abort();
      }
    });
  });
}

export class ClientDialer extends RetrySupervisor {
  connect(options: DialOptions, legacy: (signal: AbortSignal, ready: () => void) => Promise<void>) {
    this.start(options.pin.id, async (signal, ready) => {
      const result = await dial(options, signal);
      signal.throwIfAborted();
      if (!result) return legacy(signal, ready);
      ready();
      await result.closed;
    });
  }
}

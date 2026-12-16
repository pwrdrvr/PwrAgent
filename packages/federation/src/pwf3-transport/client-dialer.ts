import WebSocket from "ws";
import { pinnedScopes, type Pin } from "../pwf3-crypto/index";
import { RetrySupervisor } from "./retry";
import type { Options, Session } from "./session";
import { bindSocket, subprotocol } from "./ws-carrier";

export interface DialOptions extends Options {
  endpoint: string;
  securePairing: boolean;
  pin: Pin;
  subscribePins(refresh: () => void): () => void;
}

export function carrierUrl(endpoint: string, securePairing: boolean) {
  const url = new URL(endpoint);
  if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol === "http:") url.protocol = "ws:";
  if (url.username || url.password || (url.protocol !== "wss:" && (securePairing || url.protocol !== "ws:"))) {
    throw new Error("Invalid federation route");
  }
  return new URL("/v3/fed/ws", url);
}

// Only an explicit route rejection before authentication can select v1.
export async function dial(options: DialOptions, signal: AbortSignal) {
  signal.throwIfAborted();
  const { pin } = options;
  const scopes = pinnedScopes(pin, options.pins()) & options.scopes & pin.scopes;
  if (!scopes || pin.revoked) throw new Error("Untrusted federation peer");
  const url = carrierUrl(options.endpoint, options.securePairing);
  return new Promise<{ session: Session; closed: Promise<void> } | undefined>((resolve, reject) => {
    const socket = new WebSocket(url, subprotocol, {
      perMessageDeflate: false, maxPayload: 65559, followRedirects: false, handshakeTimeout: 10000,
    });
    let unsubscribe: (() => void) | undefined;
    const abort = () => socket.terminate();
    const timer = setTimeout(abort, 15000);
    signal.addEventListener("abort", abort, { once: true });
    const closed = new Promise<void>(finish => socket.once("close", () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      unsubscribe?.();
      reject(new Error("Unexpected federation auth response (PWF3 handshake closed)"));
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
      else reject(new Error("Unexpected federation auth response (PWF3 upgrade refused)"));
      response.destroy();
      abort();
    });
    socket.once("upgrade", response => {
      if (!signal.aborted && response.statusCode === 101 && !response.headers["sec-websocket-protocol"]) {
        missingProtocol = true;
      }
    });
    socket.once("open", () => {
      try {
        const session = bindSocket(socket, {
          ...options, scopes,
          ready(active) {
            clearTimeout(timer);
            signal.throwIfAborted();
            pinnedScopes(pin, options.pins());
            active.refresh();
            options.ready?.(active);
            resolve({ session: active, closed });
          },
        }, pin);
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

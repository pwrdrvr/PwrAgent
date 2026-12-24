import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { describeIngress } from "../ingress";
import { pairingHttp, type PairingPolicy } from "./pairing-http";
import { acceptUpgrades, offersUpgrade, type QuicOptions } from "../pwf3-quic/upgrade";
import type { Options, Session } from "./session";
import { bindSocket, subprotocol } from "./ws-carrier";

export interface GatewayOptions extends Options {
  pairing: PairingPolicy;
  /** Opt in to native QUIC. Without it the gateway never selects the feature. */
  quic?: QuicOptions;
  observeQuic?: Parameters<typeof acceptUpgrades>[4];
  subscribePins(refresh: () => void): () => void;
}

export function createRoutes(config: GatewayOptions) {
  const pairing = pairingHttp(config.identity, config.pairing);
  const sessions = new Set<Session>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 65559, perMessageDeflate: false });
  const stopping = new AbortController();
  const { quic, observeQuic, ...rest } = config;
  const options: Options = { ...rest, features: offersUpgrade(config.features, quic) };
  function track(session: Session) {
    if (session.signal.aborted) return;
    sessions.add(session);
    session.signal.addEventListener("abort", () => sessions.delete(session), { once: true });
  }
  const accepting: Options = quic ? {
    ...options,
    ready(session) {
      options.ready?.(session);
      acceptUpgrades(session, { ...options, ready(next) {
        track(next);
        options.ready?.(next);
      } }, quic, stopping.signal, observeQuic);
    },
  } : options;
  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    if (request.url !== "/v3/fed/ws" || request.headers["sec-websocket-protocol"] !== subprotocol) {
      socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n", () => socket.destroy());
      return;
    }
    sockets.handleUpgrade(request, socket, head, ws => {
      track(bindSocket(ws, accepting, undefined, describeIngress(request)));
    });
  }
  const unsubscribe = config.subscribePins(() => {
    for (const session of sessions) session.refresh();
  });
  function stop() {
    unsubscribe();
    pairing.close();
    stopping.abort();
    for (const session of sessions) session.close();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
  }
  return { handle: pairing.handle.bind(pairing), upgrade, stop };
}

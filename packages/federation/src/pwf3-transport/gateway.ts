import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { pairingHttp, type PairingPolicy } from "./pairing-http";
import type { Options, Session } from "./session";
import { bindSocket, subprotocol } from "./ws-carrier";

export interface GatewayOptions extends Options {
  pairing: PairingPolicy;
  subscribePins(refresh: () => void): () => void;
}

export function createRoutes(config: GatewayOptions) {
  const pairing = pairingHttp(config.identity, config.pairing);
  const sessions = new Set<Session>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 65559, perMessageDeflate: false });
  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    if (request.url !== "/v3/fed/ws" || request.headers["sec-websocket-protocol"] !== subprotocol) {
      socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n", () => socket.destroy());
      return;
    }
    sockets.handleUpgrade(request, socket, head, ws => {
      const session = bindSocket(ws, config);
      sessions.add(session);
      ws.on("close", () => sessions.delete(session));
    });
  }
  const unsubscribe = config.subscribePins(() => {
    for (const session of sessions) session.refresh();
  });
  function stop() {
    unsubscribe();
    pairing.close();
    for (const session of sessions) session.close();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
  }
  return { handle: pairing.handle.bind(pairing), upgrade, stop };
}

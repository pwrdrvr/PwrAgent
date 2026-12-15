import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { pairingHttp, type PairingPolicy } from "@pwragent/federation/pwf3-transport/pairing-http";
import type { Options, Session } from "@pwragent/federation/pwf3-transport/session";
import { bindSocket, subprotocol } from "@pwragent/federation/pwf3-transport/ws-carrier";
import type { Pwf3IdentityKeyStore } from "./pwf3-identity-key-store";

export interface CarrierConfig extends Omit<Options, "identity"> {
  keys: Pwf3IdentityKeyStore;
  pairing: PairingPolicy;
  port: number;
  subscribePins(refresh: () => void): () => void;
}

export async function startCarrier(host: string, config: CarrierConfig) {
  const identity = await config.keys.loadOrCreate();
  const pairing = pairingHttp(identity, config.pairing);
  const sessions = new Set<Session>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 65559, perMessageDeflate: false });
  const listener = createServer((request, response) => { void pairing.handle(request, response); });
  listener.on("upgrade", (request, socket, head) => {
    if (request.url !== "/v3/fed/ws" || request.headers["sec-websocket-protocol"] !== subprotocol) {
      socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, ws => {
      const session = bindSocket(ws, { ...config, identity });
      sessions.add(session);
      ws.on("close", () => sessions.delete(session));
    });
  });
  const unsubscribe = config.subscribePins(() => {
    for (const session of sessions) session.refresh();
  });
  function stop() {
    unsubscribe();
    pairing.close();
    for (const session of sessions) session.close();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    listener.close();
    listener.closeAllConnections();
  }
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(config.port, host, resolve);
    });
    return { stop, address: listener.address() };
  } catch (error) {
    stop();
    throw error;
  }
}

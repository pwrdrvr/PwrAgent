import type WebSocket from "ws";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { FederationIngress } from "../ingress";
import type { Pin } from "../pwf3-crypto/index";
import { Session, type Options } from "./session";

export const subprotocol = "pwragent-fed.v3";

export function bindSocket(socket: WebSocket, options: Options, pin?: Pin, ingress?: FederationIngress) {
  if (socket.protocol !== subprotocol) {
    socket.terminate();
    throw new Error("Missing PWF3 subprotocol");
  }
  const session = new Session({
    ingress,
    write(bytes, done) {
      socket.send(bytes, { binary: true }, error => error ? session.close() : done());
    },
    // ws.pause/resume delegate to the underlying socket and track receiver drain.
    pause: () => socket.pause(),
    resume: () => socket.resume(),
    close(code) {
      socket.close(code === E.ERR_PROTOCOL_VIOLATION ? 1003 : 1008, String(code));
    },
  }, options, pin);
  socket.on("message", (bytes, binary) => {
    if (!Buffer.isBuffer(bytes)) return session.close(E.ERR_PROTOCOL_VIOLATION);
    session.receive(bytes, binary);
  });
  socket.on("close", () => session.close());
  socket.on("error", () => session.close());
  return session;
}

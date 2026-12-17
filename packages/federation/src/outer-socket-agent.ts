import http from "node:http";
import type { Duplex } from "node:stream";

// One-shot http.Agent that hands the WebSocket upgrade an externally created
// stream (e.g. an SSH stdio forward) instead of dialing TCP itself.
export function outerSocketAgent(createSocket: () => Duplex): http.Agent {
  const agent = new http.Agent({ keepAlive: false });
  (
    agent as http.Agent & { createConnection: () => Duplex }
  ).createConnection = () => createSocket();
  return agent;
}

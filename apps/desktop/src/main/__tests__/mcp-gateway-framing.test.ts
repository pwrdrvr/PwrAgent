import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { McpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";

it("admits the full request before a coalesced follow-up on a gateway socket", () => {
  const lines: string[] = [];
  const gateway = Object.assign(Object.create(McpConnectionGatewayService.prototype), {
    activeRpcSockets: 0, rpcSockets: new Set(), respond: vi.fn(),
  }) as {
    handleBridgeSocket(socket: PassThrough): void;
    handleBridgeLine(socket: PassThrough, line: string, listen: (receive: (value: string) => void) => void): Promise<void>;
  };
  gateway.handleBridgeLine = async (_socket, line, listen) => {
    lines.push(line.trim());
    listen(value => lines.push(value));
  };
  const socket = Object.assign(new PassThrough(), { setTimeout: vi.fn() });
  gateway.handleBridgeSocket(socket);
  try {
    socket.write("{}".padEnd(1024 * 1024 - 1));
    socket.write("\n{\"answer\":true}\n");
    expect(lines).toEqual(["{}", '{"answer":true}']);
  } finally {
    socket.destroy();
  }
});

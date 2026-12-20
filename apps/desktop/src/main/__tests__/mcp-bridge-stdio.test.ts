import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { BridgeStdioTransport } from "../mcp-connections/mcp-bridge-stdio.js";

async function fixture() {
  const input = new PassThrough();
  const output = new PassThrough({ highWaterMark: 1 });
  const transport = new BridgeStdioTransport(input, output, 128);
  const messages: unknown[] = [];
  const errors: Error[] = [];
  transport.onmessage = message => messages.push(message);
  transport.onerror = error => errors.push(error);
  await transport.start();
  return { input, output, transport, messages, errors };
}

const notification = { jsonrpc: "2.0", method: "fixture", params: { text: "🐈" } } as const;
const wire = JSON.stringify(notification);

it("admits two notifications when a read completes an exact-limit request", async () => {
  const { input, transport, messages, errors } = await fixture();
  try {
    input.write(wire.padEnd(126 - (Buffer.byteLength(wire) - wire.length)) + "\r");
    input.write("\n" + wire + "\n");
    expect(errors).toEqual([]);
    expect(messages).toEqual([notification, notification]);
  } finally {
    await transport.close();
  }
});

it("joins a fragmented MCP line only once", async () => {
  const { input, transport, messages } = await fixture();
  const concat = vi.spyOn(Buffer, "concat");
  try {
    for (const byte of Buffer.from(wire + "\n")) input.write(Buffer.from([byte]));
    const copied = concat.mock.results.reduce((sum, result) => sum + result.value.length, 0);
    expect(messages).toEqual([notification]);
    expect(copied).toBeLessThanOrEqual(Buffer.byteLength(wire));
  } finally {
    concat.mockRestore();
    await transport.close();
  }
});

it("recovers from malformed JSON but closes on overflow, even before LF", async () => {
  const { input, messages, errors } = await fixture();
  input.write("!\n" + wire + "\n");
  input.write("x".repeat(129));
  expect(messages).toEqual([notification]);
  expect(errors).toHaveLength(2);
  expect(input.listenerCount("data")).toBe(0);
});

it("waits for stdout to drain and drops a partial line on close", async () => {
  const { input, output, transport, messages } = await fixture();
  const sent = transport.send(notification);
  await new Promise<void>(resolve => output.once("readable", resolve));
  expect(output.listenerCount("drain")).toBe(1);
  expect(output.read().toString()).toBe(wire + "\n");
  await sent;
  input.write(wire);
  await transport.close();
  expect(messages).toEqual([]);
  expect(input.listenerCount("error")).toBe(0);
});

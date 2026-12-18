import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { readMessages } from "../src/wire.js";

function read(chunks, limit) {
  const stream = new EventEmitter();
  const events = [];
  readMessages(stream, limit, message => events.push(message), error => events.push(error.message));
  for (const chunk of chunks) stream.emit("data", chunk);
  stream.emit("end");
  return events;
}

test("a split UTF-8 request and adjacent lines cost at most one join per payload", (t) => {
  const request = { text: "🐈".repeat(16) };
  const payload = Buffer.from(JSON.stringify(request));
  const chunks = Array.from(payload, byte => Buffer.from([byte]));
  chunks.push(Buffer.from("\n\n{}\r\n"));
  const concat = t.mock.method(Buffer, "concat");
  const events = read(chunks, payload.length);
  const copied = concat.mock.calls.reduce((sum, { result }) => sum + result.length, 0);
  assert.deepEqual(events, [request, {}]);
  assert.ok(copied <= payload.length + 3, "copied " + copied + " bytes");
});

test("protocol errors are terminal, including an unfinished line at EOF", () => {
  assert.deepEqual(read([Buffer.from("{}\n{}"), Buffer.from(" \n{}\n")], 2), [{}, "Protocol message exceeds size limit"]);
  assert.deepEqual(read([Buffer.from("[]\n{}\n")], 2), ["Expected a protocol object"]);
  assert.deepEqual(read([Buffer.from("{}")], 2), ["Truncated protocol message"]);
});

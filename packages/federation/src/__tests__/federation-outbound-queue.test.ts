import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { FederationOutboundQueue } from "../federation-outbound-queue";

it("releases canceled envelopes while the outbound socket is still blocked", () => {
  // Isolate forced GC from Vitest. Keep both the queue and its capacity wait
  // live through collection so a stale drain cursor cannot escape detection.
  const moduleUrl = new URL("../federation-outbound-queue.ts", import.meta.url);
  const result = execFileSync(process.execPath, [
    "--expose-gc", "--experimental-transform-types", "--input-type=module", "--eval",
    `
      import { FederationOutboundQueue } from ${JSON.stringify(moduleUrl.href)};
      const blocked = Promise.withResolvers();
      const socket = { readyState: 1, bufferedAmount: 1 };
      const sent = [];
      const queue = new FederationOutboundQueue(socket, frame => sent.push(frame.id), () => blocked.promise);
      const refs = [];
      function churn() {
        for (let batch = 0; batch < 4; batch++) {
          for (let index = 0; index < 32; index++) {
            const frame = { id: String(index) };
            refs.push(new WeakRef(frame));
            queue.send(frame);
          }
          for (let index = 0; index < 32; index++) queue.cancel(String(index));
        }
      }
      churn();
      // A WeakRef keeps its target alive for the rest of the current job.
      await new Promise(resolve => setImmediate(resolve));
      global.gc();
      const retained = refs.filter(ref => ref.deref()).length;
      const size = queue.size;
      queue.send({ id: "live" });
      socket.bufferedAmount = 0;
      blocked.resolve();
      await blocked.promise;
      console.log(JSON.stringify({ size, retained, sent }));
    `,
  ], { encoding: "utf8" });
  expect(JSON.parse(result)).toEqual({ size: 0, retained: 0, sent: ["live"] });
});

it("unlinks duplicate IDs at both ends and fails only outstanding sends on disposal", async () => {
  const socket = { readyState: 1, bufferedAmount: 1 };
  let release!: () => void;
  const waitForCapacity = () => new Promise<void>(resolve => { release = resolve; });
  const sent: string[] = [];
  const failed: string[] = [];
  const queue = new FederationOutboundQueue(socket, frame => {
    sent.push(frame.id);
    socket.bufferedAmount = 1;
  }, waitForCapacity);
  const enqueue = (id: string) => queue.send({
    id, kind: "request", method: "test.method", params: {}, protocolVersion: 1,
    sourceInstanceId: "viewer", targetInstanceId: "owner", createdAt: 1,
  }, { onSendError: () => { failed.push(id); } });
  for (const id of ["drop", "a", "drop", "b", "drop"]) enqueue(id);
  expect(queue.cancel("drop")).toBe(true);
  expect(queue.size).toBe(2);
  enqueue("c");
  socket.bufferedAmount = 0;
  release();
  await Promise.resolve();
  expect(sent).toEqual(["a"]);
  queue.dispose(new Error("closed"));
  release();
  await Promise.resolve();
  expect(failed).toEqual(["b", "c"]);
  expect(queue.size).toBe(0);
});

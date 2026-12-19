import { parentPort, workerData } from "node:worker_threads";
import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import { newQuickJSWASMModuleFromVariant, type QuickJSHandle } from "quickjs-emscripten-core";
import { guestBootstrap } from "./script-guest.ts";

const port = parentPort!;
function fail(): never {
  // Never dump guest exceptions into the host or send host diagnostics back.
  throw new Error("Script executor failed");
}

function readJob(wire: unknown) {
  if (typeof wire !== "string" || Buffer.byteLength(wire) > 1024 * 1024) fail();
  const job: unknown = JSON.parse(wire);
  if (!Array.isArray(job) || job.length !== 5) fail();
  const [version, source, input, tools, timeout] = job;
  if (version !== 1 || typeof source !== "string" || Buffer.byteLength(source) > 132_000
    || !input || typeof input !== "object" || Array.isArray(input)
    || !Array.isArray(tools) || tools.length > 64 || !tools.every(name => typeof name === "string")
    || !Number.isInteger(timeout) || timeout < 1 || timeout > 120_000) fail();
  return { source, payload: JSON.stringify([input, tools]), deadline: performance.now() + timeout };
}

async function execute() {
  const { source, payload, deadline } = readJob(workerData);
  const engine = await newQuickJSWASMModuleFromVariant(variant);
  const runtime = engine.newRuntime();
  runtime.setMemoryLimit(16 * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  runtime.setInterruptHandler(() => performance.now() >= deadline);
  const vm = runtime.newContext();

  // One engine per worker. The owner always terminates the worker, reclaiming
  // the entire WASM instance even on a trap or stuck promise. No host function,
  // module loader or object is installed in the context.
  function evaluate(code: string) {
    const result = vm.evalCode(code, "guest.js", { type: "global", strict: true });
    if (result.error) fail();
    return result.value;
  }
  const bootstrap = evaluate(guestBootstrap);
  const main = evaluate(source);
  const data = vm.newString(payload);
  const started = vm.callFunction(bootstrap, vm.undefined, data, main);
  if (started.error) fail();
  const pump = started.value;
  data.dispose();
  main.dispose();
  bootstrap.dispose();

  function tick(reply?: QuickJSHandle) {
    for (;;) {
      const jobs = runtime.executePendingJobs();
      if (jobs.error) fail();
      const frame = vm.callFunction(pump, vm.undefined, reply ?? vm.undefined);
      reply?.dispose();
      reply = undefined;
      if (frame.error) fail();
      const value = frame.value;
      const type = vm.typeof(value);
      if (type === "undefined") {
        value.dispose();
        if (runtime.hasPendingJob()) continue;
        return;
      }
      if (type !== "string") fail();
      const message = vm.getString(value);
      value.dispose();
      // A fixed invalid sentinel lets the owner quarantine oversized frames
      // without copying an unbounded string into the owner event queue.
      if (Buffer.byteLength(message) > 65_536) {
        port.postMessage("");
        return;
      }
      port.postMessage(message);
    }
  }
  port.on("message", (wire: unknown) => {
    if (typeof wire !== "string" || Buffer.byteLength(wire) > 262_144) fail();
    const reply: unknown = JSON.parse(wire);
    if (!Array.isArray(reply) || reply.length !== 4 || reply[0] !== 1 || !Number.isSafeInteger(reply[1])
      || !["ok", "VALIDATION_ERROR", "CAPABILITY_DENIED", "CALL_FAILED", "OUTPUT_LIMIT",
        "STEP_CONFLICT", "STEP_UNCERTAIN", "TASK_TIMEOUT", "TASK_FAILED", "INVALID_OUTPUT"].includes(reply[2])) fail();
    tick(vm.newString(wire));
  });
  tick();
}

void execute().catch(fail);

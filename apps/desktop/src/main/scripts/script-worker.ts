import { Script } from "node:vm";
import { parseOpenAIDecisionInputSchema } from "@pwragent/shared/openai-decisions";
import type { ScriptDefinition } from "@pwragent/shared/scripts";

// Only the default function is supported. No module loader or host promises
// (including those returned by dynamic import) enter the guest realm.
export function compileScript({ source, manifest }: ScriptDefinition): string {
  if (Object.keys(manifest.inputSchema).length) {
    const schema = parseOpenAIDecisionInputSchema(manifest.inputSchema);
    if (!schema.ok) throw new Error(schema.message);
    if (schema.value.type !== "object") throw new Error("Expected an object input schema");
  }
  const prefix = /^\s*(?:\/\/ @pwragent [^\n]*\n\s*)?export\s+default\s+(?=(?:async\s+)?function\b)/;
  if (!prefix.test(source) || /\bimport\b/.test(source)) {
    throw new Error("Expected export default async function(ctx) without imports");
  }
  const code = '"use strict"; const main = ' + source.replace(prefix, "") + "\n; start(main);";
  new Script(code, { filename: manifest.slug + ".mjs" });
  return code;
}

// A worker owns exactly one realm for one run. The host passes only serialized
// strings. No callbacks, errors, constructors or promises cross into the guest.
export const GUEST = String.raw`
"use strict";
const { start, deliver, drain } = (() => {
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const pending = new Map();
  let next = 0;
  let queue = [];
  let logCount = 0;
  const freeze = value => {
    if (value && (typeof value === "object" || typeof value === "function")) {
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    }
    return value;
  };
  const send = message => {
    const wire = stringify(message);
    if (wire.length > 65536) throw Error("Script message too large");
    queue.push(wire);
  };
  const call = (kind, name, args = {}) => new Promise((resolve, reject) => {
    if (next >= 64) throw Error("Script call limit");
    const id = ++next;
    send({ id, kind, name, args });
    pending.set(id, { resolve, reject });
  });
  const tools = new Proxy(Object.freeze(Object.assign(Object.create(null), {
    call: (name, args) => call("tool", name, args),
  })), {
    get: (target, key) => key === "call" ? target.call : args => call("tool", key, args),
  });
  const log = (name, args) => {
    if (logCount++ < 64) send({ kind: "log", name, args });
  };
  const ctx = freeze({
    input: parse(globalThis.payload), tools,
    kv: {
      digest: value => call("kv", "digest", { value }),
      get: key => call("kv", "get", { key }),
      set: (key, value) => call("kv", "set", { key, value }),
      delete: key => call("kv", "delete", { key }),
    },
    decisions: {
      invoke: (decisionId, input) => call("decision", "invoke", { decisionId, input }),
      invokeBatch: (decisionId, inputs) => call("decision", "invokeBatch", { decisionId, inputs }),
      classify: spec => call("decision", "classify", spec),
    },
    agent: { prompt: spec => call("agent", "prompt", spec) },
    log: (...args) => log("log", args),
    warn: (...args) => log("warn", args),
    error: (...args) => log("error", args),
  });
  delete globalThis.payload;
  return {
    start: async main => {
      try {
        const value = await main(ctx);
        if (pending.size) throw Error("Await all script calls before returning");
        send({ kind: "result", value });
      } catch (error) {
        send({ kind: "failure", value: String(error).slice(0, 1024) });
      }
    },
    deliver: wire => {
      const { id, value, error } = parse(wire);
      const p = pending.get(id);
      pending.delete(id);
      if (error) p.reject(Error(error));
      else p.resolve(value);
    },
    drain: () => {
      const output = stringify(queue);
      queue = [];
      return output;
    },
  };
})();
`;

export const WORKER = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");
const realm = vm.createContext(vm.constants.DONT_CONTEXTIFY, {
  codeGeneration: { strings: false, wasm: false }, microtaskMode: "afterEvaluate",
});
realm.payload = workerData.payload;
realm.console = undefined;
realm.SharedArrayBuffer = undefined;
realm.WebAssembly = undefined;
function tick(code) {
  try {
    vm.runInContext(code, realm);
    const output = vm.runInContext("drain()", realm);
    if (typeof output !== "string" || output.length > 1024 * 1024) throw Error();
    for (const message of JSON.parse(output)) {
      if (typeof message !== "string" || Buffer.byteLength(message) > 65536) throw Error();
      parentPort.postMessage(message);
    }
  } catch {
    parentPort.postMessage('{"kind":"failure","value":"Script execution or output limit failed"}');
  }
}
vm.runInContext(workerData.guest, realm);
parentPort.on("message", wire => tick("deliver(" + JSON.stringify(wire) + ")"));
tick(workerData.code);
`;

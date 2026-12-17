// Evaluated only in QuickJS, before the script. The executor holds the pump
// handle privately. The script only receives guest functions and parsed JSON.
export const guestBootstrap = String.raw`
"use strict";
((payload, main) => {
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const [input, names] = parse(payload);
  const freeze = value => {
    if (value && (typeof value === "object" || typeof value === "function")) {
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    }
    return value;
  };
  for (const fn of [function(){}, async function(){}, function*(){}, async function*(){}]) {
    Object.defineProperty(Object.getPrototypeOf(fn), "constructor", { value: undefined, configurable: false });
  }
  for (const name of ["eval", "Function", "SharedArrayBuffer", "Atomics", "WebAssembly"]) {
    delete globalThis[name];
  }

  const queue = Object.create(null);
  const pending = Object.create(null);
  let next = 0, read = 0, calls = 0, logs = 0, count = 0;
  let incomplete = false;
  const send = (op, value) => {
    const data = stringify(value) ?? "null";
    const id = ++next;
    queue[id] = '[1,' + id + ',"' + op + '",' + data + ']';
    return id;
  };
  const call = (op, args) => new Promise((resolve, reject) => {
    if (incomplete || ++calls > 64) throw Error("Script call limit");
    const id = send(op, args);
    pending[id] = { resolve, reject };
    count++;
  });
  const tools = Object.create(null);
  const invoke = (name, args = {}) => call("tools.call", { name, args });
  tools.call = invoke;
  for (const name of names) tools[name] = args => invoke(name, args);
  const log = (level, args) => {
    if (++logs <= 64) send("log", [level, args]);
  };
  const ctx = freeze({
    input, tools,
    kv: {
      digest: value => call("kv.digest", { value }),
      get: key => call("kv.get", { key }),
      set: (key, value) => call("kv.set", { key, value }),
      delete: key => call("kv.delete", { key }),
    },
    decisions: {
      invoke: (decisionId, input) => call("decisions.invoke", { decisionId, input }),
      invokeBatch: (decisionId, inputs) => call("decisions.invokeBatch", { decisionId, inputs }),
      classify: spec => call("decisions.classify", spec),
    },
    agent: { prompt: spec => call("agent.prompt", spec) },
    log: (...args) => log("log", args),
    warn: (...args) => log("warn", args),
    error: (...args) => log("error", args),
  });
  (async () => {
    try {
      const result = await main(ctx);
      // A premature success cannot supersede the owner's pending-call checks.
      // Wait for the outstanding replies, including catalog denials, before
      // reporting an unawaited-call failure.
      if (count) {
        incomplete = true;
        return;
      }
      send("result", result);
    } catch (error) {
      send("failure", String(error).slice(0, 1024));
    }
  })();
  return wire => {
    if (wire !== undefined) {
      const reply = parse(wire);
      const [version, id, outcome, data] = reply;
      const item = pending[id];
      if (reply.length !== 4 || version !== 1 || !item) throw Error("Invalid reply");
      delete pending[id];
      count--;
      if (outcome === "ok") item.resolve(data);
      else item.reject(Object.assign(Error(data), { code: outcome }));
      if (incomplete && !count) send("failure", "Await all script calls before returning");
    }
    if (next === read) return;
    const message = queue[++read];
    delete queue[read];
    return message;
  };
})
`;

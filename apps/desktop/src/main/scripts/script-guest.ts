// Evaluated only in QuickJS, before the script. The executor holds the pump
// handle privately. The script only receives guest functions and parsed JSON.
export const guestBootstrap = String.raw`
"use strict";
((payload, main) => {
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const codePointAt = Function.prototype.call.bind(String.prototype.codePointAt);
  const frameLimit = 65536;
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
  const send = (op, value, request = false) => {
    const data = stringify(value) ?? "null";
    const id = next + 1;
    const frame = '[1,' + id + ',"' + op + '",' + data + ']';
    // Large replies (including rendered templates) can exceed the smaller
    // request limit. Reject locally before consuming a sequence number.
    if (request && frame.length * 3 > frameLimit) {
      let bytes = frame.length;
      for (let i = 0; i < frame.length && bytes <= frameLimit; i++) {
        const code = codePointAt(frame, i);
        // One byte per UTF-16 unit is already counted, including surrogate pairs.
        if (code >= 65536) i++;
        bytes += code < 128 ? 0 : code < 2048 ? 1 : 2;
      }
      if (bytes > frameLimit) throw Object.assign(Error("Script request too large"), { code: "VALIDATION_ERROR" });
    }
    next = id;
    queue[id] = frame;
    return id;
  };
  const call = (op, args) => new Promise((resolve, reject) => {
    if (incomplete || ++calls > 64) throw Error("Script call limit");
    const id = send(op, args, true);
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
  const prompts = {
    list: scope => invoke("prompt_template_list", { scope }),
    get: (name, scope, version) => invoke("prompt_template_get", { name, scope, version }),
    history: spec => invoke("prompt_template_history", spec),
    restore: spec => invoke("prompt_template_restore", spec),
    upsert: spec => invoke("prompt_template_upsert", spec),
    delete: (name, expectedVersion, reason, scope) => invoke("prompt_template_delete", { name, expectedVersion, reason, scope }),
    preview: (name, vars) => invoke("prompt_template_preview", typeof name === "string" ? { name, vars } : name),
    render: async (name, vars) => {
      const result = await invoke("prompt_template_render", { name, vars });
      if (typeof result?.text !== "string") throw Error("Invalid template result");
      return result.text;
    },
  };
  const expand = async (spec, field, submit) => {
    const { template, vars, ...args } = spec;
    delete args.provenance;
    if (template === undefined && vars !== undefined) throw Error("Vars require a template");
    if (template !== undefined) {
      if (args[field] !== undefined) throw Error("Choose inline text or a template");
      args[field] = await prompts.render(template, vars);
    }
    return submit(args);
  };
  const step = kind => (label, config) => call("step.call", { kind, label, config });
  const ctx = freeze({
    step: {
      rawLlm: step("rawLlm"),
      agentTask: step("agentTask"),
      status: step("status"),
      cancel: step("cancel"),
      swarmScript: step("swarmScript"),
      decision: step("decision"),
    },
    input, tools, prompts,
    scripts: { run: spec => call("scripts.run", spec) },
    kv: {
      digest: value => call("kv.digest", { value }),
      get: key => call("kv.get", { key }),
      set: (key, value) => call("kv.set", { key, value }),
      delete: key => call("kv.delete", { key }),
    },
    decisions: {
      available: () => call("decisions.available", {}),
      invoke: (decisionId, input) => call("decisions.invoke", { decisionId, input }),
      invokeBatch: (decisionId, inputs) => call("decisions.invokeBatch", { decisionId, inputs }),
      classify: spec => call("decisions.classify", spec),
    },
    agent: {
      select: spec => call("agent.select", spec),
      prompt: spec => expand(spec, "prompt", args => call("agent.prompt", args)),
      start: spec => expand(spec, "task", args => invoke("handoff_task", args)),
      status: async ({ backend, threadId, redirectedToTodo }) => {
        if (redirectedToTodo || typeof backend !== "string" || !backend.trim()
          || typeof threadId !== "string" || !threadId.trim()) throw Error("Expected a started child thread");
        return invoke("get_thread_status", { backend, threadId });
      },
    },
    embeddings: { embed: request => invoke("call_mcp_tool", request) },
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

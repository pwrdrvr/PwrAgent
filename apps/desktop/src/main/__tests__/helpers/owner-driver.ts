import type { ChildProcess } from "node:child_process";

type TraceOwnerPhase = (phase: string) => void;

export async function connectOwnerDriver(child: ChildProcess, trace?: TraceOwnerPhase) {
  let output = "";
  let disconnectReason: string | undefined;
  let sequence = 0;
  let closing: Promise<void> | undefined;
  const pending = new Map<number, { method: string; resolve(value: unknown): void; reject(error: Error): void }>();
  const rejectCall = (id: number, reason: string) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    request.reject(new Error(`Owner request ${request.method} (${id}) failed: ${reason}`));
  };
  const failConnection = (reason: string) => {
    disconnectReason ??= reason;
    for (const id of pending.keys()) rejectCall(id, reason);
  };
  const collectOutput = (chunk: string | Buffer) => { output = (output + String(chunk)).slice(-3000); };
  child.stdout?.on("data", collectOutput);
  child.stderr?.on("data", collectOutput);
  if (trace) {
    let line = "";
    child.stderr?.setEncoding("utf8").on("data", (text: string) => {
      const lines = (line + text).split("\n");
      line = lines.pop()?.slice(-3000) ?? "";
      for (const entry of lines) {
        if (entry.startsWith("profile-oracle: ")) trace(`child ${entry.slice("profile-oracle: ".length)}`);
      }
    });
    child.once("spawn", () => trace(`fork:spawn pid=${child.pid}`));
    child.once("close", (code, signal) => {
      trace(`stdio:close code=${code} signal=${signal}`);
      if (code !== 0 && output) trace(`failed-owner-output: ${output}`);
    });
  }
  child.once("disconnect", () => {
    trace?.("ipc:disconnect");
    failConnection("IPC disconnected");
  });
  const exited = new Promise<string | undefined>((resolve, reject) => {
    child.on("error", error => {
      trace?.(`process:error ${error.message}`);
      failConnection(error.message);
      // A spawn error can be terminal without an exit event. Once spawned,
      // keep waiting for this exact child even if its IPC channel fails.
      if (child.pid === undefined) reject(error);
    });
    child.once("exit", (code, signal) => {
      trace?.(`exit code=${code} signal=${signal}`);
      const outcome = signal ? `signal ${signal}` : `code ${code}`;
      failConnection(`owner exited with ${outcome}`);
      resolve(code === 0 ? undefined : outcome);
    });
  });
  const firstMessage = new Promise<{ startupError?: string }>(resolve => child.once("message", resolve));
  const ready = await Promise.race([firstMessage, exited.then(outcome => {
    throw new Error(`Owner exited before readiness (${outcome ?? "code 0"}): ${output}`);
  })]);
  if (ready.startupError) { await exited; throw new Error(ready.startupError); }
  trace?.("ready:received");
  child.on("message", raw => {
    const message = raw as { id: number; result?: unknown; error?: string };
    trace?.(`response:${message.id}:${message.error ? "rejected" : "received"}`);
    const request = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) request?.reject(new Error(message.error)); else request?.resolve(message.result);
  });
  return {
    call: <T>(method: string, params: unknown): Promise<T> => new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { method, resolve: value => resolve(value as T), reject });
      if (!child.connected || disconnectReason) {
        rejectCall(id, disconnectReason ?? "IPC disconnected");
        return;
      }
      trace?.(`request:${id}:${method}:send`);
      try {
        child.send({ id, method, params }, error => {
          if (error) rejectCall(id, error.message);
        });
      } catch (error) {
        rejectCall(id, String(error));
      }
    }),
    close: () => {
      closing ??= (async () => {
        const stop = child.connected ? new Promise<Error | null>(resolve => {
          trace?.("shutdown:send");
          child.send({ method: "stop" }, resolve);
        }).catch((error: Error) => error) : undefined;
        const failure = await exited;
        trace?.("shutdown:joined");
        const sendError = await stop;
        if (failure || sendError) {
          throw new Error(`Owner shutdown failed: ${failure ?? sendError?.message}\n${output}`);
        }
      })();
      return closing;
    },
  };
}

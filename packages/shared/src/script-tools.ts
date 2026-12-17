/** A connector grant is data, never an invocable owner tool name. The first
 * separator after the prefix must identify exactly one connection. */
export function scriptConnectorGrant(connectionId: unknown, toolName: unknown): string | undefined {
  if (typeof connectionId !== "string" || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(connectionId)
    || connectionId.includes("__") || connectionId.endsWith("_")
    || typeof toolName !== "string" || !/^[a-zA-Z0-9_.-]{1,256}$/.test(toolName)) return undefined;
  return "mcp__" + connectionId + "__" + toolName;
}

export function scriptToolName(name: unknown): name is string {
  return typeof name === "string" && /^[a-z][a-z0-9_]{0,95}$/.test(name)
    && !/^(script_|mcp__|call_pwragent_tool$|call_tool$|call$|then$|constructor$)/.test(name)
    && (!name.startsWith("decisions_") || name === "decisions_list");
}

export function scriptToolGrant(name: unknown): name is string {
  if (scriptToolName(name)) return true;
  if (typeof name !== "string" || !name.startsWith("mcp__")) return false;
  const separator = name.indexOf("__", 5);
  return separator > 5 && scriptConnectorGrant(name.slice(5, separator), name.slice(separator + 2)) === name;
}

export type ScriptToolErrorCode = "UNKNOWN_OPERATION" | "CAPABILITY_DENIED" | "VALIDATION_ERROR";

export type ScriptToolDefinitions = Record<string, { input: object; output: unknown }>;

type Arguments<T> = Record<never, never> extends T ? [args?: T] : [args: T];

/** Instantiate with the Definitions exported by script_sdk for this caller. */
export type ScriptTools<T extends ScriptToolDefinitions> = {
  readonly [K in keyof T]: (...args: Arguments<T[K]["input"]>) => Promise<T[K]["output"]>;
} & {
  call<K extends keyof T & string>(name: K, ...args: Arguments<T[K]["input"]>): Promise<T[K]["output"]>;
};

export class ScriptToolError extends Error {
  constructor(readonly code: ScriptToolErrorCode) {
    super(code);
  }
}

/** Capture the connection ID up to the first separator. An underscore in the ID
 * must be followed by a non-underscore. Shared with the role input schema. */
export const SCRIPT_CONNECTOR_GRANT_PATTERN = /^mcp__((?:[a-zA-Z0-9.:-]|_(?!_)){1,256})__[a-zA-Z0-9_.-]{1,256}$/;
export const SCRIPT_SCHEMA_REVISION_PATTERN = /^script-v1:[a-f0-9]{64}$/;

/** A connector grant is data, never an invocable owner tool name. The first
 * separator after the prefix must identify exactly one connection. */
export function scriptConnectorGrant(connectionId: unknown, toolName: unknown): string | undefined {
  if (typeof connectionId !== "string" || connectionId.length > 256
    || connectionId.includes("__") || connectionId.endsWith("_")
    || typeof toolName !== "string" || toolName.length > 256) return undefined;
  const grant = "mcp__" + connectionId + "__" + toolName;
  return SCRIPT_CONNECTOR_GRANT_PATTERN.test(grant) ? grant : undefined;
}

export function scriptToolName(name: unknown): name is string {
  return typeof name === "string" && /^[a-z][a-z0-9_]{0,95}$/.test(name)
    && !/^(script_|mcp__|call_pwragent_tool$|call_tool$|call$|then$|constructor$)/.test(name)
    && (!name.startsWith("decisions_") || name === "decisions_list");
}

export function scriptToolGrant(name: unknown): name is string {
  return scriptToolName(name) || (typeof name === "string" && SCRIPT_CONNECTOR_GRANT_PATTERN.test(name));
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

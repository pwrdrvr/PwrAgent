import type { Readable } from "node:stream";

export const ANTIGRAVITY_PRE_TOOL_USE_FLAG = "--antigravity-pre-tool-use";
export const CODEX_PRE_TOOL_USE_FLAG = "--codex-pre-tool-use";
export const REQUEST_TIMEOUT_MS = 55_000;
export const ANTIGRAVITY_PRE_TOOL_USE_TIMEOUT_MS = 3_000;
export const CODEX_PRE_TOOL_USE_TIMEOUT_MS = 3_000;
export const CODEX_POST_TOOL_USE_TIMEOUT_MS = 5_000;

export type TokenMiserHookDispatch = {
  targetUrl: string;
  timeoutMs: number;
  writeOutput: "always_ask_fallback" | "when_present" | "never";
};

export function resolveTokenMiserHookDispatch(params: {
  modeArg?: string;
  rawHookPayload: string;
  descriptorUrl: string;
}): TokenMiserHookDispatch | undefined {
  if (params.modeArg === ANTIGRAVITY_PRE_TOOL_USE_FLAG) {
    return {
      targetUrl: new URL("/v1/antigravity/pre-tool-use", params.descriptorUrl).toString(),
      timeoutMs: ANTIGRAVITY_PRE_TOOL_USE_TIMEOUT_MS,
      writeOutput: "always_ask_fallback",
    };
  }
  if (params.modeArg === CODEX_PRE_TOOL_USE_FLAG) {
    return {
      targetUrl: new URL("/v1/codex/pre-tool-use", params.descriptorUrl).toString(),
      timeoutMs: CODEX_PRE_TOOL_USE_TIMEOUT_MS,
      writeOutput: "when_present",
    };
  }
  let parsedPayload: Record<string, unknown> | undefined;
  try {
    const value: unknown = JSON.parse(params.rawHookPayload);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      parsedPayload = value as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  if (!parsedPayload) {
    return undefined;
  }
  const isLegacyForkPostToolUse =
    parsedPayload.token_miser_acceptance_version === 1
    || typeof parsedPayload.is_code_mode_nested === "boolean";
  if (!isLegacyForkPostToolUse) {
    if (
      parsedPayload.hook_event_name === "PostToolUse"
      && parsedPayload.tool_name === "Bash"
    ) {
      return {
        targetUrl: new URL("/v1/codex/post-tool-use", params.descriptorUrl).toString(),
        timeoutMs: CODEX_POST_TOOL_USE_TIMEOUT_MS,
        writeOutput: "never",
      };
    }
    return undefined;
  }
  return {
    targetUrl: params.descriptorUrl,
    timeoutMs: REQUEST_TIMEOUT_MS,
    writeOutput: "when_present",
  };
}

export function readTokenMiserHookInput(
  input: Readable,
  maxBytes: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const onData = (chunk: Buffer | string): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes <= maxBytes) {
        chunks.push(buffer);
        return;
      }
      settled = true;
      input.removeListener("data", onData);
      input.destroy();
      reject(new Error(`Token Miser hook input exceeds ${maxBytes} bytes.`));
    };
    input.on("data", onData);
    input.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });
    input.on("error", (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
}

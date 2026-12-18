import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_PRE_TOOL_USE_FLAG,
  ANTIGRAVITY_PRE_TOOL_USE_TIMEOUT_MS,
  CODEX_POST_TOOL_USE_TIMEOUT_MS,
  CODEX_PRE_TOOL_USE_FLAG,
  CODEX_PRE_TOOL_USE_TIMEOUT_MS,
  readTokenMiserHookInput,
  REQUEST_TIMEOUT_MS,
  resolveTokenMiserHookDispatch,
} from "../token-miser/token-miser-hook-input";

describe("readTokenMiserHookInput", () => {
  it("rejects as soon as hook input exceeds its byte limit", async () => {
    const input = new PassThrough();
    const result = readTokenMiserHookInput(input, 8);

    input.write("12345678");
    input.end("9");

    await expect(result).rejects.toThrow("exceeds 8 bytes");
  });
});

describe("resolveTokenMiserHookDispatch", () => {
  const descriptorUrl = "http://127.0.0.1:41234/v1/post-tool-use";

  it("routes Antigravity PreToolUse with ask fallback", () => {
    expect(resolveTokenMiserHookDispatch({
      modeArg: ANTIGRAVITY_PRE_TOOL_USE_FLAG,
      rawHookPayload: "{}",
      descriptorUrl,
    })).toEqual({
      targetUrl: "http://127.0.0.1:41234/v1/antigravity/pre-tool-use",
      timeoutMs: ANTIGRAVITY_PRE_TOOL_USE_TIMEOUT_MS,
      writeOutput: "always_ask_fallback",
    });
  });

  it("routes Codex PreToolUse to /v1/codex/pre-tool-use", () => {
    expect(resolveTokenMiserHookDispatch({
      modeArg: CODEX_PRE_TOOL_USE_FLAG,
      rawHookPayload: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "pnpm test" },
      }),
      descriptorUrl,
    })).toEqual({
      targetUrl: "http://127.0.0.1:41234/v1/codex/pre-tool-use",
      timeoutMs: CODEX_PRE_TOOL_USE_TIMEOUT_MS,
      writeOutput: "when_present",
    });
  });

  it("routes stock upstream Codex Bash PostToolUse to /v1/codex/post-tool-use without stdout output", () => {
    expect(resolveTokenMiserHookDispatch({
      modeArg: "/tmp/bridge.json",
      rawHookPayload: JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: "thread-1",
        turn_id: "turn-1",
        tool_name: "Bash",
        tool_use_id: "call-1",
        tool_response: "ok",
      }),
      descriptorUrl,
    })).toEqual({
      targetUrl: "http://127.0.0.1:41234/v1/codex/post-tool-use",
      timeoutMs: CODEX_POST_TOOL_USE_TIMEOUT_MS,
      writeOutput: "never",
    });
  });

  it("skips stock upstream Codex non-Bash PostToolUse payloads without an HTTP round-trip", () => {
    expect(resolveTokenMiserHookDispatch({
      modeArg: "/tmp/bridge.json",
      rawHookPayload: JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: "thread-1",
        tool_name: "apply_patch",
        tool_use_id: "call-2",
        tool_response: "patched",
      }),
      descriptorUrl,
    })).toBeUndefined();
  });

  it("routes legacy pwrdrvr/codex fork PostToolUse payloads to /v1/post-tool-use", () => {
    expect(resolveTokenMiserHookDispatch({
      modeArg: "/tmp/bridge.json",
      rawHookPayload: JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: "thread-1",
        turn_id: "turn-1",
        tool_name: "Bash",
        tool_use_id: "call-1",
        token_miser_acceptance_version: 1,
        is_code_mode_nested: false,
        tool_response: "big output",
      }),
      descriptorUrl,
    })).toEqual({
      targetUrl: descriptorUrl,
      timeoutMs: REQUEST_TIMEOUT_MS,
      writeOutput: "when_present",
    });
  });

  it("fails open on invalid JSON or non-object payloads", () => {
    expect(resolveTokenMiserHookDispatch({
      modeArg: "/tmp/bridge.json",
      rawHookPayload: "not json",
      descriptorUrl,
    })).toBeUndefined();
    expect(resolveTokenMiserHookDispatch({
      modeArg: "/tmp/bridge.json",
      rawHookPayload: "[]",
      descriptorUrl,
    })).toBeUndefined();
  });
});

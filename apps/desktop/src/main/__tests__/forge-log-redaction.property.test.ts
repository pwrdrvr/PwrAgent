import fc from "fast-check";
import { expect, it } from "vitest";
import { redactForgeLog } from "../pr-status/forge-ci-client";

/*
 * A CI log is text a pull request controls, redacted on the main thread.
 *
 *   1. Redaction hides what the original patterns hid. Those patterns are the
 *      oracle: correct, but quadratic or cubic on some inputs.
 *   2. No input shape makes it freeze the app.
 */
function originalAssignmentAndUrlRedaction(value: string): string {
  return value
    .replace(/(\b(?:authorization|private-token|[a-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)[a-z0-9_-]*)\b["']?\s*[:=]\s*)(?:"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|(?:Bearer\s+|Basic\s+)?[^\s,"']+)/gi, "$1[REDACTED]")
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(/([?&](?:[^=\s&]*(?:token|signature|credential|secret|key)[^=\s&]*)=)[^\s&]+/gi, "$1[REDACTED]");
}

const piece = fc.constantFrom(
  "token", "TOKEN", "secret", "password", "api_key", "api-key", "accesskey", "key", "signature", "credential", "authorization", "Authorization", "private-token",
  "Bearer ", "Basic ", "https://", "http://", "npm", "user", "value1", "é", "x", "7",
  "=", "=", ":", ":", "?", "&", "@", "/", "-", "-", "_", ".", ",", " ", "\n", "\t", "\"", "'", "\\",
);

it.each([
  "proxy-authorization: Bearer abc.def", "authorization-mode: strict", "--token=abc", "-token-: x", "my_token : \"a b\" tail",
  "https://user:pa:ss@host/x https://user:@host", "?a=b?token=x&key=y&plain=z", "??token=x", "foo=\"token=abc\" token='un\\'closed",
])("matches the original redaction of %j", (value) => {
  expect(redactForgeLog(value)).toBe(originalAssignmentAndUrlRedaction(value));
});

it("matches the original redaction of arbitrary text", () => {
  fc.assert(fc.property(fc.array(piece, { maxLength: 14, size: "max" }), (pieces) => {
    const value = pieces.join("");
    expect(redactForgeLog(value)).toBe(originalAssignmentAndUrlRedaction(value));
  }), { numRuns: Number(process.env.MBT_RUNS ?? 300) });
});

// At these sizes the original patterns needed seconds to minutes each, past Vitest's time limit.
it.each(["token-", "a-", "token", "?", "3f2a9c1e-77ab-4c1d-", "token=", "?token", "https://a:", "\"token", "token =\\"])("redacts a 256 KiB line of repeated %j", (unit) => {
  const line = unit.repeat(Math.ceil(262_144 / unit.length));
  expect(redactForgeLog(`http://${line}`).length).toBeGreaterThan(0);
});

it("redacts a 256 KiB run of URL colons", () => {
  const line = `http://${"a:".repeat(131_072)}`;
  expect(redactForgeLog(line)).toBe(line);
});

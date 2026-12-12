import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { acpAssistantTextError } from "../acp/acp-assistant-text-error";
import { acpQuotaDelayMs } from "../acp/acp-quota-holds";

const backend = "acp:antigravity";
const warning = "⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.";

describe("Antigravity assistant errors", () => {
  it("recognizes Google's invalid argument notice", () => {
    expect(acpAssistantTextError(backend, warning)?.message).toBe(warning);
  });

  it("recognizes a single status word and a one-character message", () => {
    const line = "⚠ A (code 100): !";
    expect(acpAssistantTextError(backend, line)?.message).toBe(line);
  });

  it.each([
    "INVALID_ARGUMENT (code 400): missing warning sign",
    "⚠ Invalid_argument (code 400): mixed case",
    "⚠ INVALID__ARGUMENT (code 400): empty word",
    "⚠ UNKNOWN (code 13): short code",
    "⚠ UNKNOWN (code 5000): long code",
    "⚠ UNKNOWN (code 500):   ",
    "⚠ UNKNOWN (code 500):\nnext line",
  ])("leaves ordinary text alone (%s)", (text) => {
    expect(acpAssistantTextError(backend, text)).toBeUndefined();
  });

  it("uses only the last line to distinguish API failures, quota holds and replies", () => {
    fc.assert(fc.property(fc.record({
      status: fc.stringMatching(/^[A-Z]{1,10}(_[A-Z]{1,10}){0,3}$/),
      code: fc.integer({ min: 100, max: 999 }),
      message: fc.string({ minLength: 1 }).filter(text => Boolean(text.trim())),
      sign: fc.constantFrom("⚠ ", "⚠️", "⚠\t", "⚠️  "),
      prior: fc.option(fc.string(), { nil: undefined }),
      seconds: fc.integer({ min: 1, max: 59 }),
      other: fc.constantFrom("acp:gemini", "acp:kimi", "acp:grok"),
    }), ({ status, code, message, sign, prior, seconds, other }) => {
      const line = `${sign}${status} (code ${code}): ${message.trim()}`;
      const quota = `⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ${seconds}s.`;
      const text = `${prior === undefined ? "" : prior + "\r\n"}\t${line}  \n`;
      expect(acpAssistantTextError(backend, text)?.message).toBe(line);
      expect(acpAssistantTextError(other, text)).toBeUndefined();
      expect(acpAssistantTextError(backend, `Example: ${line}`)).toBeUndefined();
      expect(acpAssistantTextError(backend, `${text}More output`)).toBeUndefined();
      const quotaLast = `${text}${quota}`;
      expect(acpAssistantTextError(backend, quotaLast)).toBeUndefined();
      expect(acpQuotaDelayMs(backend, { text: quotaLast })).toBe(seconds * 1000);
      const errorLast = `${quota}\n${line}`;
      expect(acpAssistantTextError(backend, errorLast)?.message).toBe(line);
      expect(acpQuotaDelayMs(backend, { text: errorLast })).toBeUndefined();
    }));
  });
});

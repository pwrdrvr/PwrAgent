import { expect, it } from "vitest";
import { WireErrorCode, wireRetryable } from "@pwragent/shared/contracts/pwf3";
import { expectedNavigationReadFailure, unwrapNavigationRead } from "../navigation-ipc-result";

it.each(Object.values(WireErrorCode))("preserves every wire field for %i despite conflicting text", (code) => {
  const error = { code, retryable: wireRetryable[code], retry_after_ms: 42, detail_code: 7,
    message: "[navigation_busy] Upgrade the owning instance. retained-page budget" };
  const result = structuredClone(expectedNavigationReadFailure(error));
  expect(result).toMatchObject({ ok: false, error });
  expect(() => unwrapNavigationRead(result)).toThrow(expect.objectContaining(error));
});

it("unwraps typed successful navigation data", () => {
  expect(unwrapNavigationRead({ ok: true, value: 42 })).toBe(42);
});

import { retainedPageBudgetDetail } from "@pwragent/shared/contracts/pwf3-domain";
import { expect, it } from "vitest";
import { WireErrorCode, wireRetryable } from "@pwragent/shared/contracts/pwf3";
import { navigationIpcFailure, unwrapNavigationRead } from "../navigation-ipc-result";

it.each(Object.values(WireErrorCode))("preserves every wire field for %i despite conflicting text", (code) => {
  const error = { code, retryable: wireRetryable[code], retry_after_ms: 42, detail_code: 7,
    message: "[navigation_busy] Upgrade the owning instance. retained-page budget" };
  const result = structuredClone(navigationIpcFailure(error));
  expect(result).toMatchObject({ ok: false, error });
  expect(() => unwrapNavigationRead(result)).toThrow(expect.objectContaining(error));
});

it("unwraps typed successful navigation data", () => {
  expect(unwrapNavigationRead({ ok: true, value: 42 })).toBe(42);
});

it("normalizes a remote legacy invalid request without overriding numeric errors", () => {
  const error = Object.assign(new Error("handler_failed: [navigation_invalid_request] Invalid cursor"), {
    code: "handler_failed",
  });
  expect(navigationIpcFailure(error).error.code).toBe(WireErrorCode.ERR_INVALID_REQUEST);
});

it("recovers retained memory detail only from a legacy remote busy failure", () => {
  const message = "handler_failed: [navigation_busy] Navigation query exceeds the process retained-memory budget.";
  const remote = Object.assign(new Error(message), { code: "handler_failed" });
  expect(navigationIpcFailure(remote).error).toMatchObject({
    code: WireErrorCode.ERR_OVERLOADED_BUSY, detail_code: retainedPageBudgetDetail,
  });
  expect(navigationIpcFailure({ code: WireErrorCode.ERR_OVERLOADED_BUSY, message }).error.detail_code).toBeUndefined();
  expect(navigationIpcFailure(Object.assign(new Error("handler_failed: [navigation_busy] Busy"), {
    code: "handler_failed",
  })).error.detail_code).toBeUndefined();
});

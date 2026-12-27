import { retainedPageBudgetDetail } from "@pwragent/shared/contracts/pwf3-domain";
import { expect, it } from "vitest";
import { WireErrorCode as Code } from "@pwragent/shared/contracts/pwf3";
import {
  isNavigationAnchorMissing, isNavigationCursorExpired, navigationPageErrorKind, navigationReadWasBusy,
} from "../navigation-query-state";

it.each(Object.values(Code))("ignores conflicting legacy markers for typed code %i", (code) => {
  const message = "[navigation_busy] [navigation_cursor_expired] navigation_anchor_missing retained-page budget Upgrade the owning instance";
  const error = Object.assign(new Error(message), { code });
  expect(isNavigationCursorExpired(error)).toBe(code === Code.ERR_CURSOR_EXPIRED);
  expect(isNavigationAnchorMissing(error)).toBe(code === Code.ERR_ANCHOR_NOT_FOUND);
  expect(navigationReadWasBusy(message, code)).toBe(code === Code.ERR_OVERLOADED_BUSY || code === Code.ERR_DEADLINE_EXCEEDED);
  const expected = new Map<number, string>([
    [Code.ERR_ITEM_TOO_LARGE, "item-too-large"],
    [Code.ERR_UPGRADE_REQUIRED, "owner-upgrade"],
  ]);
  expect(navigationPageErrorKind(error)).toBe(code === Code.ERR_PEER_OFFLINE || code === Code.ERR_PEER_DISCONNECTED
    ? undefined : expected.get(code) ?? "read-failed");
});

it("distinguishes retained memory from contention without owner copy", () => {
  expect(navigationPageErrorKind("Opaque", Code.ERR_OVERLOADED_BUSY, retainedPageBudgetDetail)).toBe("page-budget");
});

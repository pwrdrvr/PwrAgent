import { describe, expect, it, vi } from "vitest";
import { buildAutoAccessUpgradeNotice } from "../auto-access-upgrade-notice";

describe("buildAutoAccessUpgradeNotice", () => {
  it("builds a sticky neutral notice offering Keep Auto and Use Full Access everywhere", () => {
    const onDismiss = vi.fn();
    const onKeepAuto = vi.fn();
    const onUseFullAccessEverywhere = vi.fn();
    const notice = buildAutoAccessUpgradeNotice({
      onDismiss,
      onKeepAuto,
      onUseFullAccessEverywhere,
    });

    expect(notice).toMatchObject({
      autoDismiss: false,
      id: "auto-access-upgrade",
      title: "New threads start with Full Access",
      tone: "neutral",
    });
    expect(notice.message).toMatch(/Projects with a saved access level keep it/);
    expect(notice.actions?.map((action) => [action.label, action.tone])).toEqual([
      ["Keep Auto", "secondary"],
      ["Use Full Access everywhere", "primary"],
    ]);

    notice.onDismiss?.();
    expect(onDismiss).toHaveBeenCalledTimes(1);
    notice.actions?.[0]?.onClick();
    expect(onKeepAuto).toHaveBeenCalledTimes(1);
    notice.actions?.[1]?.onClick();
    expect(onUseFullAccessEverywhere).toHaveBeenCalledTimes(1);
  });
});

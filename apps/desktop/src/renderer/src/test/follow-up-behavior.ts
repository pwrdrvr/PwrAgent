import { act } from "@testing-library/react";
import type { DesktopFollowUpBehavior } from "@pwragent/shared/contracts/settings";
import { publishFollowUpBehavior } from "../lib/follow-up-behavior";

/** Publish the setting as a settings read would, to every mounted composer. */
export function setFollowUpBehaviorForTests(behavior: DesktopFollowUpBehavior | undefined): void {
  act(() => publishFollowUpBehavior(behavior));
}

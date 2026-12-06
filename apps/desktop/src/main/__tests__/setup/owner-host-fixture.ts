import { beforeEach } from "vitest";
import { installTestOwnerHost } from "../../shell/testing/owner-host-fixture";

beforeEach(async () => {
  await installTestOwnerHost();
  const { gitLaunchCircuitBreaker } = await import("../../git-info/git-launch-circuit-breaker");
  gitLaunchCircuitBreaker.reset();
});

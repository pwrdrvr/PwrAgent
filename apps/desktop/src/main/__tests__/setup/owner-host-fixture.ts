import { beforeEach } from "vitest";
import { gitLaunchCircuitBreaker } from "../../git-info/git-launch-circuit-breaker";
import { installTestOwnerHost } from "../../shell/testing/owner-host-fixture";

beforeEach(() => {
  gitLaunchCircuitBreaker.reset();
  installTestOwnerHost();
});

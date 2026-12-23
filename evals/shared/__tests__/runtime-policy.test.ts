import { createOutpostRuntimePolicy } from "@pwragent/desktop-main/owner-runtime-policy";
import { describe, expect, it } from "vitest";
import { createEvalRuntimePolicy } from "../runtime-policy";

const VALUES = [undefined, "off", "on"];
const NETWORK_ENVS = VALUES.flatMap(shared => VALUES.flatMap(byDefault => VALUES.map(auto => ({
  HOME: "/tmp/eval-home",
  PWRAGENT_HOME: "/tmp/eval-home/pwragent",
  PWRAGENT_OUTPOST_AGENT_NETWORK: shared,
  PWRAGENT_OUTPOST_AGENT_NETWORK_DEFAULT: byDefault,
  PWRAGENT_OUTPOST_AGENT_NETWORK_AUTO: auto,
}))));

describe("eval runtime policy", () => {
  it.each(NETWORK_ENVS)("keeps agent network off for shared=$PWRAGENT_OUTPOST_AGENT_NETWORK default=$PWRAGENT_OUTPOST_AGENT_NETWORK_DEFAULT auto=$PWRAGENT_OUTPOST_AGENT_NETWORK_AUTO", (env) => {
    const policy = createEvalRuntimePolicy({ sandboxByMode: { default: "workspace-write" } }, env);
    expect(policy.agentNetworkByMode).toEqual({ default: false, auto: false });
    expect(policy.sandboxByMode).toEqual({ default: "workspace-write" });
  });

  it("starts from a policy that the operator's environment can open", () => {
    const env = { ...NETWORK_ENVS[0], PWRAGENT_OUTPOST_AGENT_NETWORK: "on" };
    expect(createOutpostRuntimePolicy(env).agentNetworkByMode).toEqual({ default: true, auto: true });
  });
});

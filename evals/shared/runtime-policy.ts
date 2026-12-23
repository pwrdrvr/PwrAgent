import { createOutpostRuntimePolicy, type OwnerRuntimePolicy } from "@pwragent/desktop-main/owner-runtime-policy";

/** Agent network stays off in every sandboxed eval, so callers cannot set it. */
export type EvalRuntimePolicyOverrides = Omit<Partial<OwnerRuntimePolicy>, "agentNetworkByMode">
  & { agentNetworkByMode?: never };

/**
 * The Outpost policy with agent network off, whatever the operator's shell sets.
 *
 * The variables are set as well as the field because `--rev` bundles these
 * drivers with an older desktop-main. Before #5277 its policy had one
 * `agentNetwork` boolean, which it read from PWRAGENT_OUTPOST_AGENT_NETWORK.
 *
 * Codex keys network by sandbox: `default` covers read-only and `auto` covers
 * workspace-write, so both must be off even when only one mode is allowed.
 * Neither covers `danger-full-access`: a matrix run with `--allow-full-access`
 * has no sandbox, so its full-access reviewers can reach the network.
 */
export function createEvalRuntimePolicy(
  overrides: EvalRuntimePolicyOverrides,
  env: NodeJS.ProcessEnv = process.env,
): OwnerRuntimePolicy {
  return {
    ...createOutpostRuntimePolicy({
      ...env,
      PWRAGENT_OUTPOST_AGENT_NETWORK: "off",
      PWRAGENT_OUTPOST_AGENT_NETWORK_DEFAULT: "off",
      PWRAGENT_OUTPOST_AGENT_NETWORK_AUTO: "off",
    }),
    ...overrides,
    agentNetworkByMode: { default: false, auto: false },
  };
}

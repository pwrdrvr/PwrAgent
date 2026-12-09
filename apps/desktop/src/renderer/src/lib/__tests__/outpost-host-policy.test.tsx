import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { FederationPeerRole, OutpostHostPolicyFacts } from "@pwragent/shared/contracts/federation";
import { useOutpostHostPolicy } from "../../components/OutpostHostPolicy";

const before = {
  federationRole: "contained", effectiveRole: "contained", executionModes: ["default", "auto"],
  agentNetworkByMode: { default: false, auto: true }, approvals: "never", codexOpenAiProviderEnabled: true,
} satisfies OutpostHostPolicyFacts;

it("reads after a viewer promotion and hides previously reported policy on demotion", async () => {
  const read = vi.fn(async () => ({ policy: before }));
  const hook = renderHook(({ viewerRole }: { viewerRole: FederationPeerRole }) => useOutpostHostPolicy({
    instanceId: "pwr_outpost", supported: true, connected: true, connectedAt: 100, viewerRole, read,
  }), { initialProps: { viewerRole: "contained" } });
  expect(hook.result.current).toMatchObject({ authorized: false, policy: null });
  expect(read).not.toHaveBeenCalled();
  hook.rerender({ viewerRole: "full" });
  await waitFor(() => expect(hook.result.current.policy).toEqual(before));
  expect(read).toHaveBeenCalledTimes(1);
  hook.rerender({ viewerRole: "contained" });
  expect(hook.result.current).toMatchObject({ authorized: false, policy: null });
  expect(read).toHaveBeenCalledTimes(1);
});

it("replaces online policy after a new owner session, even without an observed disconnect", async () => {
  const after = { ...before, agentNetworkByMode: { default: true, auto: false } };
  const read = vi.fn().mockResolvedValueOnce({ policy: before }).mockResolvedValueOnce({ policy: after });
  const hook = renderHook(({ connectedAt }: { connectedAt: number }) => useOutpostHostPolicy({
    instanceId: "pwr_outpost", supported: true, connected: true, connectedAt, viewerRole: "full", read,
  }), { initialProps: { connectedAt: 100 } });
  await waitFor(() => expect(hook.result.current.policy).toEqual(before));
  hook.rerender({ connectedAt: 200 });
  expect(hook.result.current).toMatchObject({ policy: null, pending: true });
  await waitFor(() => expect(hook.result.current.policy).toEqual(after));
  expect(read).toHaveBeenCalledTimes(2);
});

it("displays newly reported owner facts after a gateway role change on the same connection", async () => {
  const promoted = { ...before, federationRole: "full", effectiveRole: "full" } satisfies OutpostHostPolicyFacts;
  const restricted = { ...promoted, effectiveRole: "contained" } satisfies OutpostHostPolicyFacts;
  const read = vi.fn().mockResolvedValueOnce({ policy: promoted }).mockResolvedValueOnce({ policy: restricted });
  const hook = renderHook(({ role }: { role: FederationPeerRole }) => useOutpostHostPolicy({
    instanceId: "pwr_outpost", supported: true, connected: true, connectedAt: 100, role, viewerRole: "full", read,
  }), { initialProps: { role: "full" } });
  await waitFor(() => expect(hook.result.current.policy).toEqual(promoted));
  hook.rerender({ role: "contained" });
  await waitFor(() => expect(hook.result.current.policy).toEqual(restricted));
  expect(read).toHaveBeenCalledTimes(2);
});

it("does not revive an earlier report when the viewer loses and regains access", async () => {
  const resumed = Promise.withResolvers<{ policy: OutpostHostPolicyFacts }>();
  const updated = { ...before, executionModes: ["default"] } satisfies OutpostHostPolicyFacts;
  const read = vi.fn().mockResolvedValueOnce({ policy: before }).mockReturnValueOnce(resumed.promise);
  const hook = renderHook(({ viewerRole }: { viewerRole: FederationPeerRole }) => useOutpostHostPolicy({
    instanceId: "pwr_outpost", supported: true, connected: true, connectedAt: 100, viewerRole, read,
  }), { initialProps: { viewerRole: "full" } });
  await waitFor(() => expect(hook.result.current.policy).toEqual(before));
  hook.rerender({ viewerRole: "contained" });
  expect(hook.result.current.policy).toBeNull();
  hook.rerender({ viewerRole: "full" });
  expect(hook.result.current).toMatchObject({ policy: null, pending: true });
  await act(async () => { resumed.resolve({ policy: updated }); });
  expect(hook.result.current.policy).toEqual(updated);
});

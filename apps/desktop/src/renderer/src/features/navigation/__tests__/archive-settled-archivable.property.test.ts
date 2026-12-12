import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { FederationCapability, FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { settledThreadArchivable } from "../archive-settled";

/**
 * Which settled threads Archive Settled may archive in a window fronting a
 * peer. The window's backends are the peer's, and the viewer's map of other
 * peers' backends never lists the peer the window fronts.
 *
 * Rule: a peer's window may archive the peer's own threads exactly when the
 * window's backends can archive their source, whatever the other peers'
 * backends, the peer status or the capability grant say. Before the fix it
 * looked the peer up in the other peers' map, so every thread in the window
 * stayed in Settled as "cannot be archived right now".
 */

const PEER: FederationRemoteTarget = { scope: "remote", instanceId: "peer-contrived-studio" };
const OTHER_PEER: FederationRemoteTarget = { scope: "remote", instanceId: "peer-contrived-annex" };

function backend(kind: string, available: boolean, archiveThread: boolean): BackendSummary {
  return {
    kind, label: kind, available, methods: [], capabilities: { archiveThread }, executionModes: [],
  } as unknown as BackendSummary;
}

const CODEX = backend("codex", true, true);

function stamped(
  target: FederationRemoteTarget,
  options: { source?: string; peerStatus?: "connected" | "disconnected"; capabilities?: FederationCapability[] } = {},
): NavigationThreadSummary {
  const source = options.source ?? "codex";
  return {
    id: "contrived-thread", source, title: "Contrived thread", settledAt: 1,
    federation: {
      ref: { backend: source, threadId: "contrived-thread", target },
      instanceLabel: "Studio",
      ...(options.peerStatus ? { peerStatus: options.peerStatus } : {}),
      ...(options.capabilities ? { capabilities: options.capabilities } : {}),
    },
  } as NavigationThreadSummary;
}

describe("settledThreadArchivable in a peer's window", () => {
  const sources = ["codex", "claude"] as const;
  const backendArb = fc.record({
    kind: fc.constantFrom(...sources),
    available: fc.boolean(),
    archiveThread: fc.boolean(),
  }).map((entry) => backend(entry.kind, entry.available, entry.archiveThread));

  it("archives the peer's own threads by the window's backends alone", () => {
    fc.assert(fc.property(
      fc.array(backendArb, { maxLength: 4 }),
      fc.array(backendArb, { maxLength: 4 }),
      fc.constantFrom(...sources),
      fc.constantFrom<"connected" | "disconnected" | undefined>("connected", "disconnected", undefined),
      fc.boolean(),
      (windowBackends, otherBackends, source, peerStatus, grantsTurnControl) => {
        // The viewer's map never lists the peer the window fronts.
        const remote = new Map([[OTHER_PEER.instanceId, otherBackends]]);
        const thread = stamped(PEER, {
          source, ...(peerStatus ? { peerStatus } : {}), ...(grantsTurnControl ? { capabilities: ["turn_control"] } : {}),
        });
        const expected = windowBackends.some((entry) =>
          entry.kind === source && entry.available && entry.capabilities.archiveThread === true);
        expect(settledThreadArchivable(windowBackends, remote, PEER.instanceId)(thread)).toBe(expected);
      },
    ));
  });

  // The counterexample before the fix: every thread the window showed was
  // "cannot be archived right now", because the peer was looked up in the
  // viewer's map of other peers' backends.
  it("archives a peer thread that the window's own Codex can archive", () => {
    const thread = stamped(PEER, { peerStatus: "connected", capabilities: ["turn_control"] });
    expect(settledThreadArchivable([CODEX], new Map(), PEER.instanceId)(thread)).toBe(true);
  });

  it("keeps the local window's rule for a thread on another peer", () => {
    const thread = stamped(OTHER_PEER, { peerStatus: "disconnected", capabilities: ["turn_control"] });
    const remote = new Map([[OTHER_PEER.instanceId, [CODEX]]]);
    expect(settledThreadArchivable([CODEX], remote)(thread)).toBe(false);
    expect(settledThreadArchivable([CODEX], remote)({
      ...thread, federation: { ...thread.federation!, peerStatus: "connected" },
    })).toBe(true);
  });
});

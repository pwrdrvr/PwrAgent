import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { Sidebar } from "../Sidebar";
import { threadSummaryIdentityKey } from "../../../lib/federated-thread-events";
import type { ConsolidatedDirectorySummary } from "../../federation/all-machines-navigation-engine";

afterEach(cleanup);

function makeThread(
  id: string,
  title: string,
  extra: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    id,
    source: "codex",
    title,
    titleSource: "explicit",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    threadStatus: "idle",
    inbox: { inInbox: true },
    linkedDirectories: [{ id: "pwragnt", kind: "local", label: "PwrAgnt", path: "/repo/PwrAgnt" }],
    ...extra,
  };
}

describe("All Machines Sidebar Directories rendering", () => {
  it("renders local and remote thread rows inside expanded consolidated directories without pagedNavigation", () => {
    const localThread = makeThread("local-1", "Local PwrAgnt thread", {
      pinnedRank: "1",
      threadStatus: "active",
    });
    const remoteThread = makeThread("remote-1", "Remote M2 Max thread", {
      federation: {
        ref: buildFederatedThreadRef({
          backend: "codex",
          instanceId: "peer-m2",
          threadId: "remote-1",
        }),
        instanceLabel: "M2 Max",
        peerStatus: "connected",
      },
    });

    const dirKey = "consolidated:repo:github.com/pwrdrvr/pwragent";
    const directory: ConsolidatedDirectorySummary = {
      key: dirKey,
      kind: "directory",
      label: "PwrAgnt",
      path: "/repo/PwrAgnt",
      repositoryKey: "github.com/pwrdrvr/pwragent",
      repositoryKeys: ["github.com/pwrdrvr/pwragent"],
      counts: { total: 2, active: 1, unread: 1, review: 1 },
      threadKeys: [threadSummaryIdentityKey(localThread), threadSummaryIdentityKey(remoteThread)],
      needsAttentionCount: 2,
      latestUpdatedAt: 1_700_000_000_000,
      consolidatedGroup: {
        groupKey: dirKey,
        kind: "directory",
        label: "PwrAgnt",
        repositoryKey: "github.com/pwrdrvr/pwragent",
        repositoryKeys: ["github.com/pwrdrvr/pwragent"],
        instanceIds: ["local", "peer-m2"],
        hasLocalCheckout: true,
        members: [],
        counts: { total: 2, active: 1, unread: 1, review: 1 },
        latestActivityAt: 1_700_000_000_000,
      },
    };

    render(
      <Sidebar
        allMachines
        backends={[]}
        browseMode="directories"
        directories={[directory]}
        directoryIndexReady
        directoryDisclosure={{
          previousSelectedItemKeyRef: { current: undefined },
          handledRevealRequestRef: { current: 0 },
          expandedByKey: { [dirKey]: true },
          unpinnedExpandedByKey: {},
          settledExpandedByKey: {},
          snoozedExpandedByKey: {},
          setExpandedByKey: vi.fn(),
          setUnpinnedExpandedByKey: vi.fn(),
          setSettledExpandedByKey: vi.fn(),
          setSnoozedExpandedByKey: vi.fn(),
        }}
        threads={[localThread, remoteThread]}
        loading={false}
        selectedItemKey={undefined}
        onBrowseModeChange={vi.fn()}
        onCreateThread={vi.fn(async () => undefined)}
        onOpenLaunchpad={vi.fn(async () => undefined)}
        onSelectThread={vi.fn()}
      />,
    );

    expect(screen.getByText("Local PwrAgnt thread")).toBeTruthy();
    expect(screen.getByText("Remote M2 Max thread")).toBeTruthy();
  });

  it("renders matching consolidated threads under a tri-state Directories filter without pagedNavigation", () => {
    const activeThread = makeThread("active-1", "Running turn on M4 Mini", {
      threadStatus: "active",
      inbox: { inInbox: false },
      federation: {
        ref: buildFederatedThreadRef({
          backend: "codex",
          instanceId: "peer-m4",
          threadId: "active-1",
        }),
        instanceLabel: "M4 Mini",
        peerStatus: "connected",
      },
    });
    const reviewThread = makeThread("review-1", "Unread review on local Mac", {
      threadStatus: "idle",
      inbox: { inInbox: true },
    });

    const dirKey = "consolidated:repo:github.com/pwrdrvr/pwragent";
    const directory: ConsolidatedDirectorySummary = {
      key: dirKey,
      kind: "directory",
      label: "PwrAgnt",
      path: "/repo/PwrAgnt",
      repositoryKey: "github.com/pwrdrvr/pwragent",
      repositoryKeys: ["github.com/pwrdrvr/pwragent"],
      counts: { total: 2, active: 1, activeRemote: 1, unread: 1, review: 1 },
      threadKeys: [threadSummaryIdentityKey(activeThread), threadSummaryIdentityKey(reviewThread)],
      needsAttentionCount: 2,
      latestUpdatedAt: 1_700_000_000_000,
      consolidatedGroup: {
        groupKey: dirKey,
        kind: "directory",
        label: "PwrAgnt",
        repositoryKey: "github.com/pwrdrvr/pwragent",
        repositoryKeys: ["github.com/pwrdrvr/pwragent"],
        instanceIds: ["local", "peer-m2"],
        hasLocalCheckout: true,
        members: [],
        counts: { total: 2, active: 1, activeRemote: 1, unread: 1, review: 1 },
        latestActivityAt: 1_700_000_000_000,
      },
    };

    render(
      <Sidebar
        allMachines
        allMachinesFilterMatches={{
          keys: new Set([dirKey]),
          total: 2,
          countByKey: new Map([[dirKey, 2]]),
        }}
        backends={[]}
        browseMode="directories"
        directories={[directory]}
        directoryFilter={{ states: { include: ["active", "review"] } }}
        directoryIndexReady
        threads={[activeThread, reviewThread]}
        loading={false}
        selectedItemKey={undefined}
        onBrowseModeChange={vi.fn()}
        onDirectoryFilterChange={vi.fn()}
        onCreateThread={vi.fn(async () => undefined)}
        onOpenLaunchpad={vi.fn(async () => undefined)}
        onSelectThread={vi.fn()}
      />,
    );

    expect(screen.getByText("Running turn on M4 Mini")).toBeTruthy();
    expect(screen.getByText("Unread review on local Mac")).toBeTruthy();
  });
});

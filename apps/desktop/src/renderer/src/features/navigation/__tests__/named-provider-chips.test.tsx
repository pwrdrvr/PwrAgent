import "@testing-library/jest-dom/vitest";
import type { ReactNode } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  codexModelProviderLabels,
  openCodeModelProviderLabels,
  type ProviderPickerBackend,
} from "@pwragent/shared/provider-picker";
import { type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { ThreadRow } from "../ThreadRow";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationLaunchpadDefaults } from "@pwragent/shared/contracts/navigation";
import { factoryBriefModelSettings } from "../../factory/factory-brief-model";
import { ThreadHeader } from "../../thread-detail/ThreadHeader";
import { ThreadProvidersContext } from "../provider-chip-visibility";
import {
  ThreadProviderCatalogsContext,
  formatThreadProviderLabel,
  type ThreadProviderCatalogs,
} from "../../../lib/thread-provider-label";

afterEach(() => {
  cleanup();
});

/**
 * Two OpenAI-compatible providers registered for Codex, beside OpenAI
 * itself. Both serve `gpt-oss-120b`. MathOS and its URL are placeholders.
 */
const localCodex: ProviderPickerBackend = {
  kind: "codex",
  launchpadOptions: {
    models: [
      { id: "gpt-oss-120b" },
      { id: "@mathos/gpt-oss-120b", providerId: "mathos", providerLabel: "MathOS" },
      { id: "@refuseless/gpt-oss-120b", providerId: "refuseless", providerLabel: "Refuseless" },
    ],
  },
  codexModelProviders: [
    { id: "mathos", name: "MathOS", status: "ready", listedCount: 0, discoveredCount: 1 },
    { id: "refuseless", name: "Refuseless", status: "ready", listedCount: 0, discoveredCount: 1 },
  ],
};

/** A peer that registered a different endpoint under the same id. */
const peerCodex: ProviderPickerBackend = {
  kind: "codex",
  launchpadOptions: { models: [{ id: "@mathos/x", providerId: "mathos", providerLabel: "Peer MathOS" }] },
};

const localOpenCode: ProviderPickerBackend = {
  kind: "acp:opencode",
  launchpadOptions: {
    models: [
      { id: "opencode/big-pickle", label: "Big Pickle" },
      { id: "refuseless/deepseek-v4.1-flash-fast", label: "DeepSeek V4.1 Flash Fast", providerId: "refuseless", providerLabel: "OC Refuseless" },
      { id: "mathos/mathos-1", label: "MathOS 1", providerId: "mathos", providerLabel: "OC MathOS" },
    ],
  },
};

const peerOpenCode: ProviderPickerBackend = {
  kind: "acp:opencode",
  launchpadOptions: {
    models: [{ id: "refuseless/x", providerId: "refuseless", providerLabel: "OC Peer Refuseless" }],
  },
};

const catalogs: ThreadProviderCatalogs = {
  window: codexModelProviderLabels([localCodex]),
  owners: new Map([["peer-1", codexModelProviderLabels([peerCodex])]]),
  openCodeWindow: openCodeModelProviderLabels([localOpenCode]),
  openCodeOwners: new Map([["peer-1", openCodeModelProviderLabels([peerOpenCode])]]),
};

function thread(model: string | undefined, federation?: NavigationThreadSummary["federation"]): NavigationThreadSummary {
  return {
    id: `thread-${model ?? "default"}`,
    title: "Prove the lemma",
    titleSource: "explicit",
    source: "codex",
    executionMode: "default",
    updatedAt: 1,
    inbox: { inInbox: false },
    linkedDirectories: [],
    ...(model ? { model } : {}),
    ...(federation ? { federation } : {}),
  };
}

function withContexts(providers: readonly string[], children: ReactNode) {
  return (
    <ThreadProviderCatalogsContext.Provider value={catalogs}>
      <ThreadProvidersContext.Provider value={providers}>{children}</ThreadProvidersContext.Provider>
    </ThreadProviderCatalogsContext.Provider>
  );
}

describe("a thread on a named Codex model provider", () => {
  it("is named by its provider, not OpenAI, on its row and in its header", () => {
    const mathos = thread("@mathos/gpt-oss-120b");
    const row = render(withContexts(["claude", "codex"], (
      <ThreadRow thread={mathos} onOpenContextMenu={vi.fn()} onSelectThread={vi.fn()} />
    )));
    expect(row.container.querySelector(".thread-row__chip--backend")).toHaveTextContent("MathOS");
    cleanup();
    const header = render(withContexts(["claude", "codex"], <ThreadHeader thread={mathos} />));
    expect(header.container.querySelector(".chip--backend")).toHaveTextContent("MathOS");
  });

  it("keeps its chip for an owner that reports only backend kinds, because it is not OpenAI", () => {
    const { container } = render(withContexts(["codex"], (
      <ThreadRow thread={thread("@refuseless/gpt-oss-120b")} onOpenContextMenu={vi.fn()} onSelectThread={vi.fn()} />
    )));
    expect(container.querySelector(".thread-row__chip--backend")).toHaveTextContent("Refuseless");
  });

  it("hides its chip when every thread runs on that provider, and shows it beside OpenAI threads", () => {
    const row = (providers: readonly string[]) => render(withContexts(providers, (
      <ThreadRow thread={thread("@mathos/gpt-oss-120b")} onOpenContextMenu={vi.fn()} onSelectThread={vi.fn()} />
    )));
    expect(row(["codex:@mathos"]).container.querySelector(".thread-row__chip--backend")).toBeNull();
    cleanup();
    expect(row(["codex", "codex:@mathos"]).container.querySelector(".thread-row__chip--backend"))
      .toHaveTextContent("MathOS");
  });

  it("leaves an OpenAI thread named OpenAI, and hidden when it tells no threads apart", () => {
    expect(formatThreadProviderLabel(thread("gpt-oss-120b"), catalogs)).toBe("OpenAI");
    const { container } = render(withContexts(["codex"], (
      <ThreadRow thread={thread("gpt-oss-120b")} onOpenContextMenu={vi.fn()} onSelectThread={vi.fn()} />
    )));
    expect(container.querySelector(".thread-row__chip--backend")).toBeNull();
  });

  it("names a peer's thread from the peer's catalog, and never from this window's", () => {
    const remote = (instanceId: string) => ({
      ref: { target: { scope: "remote" as const, instanceId }, threadId: "t" },
    }) as unknown as NavigationThreadSummary["federation"];
    expect(formatThreadProviderLabel(thread("@mathos/x", remote("peer-1")), catalogs)).toBe("Peer MathOS");
    // A peer whose catalog this window has not read: the id, not the local name.
    expect(formatThreadProviderLabel(thread("@mathos/x", remote("peer-2")), catalogs)).toBe("mathos");
  });
});

describe("a thread on a named OpenCode third-party provider", () => {
  function openCodeThread(
    model: string | undefined,
    federation?: NavigationThreadSummary["federation"],
  ): NavigationThreadSummary {
    return {
      ...thread(model, federation),
      id: `opencode-${model ?? "default"}`,
      source: "acp:opencode",
    };
  }

  it("labels third-party OpenCode threads as OC <name> on rows and headers, leaving opencode/* as OpenCode", () => {
    const refuseless = openCodeThread("refuseless/deepseek-v4.1-flash-fast");
    const row = render(withContexts(["acp:opencode", "acp:opencode:refuseless"], (
      <ThreadRow thread={refuseless} onOpenContextMenu={vi.fn()} onSelectThread={vi.fn()} />
    )));
    expect(row.container.querySelector(".thread-row__chip--backend")).toHaveTextContent("OC Refuseless");
    cleanup();
    const header = render(withContexts(["acp:opencode", "acp:opencode:refuseless"], (
      <ThreadHeader thread={refuseless} />
    )));
    expect(header.container.querySelector(".chip--backend")).toHaveTextContent("OC Refuseless");
    expect(formatThreadProviderLabel(openCodeThread("mathos/mathos-1"), catalogs)).toBe("OC MathOS");
    expect(formatThreadProviderLabel(openCodeThread("opencode/big-pickle"), catalogs)).toBe("OpenCode");
  });

  it("isolates remote peer OpenCode provider names from the window owner's catalog", () => {
    const remote = (instanceId: string) => ({
      ref: { target: { scope: "remote" as const, instanceId }, threadId: "t" },
    }) as unknown as NavigationThreadSummary["federation"];
    expect(formatThreadProviderLabel(openCodeThread("refuseless/x", remote("peer-1")), catalogs))
      .toBe("OC Peer Refuseless");
    expect(formatThreadProviderLabel(openCodeThread("refuseless/x", remote("peer-2")), catalogs))
      .toBe("OC refuseless");
  });

  it("scopes Factory brief models to the active OC <name> provider and preserves remembered models on switch", () => {
    const backends: BackendSummary[] = [
      {
        kind: "acp:opencode",
        label: "OpenCode",
        available: true,
        capabilities: { createThread: true },
        launchpadOptions: {
          models: [
            {
              id: "refuseless/deepseek-v4.1-flash-fast",
              label: "DeepSeek V4.1 Flash Fast",
              current: true,
              providerId: "refuseless",
              providerLabel: "OC Refuseless",
            },
            {
              id: "refuseless/glm-5.3-abliterated",
              label: "GLM 5.3 Abliterated",
              providerId: "refuseless",
              providerLabel: "OC Refuseless",
            },
            {
              id: "mathos/mathos-1",
              label: "MathOS 1",
              providerId: "mathos",
              providerLabel: "OC MathOS",
            },
            {
              id: "mathos/mathos-2",
              label: "MathOS 2",
              providerId: "mathos",
              providerLabel: "OC MathOS",
            },
          ],
        },
      } as unknown as BackendSummary,
    ];
    const patches: Array<Partial<NavigationLaunchpadDefaults>> = [];
    const settings: NavigationLaunchpadDefaults = {
      backend: "acp:opencode",
      executionMode: "default",
      model: "refuseless/glm-5.3-abliterated",
      providerSettings: {
        "opencode-provider:refuseless": { model: "refuseless/glm-5.3-abliterated" },
        "opencode-provider:mathos": { model: "mathos/mathos-2" },
      },
    };
    const pill = factoryBriefModelSettings({
      settings,
      backends,
      onPatch: (patch) => patches.push(patch),
    });
    expect(pill).toBeDefined();
    expect(pill!.model.models.map((m) => m.id)).toEqual([
      "refuseless/deepseek-v4.1-flash-fast",
      "refuseless/glm-5.3-abliterated",
    ]);
    pill!.provider?.choices?.onChange("opencode-provider:mathos");
    expect(patches).toEqual([
      {
        backend: "acp:opencode",
        codexModelProviderId: undefined,
        model: "mathos/mathos-2",
      },
    ]);
  });
});

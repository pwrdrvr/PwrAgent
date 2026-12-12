// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import fc from "fast-check";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { FederationPeerSummary } from "@pwragent/shared/contracts/federation";
import {
  outpostProxyGrantId,
  outpostProxyPeers,
  suggestOutpostModelProxyId,
  type OutpostModelProxyConfig,
  type OutpostModelProxyRuntimeSnapshot,
} from "@pwragent/shared/outpost-model-proxy";
import type { DesktopApi } from "../../../lib/desktop-api";
import { OutpostModelProxiesSettings } from "../OutpostModelProxiesSettings";

// The promise under test: whatever the operator does to Outpost model proxies,
// every Outpost snippet on screen configures the Outpost correctly (the proxy's
// current id, name and stored placeholder), a Generate save always shows one,
// the editing card closes when a command finishes, focus never drops to <body>
// when a form or snippet closes, and each command costs a bounded number of
// runtime IPC calls.

afterEach(() => {
  cleanup();
});

const PEER_ID = "4f9b407d-2bb9-4893-9b98-28b88952a3de";
const SECOND_PEER = "91b33bc2-46c2-4cb7-911f-41f8665f95b7";
const PEERS: FederationPeerSummary[] = [
  {
    id: PEER_ID,
    label: "Docker Research Outpost",
    role: "client",
    permissionRole: "contained",
    status: "connected",
    capabilities: ["thread_navigation"],
    host: {
      outpost: {
        kind: "outpost",
        role: "remote_agent",
        persistence: "disk_only",
        retainUntil: null,
        threadStorage: "owner",
      },
    },
    canRevoke: true,
  },
];
PEERS.push({ ...PEERS[0]!, id: SECOND_PEER, label: "Docker Build Outpost" });
/** Runtime reads and reconciles one command may cost: a write, a placeholder
 *  change and the settings refresh after it each re-read at most once. */
const RUNTIME_IPC_PER_COMMAND = 3;

type Mode = "keep" | "generate" | "set";
type Command =
  | { kind: "add"; name: string; mode: "generate" | "set"; failFirst?: "retry" | "cancel" }
  | { kind: "edit"; index: number; rename?: string; port?: number; mode: Mode }
  | { kind: "cancel"; index: number; rename?: string }
  | { kind: "remove"; index: number }
  | { kind: "dismiss" };

const names = fc.constantFrom("Alpha", "Beta", "Gamma");
const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({
    kind: fc.constant("add" as const),
    name: names,
    mode: fc.constantFrom("generate" as const, "set" as const),
    // Secure Storage refuses the first placeholder write; the operator then
    // saves again or cancels with the config already written.
    failFirst: fc.option(fc.constantFrom("retry" as const, "cancel" as const), { nil: undefined }),
  }),
  fc.record({
    kind: fc.constant("edit" as const),
    index: fc.nat(1),
    rename: fc.option(names, { nil: undefined }),
    port: fc.option(fc.constantFrom(8787, 8788), { nil: undefined }),
    mode: fc.constantFrom<Mode>("keep", "generate", "set"),
  }),
  fc.record({ kind: fc.constant("cancel" as const), index: fc.nat(1), rename: fc.option(names, { nil: undefined }) }),
  fc.record({ kind: fc.constant("remove" as const), index: fc.nat(1) }),
  fc.constant({ kind: "dismiss" as const }),
);

function baseSnapshot(proxies: DesktopSettingsSnapshot["federation"]["outpostModelProxies"]): DesktopSettingsSnapshot {
  return {
    secretStorage: { available: true, backend: "safeStorage", encrypted: true },
    apiKeys: { keys: [], legacySlots: {} },
    federation: { outpostModelProxies: proxies },
  } as unknown as DesktopSettingsSnapshot;
}

function makeWorld() {
  const stored = new Map<string, string>();
  let configs: OutpostModelProxyConfig[] = [];
  let tokens = 0;
  let runtimeIpc = 0;
  let failNextPlaceholder = false;
  const runtime = (): OutpostModelProxyRuntimeSnapshot => ({
    proxies: configs.flatMap((config) => outpostProxyPeers(config).map((peerId) => ({
      id: config.id,
      name: config.name,
      authorizedPeerId: peerId,
      provisioning: "offline" as const,
      upstreamOrigin: "https://api.example.invalid",
      listenHost: "127.0.0.1",
      listenPort: config.listenPort ?? 8787,
      boundPort: config.listenPort ?? 8787,
      state: "listening" as const,
      code: "listening" as const,
      actionableMessage: `Listening for ${config.name}.`,
      requestCount: 0,
      rejectedCount: 0,
    }))),
  });
  const snapshot = () => baseSnapshot(configs.map((config) => ({
    ...config,
    hasPlaceholder: stored.has(outpostProxyGrantId(config.id, config.authorizedPeerId)),
    hasApiKey: false,
  })));
  const desktopApi = {
    readOutpostModelProxies: async () => {
      runtimeIpc += 1;
      return runtime();
    },
    reconcileOutpostModelProxies: async () => {
      runtimeIpc += 1;
      return runtime();
    },
    setOutpostModelProxyPlaceholder: async (request: { proxyId: string; peerId?: string; mode: string; placeholder?: string }) => {
      const config = configs.find((entry) => entry.id === request.proxyId)!;
      const peer = request.peerId ?? config.authorizedPeerId;
      expect(outpostProxyPeers(config)).toContain(peer);
      const grant = outpostProxyGrantId(config.id, peer);
      if (failNextPlaceholder) {
        failNextPlaceholder = false;
        throw new Error("Keychain locked");
      }
      let generatedPlaceholder: string | undefined;
      if (request.mode === "generate") {
        tokens += 1;
        generatedPlaceholder = `ph_gen${String(tokens).padStart(8, "0")}`;
        stored.set(grant, generatedPlaceholder);
      } else if (request.mode === "set" && request.placeholder) {
        stored.set(grant, request.placeholder);
      }
      return { runtime: runtime(), ...(generatedPlaceholder ? { generatedPlaceholder } : {}) };
    },
  } as unknown as DesktopApi;
  return {
    token: (id: string, peer = PEER_ID) => stored.get(outpostProxyGrantId(id, peer)),
    desktopApi,
    snapshot,
    failNextPlaceholder: () => {
      failNextPlaceholder = true;
    },
    takeRuntimeIpc: () => {
      const count = runtimeIpc;
      runtimeIpc = 0;
      return count;
    },
    write: (next: OutpostModelProxyConfig[]) => {
      const remaining = new Set(next.flatMap((entry) =>
        outpostProxyPeers(entry).map((peer) => outpostProxyGrantId(entry.id, peer))));
      for (const grant of stored.keys()) if (!remaining.has(grant)) stored.delete(grant);
      configs = next;
    },
    ids: () => configs.map((config) => config.id),
    nameOf: (id: string) => configs.find((config) => config.id === id)?.name,
    portOf: (id: string) => String(configs.find((config) => config.id === id)?.listenPort ?? 8787),
  };
}

type World = ReturnType<typeof makeWorld>;

/** Owns the snapshot the way useDesktopSettings does: a write resolves after the
 *  new snapshot is in state, and onSettingsChanged re-reads it. */
function Harness(props: { world: World }) {
  const [snapshot, setSnapshot] = useState(() => props.world.snapshot());
  return (
    <OutpostModelProxiesSettings
      desktopApi={props.world.desktopApi}
      snapshot={snapshot}
      peers={PEERS}
      saving={false}
      onWriteConfig={async (patch) => {
        props.world.write(patch.federation?.outpostModelProxies ?? []);
        setSnapshot(props.world.snapshot());
        return true;
      }}
      onSettingsChanged={async () => {
        setSnapshot(props.world.snapshot());
      }}
    />
  );
}

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function entryFor(id: string): HTMLElement {
  const entry = [...document.querySelectorAll<HTMLElement>("[data-outpost-proxy-id]")]
    .find((element) => element.dataset.outpostProxyId === id);
  if (!entry) throw new Error(`No entry for ${id}`);
  return entry;
}

async function openEdit(id: string) {
  fireEvent.click(within(entryFor(id)).getByRole("button", { name: "Edit" }));
  await flush();
}

function rename(name: string) {
  fireEvent.change(screen.getByPlaceholderText("Refuseless"), { target: { value: name } });
}

function chooseMode(mode: Mode, setToken: string) {
  const label = mode === "keep" ? "Keep stored" : mode === "generate" ? "Generate new" : "Enter existing";
  const radio = screen.queryByRole("radio", { name: label });
  if (radio && radio.getAttribute("aria-checked") !== "true") fireEvent.click(radio);
  if (mode === "set") {
    fireEvent.change(screen.getByLabelText("Existing placeholder token"), { target: { value: setToken } });
  }
}

async function replay(commands: Command[]) {
  const world = makeWorld();
  const view = render(<Harness world={world} />);
  await flush();
  world.takeRuntimeIpc();
  let setTokens = 0;
  try {
    for (const [step, cmd] of commands.entries()) {
      const label = `${step}: ${JSON.stringify(cmd)}`;
      const ids = world.ids();
      let closed = false;
      let generatedFor: string | undefined;
      if (cmd.kind === "add") {
        fireEvent.click(screen.getByRole("button", { name: "Add Outpost proxy" }));
        await flush();
        rename(cmd.name);
        fireEvent.change(screen.getByPlaceholderText("https://api.example.com/v1"), {
          target: { value: "https://api.example.invalid/v1" },
        });
        setTokens += 1;
        chooseMode(cmd.mode, `ph_set${String(setTokens).padStart(8, "0")}`);
        const id = suggestOutpostModelProxyId(cmd.name, new Set(ids));
        if (cmd.failFirst) world.failNextPlaceholder();
        fireEvent.click(screen.getByRole("button", { name: "Save proxy" }));
        await flush();
        if (cmd.failFirst) {
          expect(screen.getByRole("alert").textContent, label).toMatch(/Keychain locked/);
          // The config is written; the form stays open on that proxy.
          expect(world.ids(), label).toContain(id);
          fireEvent.click(screen.getByRole("button", { name: cmd.failFirst === "retry" ? "Save proxy" : "Cancel" }));
          await flush();
        }
        closed = true;
        if (cmd.mode === "generate" && cmd.failFirst !== "cancel") generatedFor = id;
      } else if (cmd.kind === "edit" || cmd.kind === "cancel") {
        const id = ids[cmd.index];
        if (!id) continue;
        const snippetBeforeEdit = entryFor(id).querySelector("pre");
        await openEdit(id);
        if (cmd.rename) rename(cmd.rename);
        if (cmd.kind === "edit" && cmd.port) {
          fireEvent.change(screen.getByLabelText("Host listen port"), { target: { value: String(cmd.port) } });
        }
        if (cmd.kind === "edit") {
          setTokens += 1;
          const mode = cmd.mode === "keep" && !world.token(id) ? "generate" : cmd.mode;
          chooseMode(mode, `ph_set${String(setTokens).padStart(8, "0")}`);
          fireEvent.click(screen.getByRole("button", { name: "Save proxy" }));
          if (mode === "generate" || (mode === "keep" && snippetBeforeEdit)) generatedFor = id;
        } else {
          fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        }
        await flush();
        closed = true;
      } else if (cmd.kind === "remove") {
        const id = ids[cmd.index];
        if (!id) continue;
        await openEdit(id);
        fireEvent.click(screen.getByRole("button", { name: "Remove" }));
        await flush();
        closed = true;
      } else {
        const dismiss = screen.queryByRole("button", { name: "Dismiss" });
        if (!dismiss) continue;
        fireEvent.click(dismiss);
        await flush();
        closed = true;
      }

      // No form stays open once a command settles.
      expect(document.querySelectorAll(".codex-provider-card").length, label).toBe(0);
      // Every proxy has exactly one entry, in config order.
      expect(
        [...document.querySelectorAll<HTMLElement>("[data-outpost-proxy-id]")].map((e) => e.dataset.outpostProxyId),
        label,
      ).toEqual(world.ids());
      // Any snippet on screen configures the Outpost for the proxy as it is now.
      for (const pre of document.querySelectorAll("pre[aria-label='Outpost provider entry']")) {
        const text = pre.textContent ?? "";
        const id = /id = "([^"]+)"/u.exec(text)?.[1] ?? "";
        expect({
          label,
          id,
          name: /name = "(.*)"/u.exec(text)?.[1],
          port: /:(\d+)\/[^/]+\/v1"/u.exec(text)?.[1],
          placeholder: /:\d+\/([^/]+)\/v1"/u.exec(text)?.[1],
        }).toEqual({ label, id, name: world.nameOf(id), port: world.portOf(id), placeholder: world.token(id) });
      }
      // A Generate save always shows the snippet for the token it made.
      if (generatedFor) {
        expect(entryFor(generatedFor).querySelector("pre"), `${label}: snippet shown`).not.toBeNull();
      }
      // Closing a form or snippet keeps focus in the card.
      if (closed) {
        expect(document.activeElement, `${label}: focus`).not.toBe(document.body);
        expect(view.container.contains(document.activeElement), `${label}: focus in card`).toBe(true);
      }
      expect(world.takeRuntimeIpc(), `${label}: runtime IPC`).toBeLessThanOrEqual(RUNTIME_IPC_PER_COMMAND);
    }
  } finally {
    view.unmount();
  }
}

describe("OutpostModelProxiesSettings model", () => {
  it("keeps a manual snippet only while its own grant survives", async () => {
    const world = makeWorld();
    render(<Harness world={world} />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Add Outpost proxy" }));
    rename("Alpha");
    fireEvent.change(screen.getByPlaceholderText("https://api.example.com/v1"), {
      target: { value: "https://api.example.invalid/v1" },
    });
    chooseMode("generate", "");
    const save = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save proxy" }));
      await flush();
    };
    await save();
    const first = world.token("alpha")!;
    const toggleSecond = async () => {
      await openEdit("alpha");
      fireEvent.click(screen.getByRole("switch", { name: /Docker Build Outpost/ }));
      await save();
    };
    await toggleSecond();
    expect(entryFor("alpha").querySelector("pre")?.textContent).toContain(first);
    const rotate = screen.getAllByRole("button", { name: "Rotate token for manual setup" });
    expect(rotate).toHaveLength(2);
    fireEvent.click(rotate[1]!);
    await flush();
    const second = world.token("alpha", SECOND_PEER)!;
    expect(second).not.toBe(first);
    expect(entryFor("alpha").querySelector("pre")?.textContent).toContain(second);
    await toggleSecond();
    expect(world.token("alpha", SECOND_PEER)).toBeUndefined();
    expect(world.token("alpha")).toBe(first);
    expect(entryFor("alpha").querySelector("pre")).toBeNull();
  });

  // Shrunk from seed -1387840274: a Keep stored save after a rename left the
  // snippet naming the proxy by its old name.
  it("renames the snippet when the proxy is renamed and its placeholder kept", async () => {
    await replay([
      { kind: "add", name: "Alpha", mode: "generate" },
      { kind: "edit", index: 0, rename: "Beta", mode: "keep" },
    ]);
  });

  // The same stale copy on the port: the snippet's base_url kept the old port,
  // so an Outpost configured from it called a listener that no longer exists.
  it("moves the snippet's base_url to a new port when the placeholder is kept", async () => {
    await replay([
      { kind: "add", name: "Alpha", mode: "generate" },
      { kind: "edit", index: 0, port: 8788, mode: "keep" },
    ]);
  });

  it("keeps every snippet, form, focus and runtime read consistent across operator actions", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(command, { minLength: 2, maxLength: 5, size: "max" }), async (commands) => {
        cleanup();
        await replay(commands);
      }),
      { numRuns: 5 },
    );
  });
});

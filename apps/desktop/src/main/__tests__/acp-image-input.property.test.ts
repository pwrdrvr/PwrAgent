import fc from "fast-check";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import type { BackendAcpRuntimeCapabilities } from "@pwragent/shared/contracts/backend";
import {
  formatAcpUnviewableImageNotice,
  parseAcpImageLine,
  resolveAcpImageInput,
  type AcpImageInput,
} from "../acp/acp-image-input";
import { AcpSessionReplayNormalizer, acpReplayPromptTextDigest } from "../acp/acp-session-normalizer";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import { buildOpenCodeProviderConfig } from "../acp/opencode-provider-config";
import {
  AcpBackendAdapter,
  inputToAcpPrompt,
  type AcpSessionMetadata,
} from "../app-server/acp-backend-adapter";
import { threadAssetRoot } from "../app-server/thread-assets";

// Rule: a model without image input is never left to search for an attached
// image. Every image in its prompt is announced as one it cannot view, and no
// line names the image the way a file on disk is named.
//
// The decision is driven through the real chain: provider `supportsImage` →
// the OpenCode config PwrAgent stages (`modalities`) → resolveAcpImageInput →
// inputToAcpPrompt. Oracle: OpenCode 1.19.6 forwards an image only to a model
// whose `modalities.input` includes `image` (no `modalities` is text-only),
// and an agent advertising `promptCapabilities.image: false` forwards none.

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7]);
const DATA_URL = `data:image/png;base64,${PNG.toString("base64")}`;
const NOTICE_TAIL = "This model cannot view images; ask the operator to describe it.]";
const owner = { backend: "acp:opencode" as const, threadId: "thread-image-input-property" };

let root: string;
let localPath: string;
let ownedPath: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "pwragent-acp-image-input-"));
  localPath = path.join(root, "PwrSnap-pwragent-high.png");
  await writeFile(localPath, PNG);
  const staged = await inputToAcpPrompt([{ type: "image", url: DATA_URL }], { owner, privateStorageRoots: [] });
  const imagePart = staged?.parts.find((part) => part.type === "image");
  if (imagePart?.type !== "image") throw new Error("staging the owned image produced no image part");
  const url = imagePart.url;
  ownedPath = fileURLToPath(decodeURIComponent(url.slice("pwragent-image://file/".length)));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(threadAssetRoot(owner), { recursive: true, force: true });
});

type ItemSpec =
  | { kind: "text" }
  | { kind: "inline" | "remote" | "local" | "owned"; name?: string };

const itemSpec: fc.Arbitrary<ItemSpec> = fc.oneof(
  fc.constant<ItemSpec>({ kind: "text" }),
  fc.record({
    kind: fc.constantFrom("inline" as const, "remote" as const, "local" as const, "owned" as const),
    name: fc.option(fc.constantFrom("shot.png", "Screen Shot 2026.png", "a.b.png"), { nil: undefined }),
  }),
);

function toInput(spec: ItemSpec, index: number): AppServerTurnInputItem {
  const name = spec.kind === "text" ? undefined : spec.name;
  switch (spec.kind) {
    case "text":
      return { type: "text", text: `What is in this screenshot? (${index})` };
    case "inline":
      return { type: "image", url: DATA_URL, ...(name ? { name } : {}) };
    case "remote":
      return { type: "image", url: "https://example.invalid/picture.png", ...(name ? { name } : {}) };
    case "local":
      return { type: "localImage", path: localPath, ...(name ? { name } : {}) };
    case "owned":
      return { type: "localImage", path: ownedPath, ...(name ? { name } : {}) };
  }
}

function runtimeCapabilities(promptImage: boolean | undefined): BackendAcpRuntimeCapabilities | undefined {
  return promptImage === undefined
    ? undefined
    : { status: "discovered", agentCapabilities: { prompt: { image: promptImage } } } as BackendAcpRuntimeCapabilities;
}

function openCodeConfig(supportsImage: boolean | undefined) {
  const built = buildOpenCodeProviderConfig({
    providers: [{
      id: "flint",
      name: "Flint",
      baseUrl: "http://127.0.0.1:8080/v1",
      models: ["flint"],
      ...(supportsImage === undefined ? {} : { modelMetadata: [{ id: "flint", supportsImage }] }),
    }],
    providerKeys: {},
  });
  if (!built) throw new Error("the Flint provider produced no OpenCode config");
  return built.config;
}

function modelLines(promptContent: readonly { type: string; text?: string }[]): string[] {
  return promptContent.flatMap((block) => block.type === "text" && block.text ? block.text.split("\n") : []);
}

/** A line that names an image as if it were somewhere to look, without saying it is out of reach. */
function isBareImageLine(line: string): boolean {
  return /^\[Local image:/u.test(line)
    || /^Attached image filename:/u.test(line)
    || line === "[Image attachment]";
}

describe("ACP image input for a model that cannot view images", () => {
  it("announces every image as unviewable and never names one as a file to find", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(itemSpec, { minLength: 1, maxLength: 4 }).filter((items) => items.some((item) => item.kind !== "text")),
      fc.constantFrom<boolean | undefined>(true, false, undefined),
      fc.constantFrom<boolean | undefined>(true, false, undefined),
      fc.constantFrom("flint/flint", "opencode/big-pickle"),
      async (specs, promptImage, supportsImage, model) => {
        const config = openCodeConfig(supportsImage);
        expect(Object.keys(config.provider.flint?.models ?? {})).toEqual(["flint"]);
        const imageInput = resolveAcpImageInput({
          runtimeCapabilities: runtimeCapabilities(promptImage),
          model,
          openCodeConfig: config,
        });
        const canView = promptImage !== false && (model === "flint/flint" ? supportsImage === true : undefined);
        // An agent that declares no image prompts refuses the block itself;
        // a text-only model behind an image-taking agent only cannot see it.
        expect(imageInput).toBe(
          promptImage === false
            ? "refused"
            : canView === undefined ? "unknown" : canView ? "viewable" : "unviewable",
        );

        const input = specs.map(toInput);
        const payload = await inputToAcpPrompt(input, { owner, privateStorageRoots: [], imageInput });
        const lines = modelLines(payload?.promptContent ?? []);
        const notices = lines.filter((line) => line.endsWith(NOTICE_TAIL));
        const images = specs.filter((spec) => spec.kind !== "text");
        // ACP: a client sends image blocks only to an agent whose
        // `promptCapabilities.image` allows them.
        const imageBlocks = (payload?.promptContent ?? []).filter((block) => block.type === "image");
        if (promptImage === false) {
          expect(imageBlocks).toEqual([]);
        }

        if (canView === false) {
          expect(lines.filter(isBareImageLine)).toEqual([]);
          expect(notices).toHaveLength(images.length);
          for (const [index, spec] of images.entries()) {
            if (spec.name) {
              expect(parseAcpImageLine(notices[index]!)).toBe(spec.name);
            }
          }
        } else {
          expect(notices).toEqual([]);
        }
        // The transcript replays each image under the name the model was given.
        const alts = payload?.parts.flatMap((part) => part.type === "image" && part.alt ? [part.alt] : []) ?? [];
        expect(notices.map((line) => parseAcpImageLine(line))).toEqual(canView === false ? alts : []);
      },
    ), { numRuns: 60 });
  });

  it("tells an agent without image prompts about a pasted, unnamed image (shrunk counterexample)", async () => {
    const imageInput = resolveAcpImageInput({ runtimeCapabilities: runtimeCapabilities(false) });
    const payload = await inputToAcpPrompt([{ type: "image", url: DATA_URL }], {
      owner, privateStorageRoots: [], imageInput,
    });
    const lines = modelLines(payload?.promptContent ?? []);
    expect(lines.filter(isBareImageLine)).toEqual([]);
    expect(lines).toEqual([expect.stringMatching(/^\[Image attached: .+\. This model cannot view images; ask the operator to describe it\.\]$/u)]);
  });

  it("keeps the OpenCode text-only Flint capture's prompt free of a file to find", async () => {
    // The live session: OpenCode on a local llama.cpp provider with no
    // `supports_image`, and a PwrSnap screenshot attached from disk.
    const imageInput = resolveAcpImageInput({
      runtimeCapabilities: runtimeCapabilities(true),
      model: "flint/flint",
      openCodeConfig: openCodeConfig(undefined),
    });
    const payload = await inputToAcpPrompt([
      { type: "text", text: "What is in the attached screenshot?" },
      { type: "localImage", name: "PwrSnap-pwragent-high.png", path: localPath },
    ], { imageInput });
    expect(payload?.promptContent).toEqual([
      { type: "text", text: "What is in the attached screenshot?" },
      { type: "text", text: formatAcpUnviewableImageNotice("PwrSnap-pwragent-high.png") },
      { type: "image", mimeType: "image/png", data: PNG.toString("base64") },
    ]);
    expect(formatAcpUnviewableImageNotice("PwrSnap-pwragent-high.png")).toBe(
      "[Image attached: PwrSnap-pwragent-high.png. This model cannot view images; ask the operator to describe it.]",
    );
  });
});

describe("AcpBackendAdapter.resolveImageInput", () => {
  it("reads the session's OpenCode model against the config OpenCode is given, once per config generation", async () => {
    let supportsImage: boolean | undefined;
    const resolveOpenCodeRuntimeConfig = vi.fn(() => ({ config: openCodeConfig(supportsImage), env: {}, providerCount: 1 }));
    const agent = {
      backendId: "acp:opencode",
      registryId: "opencode",
      name: "OpenCode",
      distributionKind: "local",
      installStatus: "installed",
      runtimeCapabilities: runtimeCapabilities(true),
    } as unknown as AcpInstalledAgentRecord;
    const session = {
      backendId: "acp:opencode",
      sessionId: "thread-flint",
      title: "Flint",
      createdAt: 1,
      updatedAt: 1,
      status: "idle",
      acpRuntime: { currentModelId: "flint/flint" },
    } as unknown as AcpSessionMetadata;
    const adapter = new AcpBackendAdapter({
      captureStores: [],
      discoverLocalAcpAgents: async () => [],
      acpAgentStore: { getInstalledAgent: () => agent, listInstalledAgents: () => [agent], upsertInstalledAgent: () => {} },
      acpSessionStore: { getSession: () => session, listSessions: () => [session] },
      emit: async () => {},
      handleServerRequest: async () => ({}),
      resolveOpenCodeRuntimeConfig,
    });
    try {
      await expect(adapter.resolveImageInput("acp:opencode", "thread-flint")).resolves.toBe("unviewable");
      await expect(adapter.resolveImageInput("acp:opencode", "thread-flint")).resolves.toBe("unviewable");
      // A model the staged config does not define keeps the plain line.
      await expect(adapter.resolveImageInput("acp:opencode", "thread-flint", "opencode/big-pickle")).resolves.toBe("unknown");
      expect(resolveOpenCodeRuntimeConfig).toHaveBeenCalledTimes(1);

      // The operator marks the model as image-capable; Settings invalidates the config.
      supportsImage = true;
      adapter.invalidateOpenCodeRuntimeConfig();
      await expect(adapter.resolveImageInput("acp:opencode", "thread-flint")).resolves.toBe("viewable");
      expect(resolveOpenCodeRuntimeConfig).toHaveBeenCalledTimes(2);
    } finally {
      await adapter.close();
    }
  });
});

describe("OpenCode model options", () => {
  it("mark a text-only model so the composer refuses its images, once the staged config resolves", async () => {
    let supportsImage: boolean | undefined;
    const resolveOpenCodeRuntimeConfig = vi.fn(async () => ({ config: openCodeConfig(supportsImage), env: {}, providerCount: 1 }));
    const agent = {
      backendId: "acp:opencode",
      registryId: "opencode",
      name: "OpenCode",
      distributionKind: "local",
      installStatus: "installed",
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        checkedAt: 1,
        agentCapabilities: { prompt: { image: true } },
        models: {
          currentModelId: "flint/flint",
          availableModels: [
            { id: "flint/flint", label: "Flint/Flint" },
            { id: "opencode/big-pickle", label: "OpenCode Zen/Big Pickle" },
          ],
        },
      },
    } as unknown as AcpInstalledAgentRecord;
    const emitted: string[] = [];
    const adapter = new AcpBackendAdapter({
      captureStores: [],
      discoverLocalAcpAgents: async () => [],
      acpAgentStore: { getInstalledAgent: () => agent, listInstalledAgents: () => [agent], upsertInstalledAgent: () => {} },
      acpSessionStore: { getSession: () => undefined, listSessions: () => [] },
      emit: async (event) => { emitted.push(event.notification.method); },
      handleServerRequest: async () => ({}),
      resolveOpenCodeRuntimeConfig,
    });
    const imageSupport = () => Object.fromEntries(
      (adapter.getLaunchpadOptions("acp:opencode")?.models ?? []).map((model) => [model.id, model.supportsImage]),
    );
    try {
      // Before the config is known the options go out unmarked, and one
      // background resolve starts however often they are read.
      expect(imageSupport()).toEqual({ "flint/flint": undefined, "opencode/big-pickle": undefined });
      expect(imageSupport()).toEqual({ "flint/flint": undefined, "opencode/big-pickle": undefined });
      await vi.waitFor(() => expect(emitted).toEqual(["backend/providerStatus/updated"]));
      expect(resolveOpenCodeRuntimeConfig).toHaveBeenCalledTimes(1);

      // No `supports_image`: OpenCode gives the model text only. Its own
      // catalog's models are not PwrAgent's to judge.
      expect(imageSupport()).toEqual({ "flint/flint": false, "opencode/big-pickle": undefined });
      const summary = (await adapter.describeInstalledBackends()).find((entry) => entry.kind === "acp:opencode");
      expect(summary?.launchpadOptions?.models?.find((model) => model.id === "flint/flint")?.supportsImage).toBe(false);

      supportsImage = true;
      adapter.invalidateOpenCodeRuntimeConfig();
      expect(imageSupport()["flint/flint"]).toBeUndefined();
      await vi.waitFor(() => expect(emitted).toHaveLength(2));
      expect(imageSupport()).toEqual({ "flint/flint": true, "opencode/big-pickle": undefined });
      expect(resolveOpenCodeRuntimeConfig).toHaveBeenCalledTimes(2);
    } finally {
      await adapter.close();
    }
  });
});

describe("OpenCode config resolution for image support", () => {
  function openCodeAdapter(resolveOpenCodeRuntimeConfig: () => Promise<{ config: ReturnType<typeof openCodeConfig>; env: Record<string, string>; providerCount: number }>) {
    const agent = {
      backendId: "acp:opencode",
      registryId: "opencode",
      name: "OpenCode",
      distributionKind: "local",
      installStatus: "installed",
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        checkedAt: 1,
        models: { currentModelId: "flint/flint", availableModels: [{ id: "flint/flint", label: "Flint/Flint" }] },
      },
    } as unknown as AcpInstalledAgentRecord;
    const session = {
      backendId: "acp:opencode",
      sessionId: "thread-flint",
      title: "Flint",
      createdAt: 1,
      updatedAt: 1,
      status: "idle",
      acpRuntime: { currentModelId: "flint/flint" },
    } as unknown as AcpSessionMetadata;
    return new AcpBackendAdapter({
      captureStores: [],
      discoverLocalAcpAgents: async () => [],
      acpAgentStore: { getInstalledAgent: () => agent, listInstalledAgents: () => [agent], upsertInstalledAgent: () => {} },
      acpSessionStore: { getSession: () => session, listSessions: () => [session] },
      emit: async () => {},
      handleServerRequest: async () => ({}),
      resolveOpenCodeRuntimeConfig,
    });
  }

  it("resolves the config once when a turn, a steer and the model picker all need it", async () => {
    const resolveOpenCodeRuntimeConfig = vi.fn(async () => ({ config: openCodeConfig(undefined), env: {}, providerCount: 1 }));
    const adapter = openCodeAdapter(resolveOpenCodeRuntimeConfig);
    try {
      const [first, second] = await Promise.all([
        adapter.resolveImageInput("acp:opencode", "thread-flint"),
        adapter.resolveImageInput("acp:opencode", "thread-flint"),
      ]);
      expect([first, second]).toEqual(["unviewable", "unviewable"]);
      expect(resolveOpenCodeRuntimeConfig).toHaveBeenCalledTimes(1);
    } finally {
      await adapter.close();
    }
  });

  // Scaling: before the shared resolve, resolves grew as generations x
  // (turns + 1): 272 for 16 Settings changes with 16 turns each.
  it("resolves once per config generation however many turns and picker reads overlap", async () => {
    const resolveOpenCodeRuntimeConfig = vi.fn(async () => ({ config: openCodeConfig(undefined), env: {}, providerCount: 1 }));
    const adapter = openCodeAdapter(resolveOpenCodeRuntimeConfig);
    try {
      for (let generation = 0; generation < 3; generation += 1) {
        if (generation > 0) adapter.invalidateOpenCodeRuntimeConfig();
        const turns = Array.from({ length: 16 }, () => {
          adapter.getLaunchpadOptions("acp:opencode");
          return adapter.resolveImageInput("acp:opencode", "thread-flint");
        });
        await expect(Promise.all(turns)).resolves.toEqual(Array(16).fill("unviewable"));
        expect(resolveOpenCodeRuntimeConfig).toHaveBeenCalledTimes(generation + 1);
      }
    } finally {
      await adapter.close();
    }
  });

  it("answers a steer from the config already recorded, without resolving it again", async () => {
    let release: () => void = () => {};
    const resolveOpenCodeRuntimeConfig = vi.fn(() => new Promise<{ config: ReturnType<typeof openCodeConfig>; env: Record<string, string>; providerCount: number }>((resolve) => {
      release = () => resolve({ config: openCodeConfig(undefined), env: {}, providerCount: 1 });
    }));
    const adapter = openCodeAdapter(resolveOpenCodeRuntimeConfig);
    try {
      // Nothing recorded yet: a steer does not wait on a resolve.
      await expect(adapter.resolveImageInput("acp:opencode", "thread-flint", undefined, { useRecordedConfig: true }))
        .resolves.toBe("unknown");
      const turn = adapter.resolveImageInput("acp:opencode", "thread-flint");
      release();
      await expect(turn).resolves.toBe("unviewable");
      adapter.invalidateOpenCodeRuntimeConfig();
      // The running OpenCode still has the recorded config until it is replaced.
      await expect(adapter.resolveImageInput("acp:opencode", "thread-flint", undefined, { useRecordedConfig: true }))
        .resolves.toBe("unviewable");
      expect(resolveOpenCodeRuntimeConfig.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      await adapter.close();
    }
  });

  it("retries a failed background resolve after a minute instead of leaving the picker unmarked", async () => {
    let now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    let fail = true;
    const resolveOpenCodeRuntimeConfig = vi.fn(async () => {
      if (fail) throw new Error("keychain locked");
      return { config: openCodeConfig(undefined), env: {}, providerCount: 1 };
    });
    const adapter = openCodeAdapter(resolveOpenCodeRuntimeConfig);
    const flintImage = () => adapter.getLaunchpadOptions("acp:opencode")?.models?.[0]?.supportsImage;
    try {
      expect(flintImage()).toBeUndefined();
      await vi.waitFor(() => expect(resolveOpenCodeRuntimeConfig).toHaveBeenCalledTimes(1));
      // Let the failed resolve settle before the clock moves.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(flintImage()).toBeUndefined();
      expect(resolveOpenCodeRuntimeConfig).toHaveBeenCalledTimes(1);

      fail = false;
      now += 61_000;
      expect(flintImage()).toBeUndefined();
      await vi.waitFor(() => expect(flintImage()).toBe(false));
      expect(resolveOpenCodeRuntimeConfig).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
      await adapter.close();
    }
  });
});

describe("AcpBackendAdapter.resolveImageInput model choice", () => {
  it("reads the model from the agent's model config option first, as the turn does", async () => {
    const agent = {
      backendId: "acp:opencode",
      registryId: "opencode",
      name: "OpenCode",
      distributionKind: "local",
      installStatus: "installed",
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        checkedAt: 1,
        configOptions: [{
          id: "model_choice",
          category: "model",
          currentValue: "opencode/big-pickle",
          values: [{ value: "flint/flint", label: "Flint" }, { value: "opencode/big-pickle", label: "Big Pickle" }],
        }],
      },
    } as unknown as AcpInstalledAgentRecord;
    const session = {
      backendId: "acp:opencode",
      sessionId: "thread-flint",
      title: "Flint",
      createdAt: 1,
      updatedAt: 1,
      status: "idle",
      acpRuntime: { currentModelId: "opencode/big-pickle", configValues: { model_choice: "flint/flint" } },
    } as unknown as AcpSessionMetadata;
    const adapter = new AcpBackendAdapter({
      captureStores: [],
      discoverLocalAcpAgents: async () => [],
      acpAgentStore: { getInstalledAgent: () => agent, listInstalledAgents: () => [agent], upsertInstalledAgent: () => {} },
      acpSessionStore: { getSession: () => session, listSessions: () => [session] },
      emit: async () => {},
      handleServerRequest: async () => ({}),
      resolveOpenCodeRuntimeConfig: async () => ({ config: openCodeConfig(undefined), env: {}, providerCount: 1 }),
    });
    try {
      await expect(adapter.resolveImageInput("acp:opencode", "thread-flint")).resolves.toBe("unviewable");
    } finally {
      await adapter.close();
    }
  });
});

describe("transcript replay of what each image input sent", () => {
  type ReplayTurn = {
    specs: ItemSpec[];
    imageInput: AcpImageInput;
    /** The provider replays consecutive text blocks as one chunk. */
    joinsText: boolean;
    /**
     * Whether the provider's session/load replays an image block the model
     * could not use. Not captured for OpenCode; both are modeled.
     */
    replaysUnusedImage: boolean;
  };
  const imageSpec = itemSpec.filter((item) => item.kind !== "text");
  // Senders put the typed text before the images (`Composer.tsx` builds
  // `[text, ...attachments]`), so the model keeps that order.
  const replayTurn: fc.Arbitrary<ReplayTurn> = fc.record({
    specs: fc.tuple(fc.boolean(), fc.array(imageSpec, { minLength: 1, maxLength: 2 }))
      .map(([typed, images]): ItemSpec[] => typed ? [{ kind: "text" }, ...images] : images),
    imageInput: fc.constantFrom<AcpImageInput>("viewable", "unviewable", "refused", "unknown"),
    joinsText: fc.boolean(),
    replaysUnusedImage: fc.boolean(),
  });

  async function replayTurns(turns: ReplayTurn[], antigravity: boolean) {
    const sent = [];
    for (const turn of turns) {
      const payload = await inputToAcpPrompt(turn.specs.map(toInput), {
        owner, privateStorageRoots: [], imageInput: turn.imageInput,
      });
      if (!payload) throw new Error("an image turn produced no prompt");
      if (turn.imageInput === "refused") {
        expect(payload.promptContent.filter((block) => block.type === "image")).toEqual([]);
      }
      sent.push({ turn, payload });
    }
    const normalizer = new AcpSessionReplayNormalizer({ antigravity });
    // The identity `acp-client.ts` reads back from the rollout's recorded prompt.
    normalizer.beginProviderPromptReplay(sent.map(({ payload }, index) => {
      const attachmentParts = payload.parts.filter((part) => part.type !== "text");
      return {
        turnId: `turn-${index}`,
        receivedAt: 1_800_000_000_000 + index * 60_000,
        textDigest: acpReplayPromptTextDigest(payload.prompt),
        ...(payload.parts.length ? { recordedParts: payload.parts } : {}),
        ...(attachmentParts.length ? { attachmentParts } : {}),
      };
    }));
    let clock = 1_800_100_000_000;
    const apply = (content: Record<string, unknown>) => normalizer.apply({
      sessionId: "replay", receivedAt: clock++, update: { sessionUpdate: "user_message_chunk", content },
    });
    for (const [index, { turn, payload }] of sent.entries()) {
      let pendingText: string[] = [];
      const flush = () => {
        if (pendingText.length) apply({ type: "text", text: pendingText.join("\n") });
        pendingText = [];
      };
      for (const block of payload.promptContent) {
        if (block.type === "text") {
          if (turn.joinsText) pendingText.push(block.text);
          else apply({ type: "text", text: block.text });
          continue;
        }
        flush();
        if (block.type === "image" && (turn.imageInput !== "unviewable" || turn.replaysUnusedImage)) {
          apply({ type: "image", mimeType: block.mimeType, data: block.data });
        }
      }
      flush();
      normalizer.apply({
        sessionId: "replay",
        receivedAt: clock++,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Reply ${index}` } },
      });
    }
    normalizer.endProviderPromptReplay(undefined);
    const users = normalizer.replay().messages.filter((message) => message.role === "user");
    // Oracle: the transcript shows each turn as recorded, whatever the model
    // could see: the operator's text, every saved image in order, and none
    // of PwrAgent's own image lines.
    expect(users.map((message) => ({
      text: message.text,
      images: (message.parts ?? []).flatMap((part) => part.type === "image" ? [part.url] : []),
    }))).toEqual(sent.map(({ payload }) => ({
      text: payload.prompt,
      images: payload.parts.flatMap((part) => part.type === "image" ? [part.url] : []),
    })));
    for (const message of users) {
      expect(message.text.split("\n").filter((line) => parseAcpImageLine(line) !== undefined)).toEqual([]);
    }
  }

  // Shrunk: a remote image's `[Image attachment]` line replayed as its own
  // user message, a stray bubble before the next turn.
  it("drops the remote-image placeholder line on replay", () => replayTurns([
    { specs: [{ kind: "remote" }], imageInput: "viewable", joinsText: false, replaysUnusedImage: false },
    { specs: [{ kind: "inline" }], imageInput: "viewable", joinsText: false, replaysUnusedImage: false },
  ], false));

  // The card's case: an agent declaring `prompt.image: false` gets no image
  // block, so its replay has none, and the transcript still shows the image.
  it("keeps the saved image for an agent that refused the image block", () => replayTurns([
    {
      specs: [{ kind: "text" }, { kind: "local", name: "shot.png" }, { kind: "inline" }],
      imageInput: "refused",
      joinsText: true,
      replaysUnusedImage: false,
    },
  ], true));

  it("shows every saved image and none of PwrAgent's image lines after session/load", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(replayTurn, { minLength: 1, maxLength: 3 }),
      fc.boolean(),
      replayTurns,
    ), { numRuns: Number(process.env.MBT_RUNS ?? 20) });
  });
});

describe("OpenCode config cache model", () => {
  type Command =
    | { kind: "picker" }
    | { kind: "turn" }
    | { kind: "steer" }
    | { kind: "settle"; fail: boolean }
    | { kind: "settings"; supportsImage: boolean | undefined }
    | { kind: "wait" };
  const command: fc.Arbitrary<Command> = fc.oneof(
    fc.constant<Command>({ kind: "picker" }),
    fc.constant<Command>({ kind: "turn" }),
    fc.constant<Command>({ kind: "steer" }),
    fc.record({ kind: fc.constant("settle" as const), fail: fc.boolean() }),
    fc.record({
      kind: fc.constant("settings" as const),
      supportsImage: fc.constantFrom<boolean | undefined>(true, false, undefined),
    }),
    fc.constant<Command>({ kind: "wait" }),
  );
  const decisionFor = (supportsImage: boolean | undefined): AcpImageInput =>
    supportsImage === true ? "viewable" : "unviewable";
  const yieldTurns = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  };

  async function replayCommands(initial: boolean | undefined, commands: Command[]) {
    let now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    let supportsImage = initial;
    let generation = 0;
    const seenSupport = new Set<boolean | undefined>([initial]);
    // Each resolver call answers with the Settings it was started under.
    const pending: Array<{ generation: number; support: boolean | undefined; settle: (fail: boolean) => void }> = [];
    const inFlight = new Map<number, number>();
    // Recorded, not thrown: the adapter catches a failing resolver.
    const overlappingResolves: number[] = [];
    const resolveOpenCodeRuntimeConfig = vi.fn(() => {
      const callGeneration = generation;
      const support = supportsImage;
      inFlight.set(callGeneration, (inFlight.get(callGeneration) ?? 0) + 1);
      // Invariant: one resolve at a time per config generation.
      if ((inFlight.get(callGeneration) ?? 0) > 1) overlappingResolves.push(callGeneration);
      return new Promise<{ config: ReturnType<typeof openCodeConfig>; env: Record<string, string>; providerCount: number }>((resolve, reject) => {
        pending.push({
          generation: callGeneration,
          support,
          settle: (fail) => {
            inFlight.set(callGeneration, (inFlight.get(callGeneration) ?? 1) - 1);
            if (fail) reject(new Error("keychain locked"));
            else resolve({ config: openCodeConfig(support), env: {}, providerCount: 1 });
          },
        });
      });
    });
    const turns: Array<{ result: Promise<AcpImageInput>; support: Set<boolean | undefined> }> = [];
    const adapter = (() => {
      const agent = {
        backendId: "acp:opencode",
        registryId: "opencode",
        name: "OpenCode",
        distributionKind: "local",
        installStatus: "installed",
        runtimeCapabilities: {
          schemaVersion: 1,
          status: "discovered",
          checkedAt: 1,
          models: { currentModelId: "flint/flint", availableModels: [{ id: "flint/flint", label: "Flint/Flint" }] },
        },
      } as unknown as AcpInstalledAgentRecord;
      const session = {
        backendId: "acp:opencode",
        sessionId: "thread-flint",
        title: "Flint",
        createdAt: 1,
        updatedAt: 1,
        status: "idle",
        acpRuntime: { currentModelId: "flint/flint" },
      } as unknown as AcpSessionMetadata;
      return new AcpBackendAdapter({
        captureStores: [],
        discoverLocalAcpAgents: async () => [],
        acpAgentStore: { getInstalledAgent: () => agent, listInstalledAgents: () => [agent], upsertInstalledAgent: () => {} },
        acpSessionStore: { getSession: () => session, listSessions: () => [session] },
        emit: async () => {},
        handleServerRequest: async () => ({}),
        resolveOpenCodeRuntimeConfig,
      });
    })();
    const pickerImage = () => adapter.getLaunchpadOptions("acp:opencode")?.models?.[0]?.supportsImage;
    try {
      for (const cmd of commands) {
        if (cmd.kind === "picker") {
          const shown = pickerImage();
          // Invariant: the picker never marks a value no Settings ever gave.
          if (shown !== undefined) {
            expect([...seenSupport].map((support) => support === true)).toContain(shown);
          }
        } else if (cmd.kind === "turn") {
          const support = new Set(seenSupport);
          turns.push({ result: adapter.resolveImageInput("acp:opencode", "thread-flint"), support });
        } else if (cmd.kind === "steer") {
          // Invariant: a steer never waits on a resolve.
          let answered = false;
          void adapter.resolveImageInput("acp:opencode", "thread-flint", undefined, { useRecordedConfig: true })
            .then((result) => {
              answered = true;
              if (result !== "unknown") {
                expect([...seenSupport].map(decisionFor)).toContain(result);
              }
            });
          await yieldTurns();
          expect(answered).toBe(true);
        } else if (cmd.kind === "settle") {
          pending.shift()?.settle(cmd.fail);
          await yieldTurns();
        } else if (cmd.kind === "settings") {
          supportsImage = cmd.supportsImage;
          seenSupport.add(supportsImage);
          generation += 1;
          adapter.invalidateOpenCodeRuntimeConfig();
        } else {
          now += 61_000;
        }
      }
      // Settle: finish every resolve, then let the picker catch up.
      for (let round = 0; round < 6; round += 1) {
        while (pending.length) {
          pending.shift()!.settle(false);
          await yieldTurns();
        }
        now += 61_000;
        pickerImage();
        await yieldTurns();
      }
      expect(overlappingResolves).toEqual([]);
      expect({ picker: pickerImage(), turn: await adapter.resolveImageInput("acp:opencode", "thread-flint") })
        .toEqual({ picker: supportsImage === true, turn: decisionFor(supportsImage) });
      for (const turn of turns) {
        // A turn whose config changed while it waited may answer unknown;
        // a definite answer comes from Settings that applied at some point.
        const result = await turn.result;
        if (result !== "unknown") expect([...seenSupport].map(decisionFor)).toContain(result);
      }
    } finally {
      clock.mockRestore();
      await adapter.close();
    }
  }

  // Shrunk against a resolver that did not share in-flight resolves: the
  // turn and the picker refresh its steer triggered each resolved.
  it("shares one resolve between a turn and a steer's picker read", () =>
    replayCommands(true, [{ kind: "turn" }, { kind: "steer" }]));

  // Shrunk: a failed first resolve must not leave the picker unmarked.
  it("recovers the picker after a failed first resolve", () =>
    replayCommands(true, [{ kind: "turn" }, { kind: "settle", fail: true }, { kind: "picker" }]));

  it("settles the picker and turns on the current config with one resolve at a time", async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom<boolean | undefined>(true, false, undefined),
      fc.array(command, { minLength: 1, maxLength: 16, size: "max" }),
      replayCommands,
    ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
  });
});

describe("parseAcpImageLine", () => {
  it.each([
    ["[Local image: shot.png]", "shot.png"],
    ["  [Local image: Screen Shot 2026.png]  ", "Screen Shot 2026.png"],
    [formatAcpUnviewableImageNotice("a.b.png"), "a.b.png"],
    [formatAcpUnviewableImageNotice("PwrSnap-pwragent-high.png"), "PwrSnap-pwragent-high.png"],
    ["[Image attached: shot.png]", undefined],
    ["Look at [Local image: shot.png]", undefined],
  ])("reads %j", (line, expected) => {
    expect(parseAcpImageLine(line)).toBe(expected);
  });
});

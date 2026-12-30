import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, expect, it, vi } from "vitest";
import type { getDesktopBackendRegistry } from "../app-server/backend-registry";
import type { AcpImageInput } from "../acp/acp-image-input";
import { stageTurnInputAttachment } from "../app-server/turn-input-attachment-files";
import { connectOwnerPort } from "../federation/connect-owner";
import { normalizeFederationImage } from "../federation/federation-image-normalization";

vi.mock("electron", () => ({}));
vi.mock("../app-server/backend-registry", () => ({}));
vi.mock("../app-server/navigation-query-source", () => ({}));
vi.mock("../thread-todos/thread-todo-runtime", () => ({}));
vi.mock("../federation/federation-image-normalization", () => ({ normalizeFederationImage: vi.fn() }));
vi.mock("../app-server/turn-input-attachment-files", () => ({
  stageTurnInputAttachment: vi.fn(async ({ name, mimeType }) => ({ type: "localImage", path: "/staged/" + name, name, mimeType })),
}));

type Registry = ReturnType<typeof getDesktopBackendRegistry>;
let agent: AcpImageInput | undefined;
const readImageInput = vi.fn(async () => agent);
const backends: unknown[] = [];
const images = () => connectOwnerPort({ listBackends: async () => ({ backends }), readImageInput } as unknown as Registry,
  {} as Parameters<typeof connectOwnerPort>[1]).images!;
beforeEach(() => {
  vi.clearAllMocks();
  agent = undefined;
  backends.splice(0, backends.length, {
    kind: "codex", label: "Codex", modelDefaults: { model: "sees" },
    launchpadOptions: { models: [{ id: "sees", label: "Sees", current: true }, { id: "blind", label: "Blind", supportsImage: false }] },
  }, { kind: "acp:agent", label: "Agent", acp: { runtime: { agentCapabilities: { prompt: { image: true } } } } });
});

it("refuses only a model or an agent that says it cannot see images", async () => {
  const refusal = images().refusal;
  expect(await refusal({ backend: "codex", model: "sees" })).toBeUndefined();
  expect(await refusal({ backend: "codex" })).toBeUndefined();
  // A model this catalog does not list is not known to be blind.
  expect(await refusal({ backend: "codex", model: "tomorrow" })).toBeUndefined();
  expect(await refusal({ backend: "codex", model: "blind" })).toBe("Blind can’t read images.");
  expect(await refusal({ backend: "acp:agent", threadId: "thread" })).toBeUndefined();
  expect(readImageInput).toHaveBeenLastCalledWith({ backend: "acp:agent", threadId: "thread", model: undefined });
  agent = "unviewable";
  expect(await refusal({ backend: "acp:agent" })).toBe("Agent can’t read images.");
  agent = undefined;
  Object.assign(backends[1]!, { acp: { runtime: { agentCapabilities: { prompt: { image: false } } } } });
  expect(await refusal({ backend: "acp:agent" })).toBe("Agent can’t read images.");
});

it("stores the exact bytes, or the reduced PNG with a name that says so", async () => {
  const bytes = Buffer.from("jpeg"), reduced = Buffer.from("png");
  vi.mocked(normalizeFederationImage).mockResolvedValueOnce(bytes).mockResolvedValueOnce(reduced);
  await images().stage(bytes, "image/jpeg");
  await images().stage(bytes, "image/jpeg");
  expect(vi.mocked(stageTurnInputAttachment).mock.calls.map(([input]) => input)).toEqual([
    { type: "localImage", data: bytes, mimeType: "image/jpeg", name: "image.jpg" },
    { type: "localImage", data: reduced, mimeType: "image/png", name: "image.png" },
  ]);
});

it("shows a phone the pictures a thread’s own folder holds, embedded or attached, and no other file", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "connect-pictures-")));
  const project = path.join(root, "project"), elsewhere = path.join(root, "elsewhere");
  await Promise.all([mkdir(project), mkdir(elsewhere)]);
  // One transparent pixel.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  await Promise.all([writeFile(path.join(project, "a b.png"), png), writeFile(path.join(elsewhere, "secret.png"), png)]);
  const registry = {
    getThreadTranscriptImageRoots: async () => [project],
    getThreadTranscriptRelativeLinkBase: async () => project,
  } as unknown as Registry;
  const port = connectOwnerPort(registry, {} as Parameters<typeof connectOwnerPort>[1]).pictures!;
  const thread = { backend: "codex", threadId: "thread" };
  const [embedded, attached] = await port.describe(thread, [
    { id: "a", role: "assistant", text: "![Preview](<" + path.join(project, "a b.png") + ">)" },
    { id: "b", role: "user", text: "Look", parts: [{ type: "image", url: "data:image/png;base64," + png.toString("base64") }] },
  ]);
  const shown = [embedded, attached].map(message => message.parts!.find(part => part.type === "image")!);
  expect(shown.map(({ width, height }) => [width, height])).toEqual([[1, 1], [1, 1]]);
  expect(shown[0].sourceUrl).toBe(pathToFileURL(path.join(project, "a b.png")).href);
  // The page carries an address, never the bytes themselves.
  expect(shown[1].url.length).toBeLessThan(1024);
  for (const { url } of shown) expect(await port.read(thread, url, true)).toMatchObject({ mediaType: "image/png", bytes: png });
  await expect(port.read(thread, pathToFileURL(path.join(elsewhere, "secret.png")).href, false)).rejects.toThrow();
  await rm(root, { recursive: true });
});

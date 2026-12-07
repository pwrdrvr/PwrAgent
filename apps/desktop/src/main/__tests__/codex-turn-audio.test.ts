import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { prepareCodexUserInput, buildMessageContent } from "@pwragent/owner-core/codex-app-server/client";
import { FEDERATION_BACKEND_METHOD_CAPABILITIES } from "@pwragent/federation/federation-backend-methods";
import { enrichLocalFileInputs } from "../app-server/local-file-input";
import { ownThreadInputAttachments } from "../app-server/turn-input-attachment-files";
import { storeThreadAsset } from "../app-server/thread-assets";
import { readRetainedTranscriptAudio } from "../app-server/transcript-audio";
import { FederationRemoteBackendClient, registerFederationBackendHandlers, type FederationBackendOperations } from "../federation/federation-backend-bridge";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { FederationRouter } from "../federation/federation-router";

const clip = new URL("./fixtures/audio/clip.wav", import.meta.url);
afterEach(() => vi.unstubAllEnvs());

async function withAudioProfile(check: (root: string) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ordinary-audio-"));
  vi.stubEnv("PWRAGENT_HOME", root);
  vi.stubEnv("PWRAGENT_PROFILE", "test");
  try {
    await check(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it("rejects a missing external path before the filesystem can report ENOENT", () => withAudioProfile(async (root) => {
  await storeThreadAsset({ backend: "codex", threadId: "clip" }, await readFile(clip), "clip.wav");
  await expect(readRetainedTranscriptAudio({ path: path.join(root, "outside.wav") }))
    .rejects.toThrow("Audio was not retained");
}));

it("preserves the audio or video declaration of a WebM through attachment ownership", () => withAudioProfile(async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "picked-webm-"));
  try {
    const picked = path.join(directory, "clip.webm");
    await writeFile(picked, await readFile(new URL("clip.webm", clip)));
    for (const [mimeType, expected] of [["audio/webm", "localAudio"], ["video/webm", "mention"]]) {
      const enriched = await enrichLocalFileInputs([{ type: "localFile", path: picked, mimeType }]);
      const owned = await ownThreadInputAttachments(enriched, { backend: "codex", threadId: "webm" });
      const input = await prepareCodexUserInput({ input: owned, supportsAudio: true });
      expect(input.at(-1)?.type).toBe(expected);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}));

it("accepts an audio-only ISO container and rejects a container with a video track", () => withAudioProfile(async () => {
  const owner = { backend: "codex" as const, threadId: "m4a" };
  const audio = await readFile(new URL("isom-audio.m4a", clip));
  const video = await readFile(new URL("mp42-video.mp4", clip));
  const audioPath = await storeThreadAsset(owner, audio, "recording.m4a");
  const videoPath = await storeThreadAsset(owner, video, "video.m4a");
  await expect(readRetainedTranscriptAudio({ path: audioPath })).resolves.toBe(`data:audio/mp4;base64,${audio.toString("base64")}`);
  await expect(readRetainedTranscriptAudio({ path: videoPath })).rejects.toThrow();
}));

it("sends audio only on affirmative capability and keeps ordinary file mentions", async () => {
  const bytes = await readFile(clip);
  const local = { type: "localFile" as const, name: "clip.wav", path: "/owner/clip.wav", mimeType: "audio/wav" };
  const file = { type: "file" as const, name: "clip.wav", mimeType: "audio/wav", data: bytes.toString("base64") };
  const doc = { type: "localFile" as const, name: "note.txt", path: "/owner/note.txt" };
  const sent = await prepareCodexUserInput({ supportsAudio: true, input: [local, file, doc] });
  expect(sent.slice(1)).toEqual([
    { type: "localAudio", path: local.path },
    { type: "audio", url: `data:audio/wav;base64,${file.data}` },
    { type: "mention", name: doc.name, path: doc.path },
  ]);
  // Codex advertises audio at the model level but omits unsupported local formats.
  const flac = { ...local, path: "/owner/clip.flac", name: "clip.flac", mimeType: "audio/flac" };
  const fallbackFormat = await prepareCodexUserInput({ supportsAudio: true, input: [flac] });
  expect(fallbackFormat.at(-1)).toEqual({ type: "mention", path: flac.path, name: flac.name });

  for (const supportsAudio of [false, undefined]) {
    const fallback = await prepareCodexUserInput({ supportsAudio, input: [local, doc] });
    expect(fallback.map((item) => item.type)).toEqual(["text", "mention", "mention"]);
  }
});

it("serves the owner's retained clip to a remote viewer and rejects unrelated paths and files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "turn-audio-"));
  vi.stubEnv("PWRAGENT_HOME", root);
  vi.stubEnv("PWRAGENT_PROFILE", "test");
  const owner = { backend: "codex" as const, threadId: "audio-thread" };
  const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
  const rpc = new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: "owner",
    sendEnvelope: (envelope) => { void router.routeEnvelope({ sourcePeerId: "viewer", envelope }); },
  });
  router.registerConnection({ peerId: "viewer", capabilities: ["thread_detail"], sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
  const readThread = vi.fn();
  registerFederationBackendHandlers({ router, backend: { readThread, readTranscriptAudio: readRetainedTranscriptAudio } as unknown as FederationBackendOperations });
  const viewer = new FederationRemoteBackendClient(rpc);
  try {
    const bytes = await readFile(clip);
    const retained = await storeThreadAsset(owner, bytes, "clip.wav");
    const input = await prepareCodexUserInput({ supportsAudio: true, input: [{ type: "localFile", path: retained }] });
    expect(buildMessageContent({ type: "userMessage", content: input }).parts)
      .toEqual([{ type: "file", path: retained, name: "clip.wav", audio: {} }]);
    const expected = `data:audio/wav;base64,${bytes.toString("base64")}`;
    expect(await readRetainedTranscriptAudio({ path: retained })).toBe(expected);
    expect(await viewer.readTranscriptAudio({ path: retained })).toBe(expected);

    // A cold read must carry the user text at every clip size, with bytes fetched only on Play.
    for (const size of [64 * 1024, 256 * 1024, 7 * 1024 * 1024]) {
      const data = Buffer.alloc(size);
      bytes.copy(data);
      data.writeUInt32LE(size - 8, 4);
      data.writeUInt32LE(size - 44, 40);
      const url = `data:audio/wav;base64,${data.toString("base64")}`;
      const message = { role: "user", id: "msg", text: "Keep this text", parts: [
        { type: "text", text: "Keep this text" }, { type: "file", name: "Audio attachment", audio: { url } },
      ] };
      readThread.mockResolvedValue({ ...owner, fetchedAt: 0, replay: {
        entries: [{ ...message, type: "message" }], messages: [message], pagination: { supportsPagination: true, hasPreviousPage: false },
      } });
      const page = await viewer.readThread(owner);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(4096);
      expect(page.replay.entries[0]).toMatchObject({ text: message.text });
      const part = page.replay.messages[0]?.parts?.[1];
      expect(part?.type).toBe("file");
      if (part?.type !== "file" || !part.path) throw new Error("Missing retained audio reference");
      expect((await viewer.readTranscriptAudio({ path: part.path })) === url).toBe(true);
    }

    const outside = path.join(root, "outside.wav");
    await writeFile(outside, bytes);
    const alias = path.join(path.dirname(retained), "alias.wav");
    await symlink(outside, alias);
    const mislabeled = await storeThreadAsset(owner, Buffer.from("plain text with an audio suffix"), "clip.wav");
    for (const candidate of [outside, alias, mislabeled, "file-clip"]) {
      await expect(viewer.readTranscriptAudio({ path: candidate })).rejects.toThrow();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

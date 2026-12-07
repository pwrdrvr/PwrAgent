import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { prepareCodexUserInput, buildMessageContent } from "@pwragent/owner-core/codex-app-server/client";
import { FEDERATION_BACKEND_METHOD_CAPABILITIES } from "@pwragent/federation/federation-backend-methods";
import { storeThreadAsset } from "../app-server/thread-assets";
import { readRetainedTranscriptAudio } from "../app-server/transcript-audio";
import { FederationRemoteBackendClient, registerFederationBackendHandlers, type FederationBackendOperations } from "../federation/federation-backend-bridge";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { FederationRouter } from "../federation/federation-router";

const clip = new URL("./fixtures/audio/clip.wav", import.meta.url);
afterEach(() => vi.unstubAllEnvs());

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
  registerFederationBackendHandlers({ router, backend: { readTranscriptAudio: readRetainedTranscriptAudio } as FederationBackendOperations });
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

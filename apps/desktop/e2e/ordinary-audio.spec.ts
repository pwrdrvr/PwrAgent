import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { extractThreadReplayFromReadResult } from "@pwragent/owner-core/codex-app-server/client";
import { expect, test } from "./fixtures/electron-test";
import { startInProcessFederationGateway } from "./fixtures/federation-gateway";
import { launchElectronApp } from "./fixtures/electron-app";

test("plays a retained Codex clip and labels a file-ID-only clip on cold replay", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ordinary-audio-replay-"));
  const fixturePath = path.join(root, "replay.fixture.json");
  const id = "ordinary-audio-thread";
  const title = "Ordinary audio replay";
  try {
    const bytes = await readFile(path.join(import.meta.dirname, "../src/main/__tests__/fixtures/audio/clip.wav"));
    const digest = createHash("sha256").update(bytes).digest("hex");
    const retained = path.join(root, ".pwragent/profiles/default/state/thread-assets/codex", id, digest, "clip.wav");
    await mkdir(path.dirname(retained), { recursive: true });
    await writeFile(retained, bytes);
    const replay = extractThreadReplayFromReadResult({
      thread: { id, turns: [{ id: "audio-turn", status: "completed", items: [
        { id: "audio-item", type: "userMessage", content: [
          { type: "localAudio", path: retained }, { type: "audio", fileId: "file-unresolved" },
        ] },
      ] }] },
    });
    const thread = { id, title, titleSource: "explicit", source: "codex", linkedDirectories: [],
      inbox: { inInbox: true, reason: "new-thread" }, updatedAt: Date.now() };
    await writeFile(fixturePath, JSON.stringify({
      metadata: { backend: "codex", scenario: "ordinary-audio", threadId: id },
      steps: [
        { id: "initialize", kind: "response", method: "initialize",
          result: { serverInfo: { name: "Replay Codex", version: "1.0.0" }, methods: ["thread/list", "thread/read"] } },
        { id: "list", kind: "response", method: "thread/list", result: [thread] },
        { id: "read", kind: "response", method: "thread/read", result: replay },
      ],
    }));
    const app = await launchElectronApp({ homeRoot: root, fixturePath });
    try {
      await app.window.getByRole("button", { name: /Ordinary audio replay/ }).first().click();
      const transcript = app.window.getByRole("region", { name: "Transcript" });
      await expect(transcript.getByText("Playback unavailable · File ID file-unresolved")).toBeVisible();
      await transcript.getByRole("button", { name: "Play audio", exact: true }).click();
      const player = transcript.locator("audio[src]");
      await expect.poll(() => player.evaluate((audio: HTMLAudioElement) => audio.ended)).toBe(true);
      expect(await player.evaluate((audio: HTMLAudioElement) => audio.duration)).toBeCloseTo(0.25);
    } finally {
      await app.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("plays an owner-only clip across a remote viewer connection", async () => {
  const ownerPath = "/owner-only/clip.wav";
  const readPaths: string[] = [];
  const id = "remote-audio";
  const title = "Remote audio fixture";
  const gateway = await startInProcessFederationGateway({
    threads: [{ id, title, updatedAt: Date.now(), pinnedRank: "p", replay: extractThreadReplayFromReadResult({
      thread: { id, turns: [{ id: "turn", status: "completed", items: [
        { type: "userMessage", id: "audio", content: [
          { type: "localAudio", path: ownerPath }, { type: "audio", fileId: "file-remote" },
        ] },
      ] }] },
    }) }],
    readTranscriptAudio: async ({ path: requested }) => {
      readPaths.push(requested);
      if (requested !== ownerPath) throw new Error("Unknown fixture clip");
      const bytes = await readFile(path.join(import.meta.dirname, "../src/main/__tests__/fixtures/audio/clip.wav"));
      return `data:audio/wav;base64,${bytes.toString("base64")}`;
    },
  });
  let app: Awaited<ReturnType<typeof launchElectronApp>> | undefined;
  try {
    app = await launchElectronApp({
      fixturePath: path.join(import.meta.dirname, "fixtures/live-agent-messages/replay.fixture.json"),
      secretStorage: "memory",
    });
    const { window, electronApp } = app;
    await window.getByRole("button", { name: "Open settings" }).click();
    await window.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Federation", exact: true }).click();
    await window.getByText("Full invites", { exact: true }).click();
    await window.getByLabel("Import invite").fill(gateway.invite);
    await window.getByRole("button", { name: "Import invite" }).click();
    await gateway.waitForConnection(30_000);
    const remoteWindow = electronApp.waitForEvent("window");
    await window.getByRole("button", { name: "Browse remote threads" }).click();
    const remote = await remoteWindow;
    await remote.getByRole("button", { name: `${title}, pinned`, exact: true }).click();
    const transcript = remote.getByRole("region", { name: "Transcript" });
    await expect(transcript.getByText("Playback unavailable · File ID file-remote")).toBeVisible();
    expect(readPaths).toEqual([]);
    await transcript.getByRole("button", { name: "Play audio", exact: true }).click();
    await expect.poll(() => transcript.locator("audio[src]").evaluate((audio: HTMLAudioElement) => audio.ended)).toBe(true);
    expect(readPaths).toEqual([ownerPath]);
  } finally {
    try {
      await app?.close();
    } finally {
      await gateway.close();
    }
  }
});

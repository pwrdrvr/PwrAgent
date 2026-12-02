import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  DesktopAppleSpeechAvailability,
  DesktopAudioTranscriptionProvider,
} from "@pwragent/shared/contracts/settings";
import { resolveActiveDictationProvider } from "../../shared/audio-transcription";
import {
  AppleSpeechDictationSession,
  AppleSpeechStatusCache,
  installAppleSpeechAssets,
  mapAppleSpeechErrorCode,
  probeAppleSpeechStatus,
  type SpeechHelperProcess,
} from "../apple-speech-transcription";
import {
  applyDesktopSettingsPatch,
  readDesktopSettingsConfig,
} from "../settings/desktop-config";

class FakeHelperProcess extends EventEmitter implements SpeechHelperProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdinChunks: Buffer[] = [];
  stdinEnded = false;
  killedSignals: Array<NodeJS.Signals | number | undefined> = [];

  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      this.stdinChunks.push(Buffer.from(chunk));
    });
    this.stdin.on("end", () => {
      this.stdinEnded = true;
    });
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    return true;
  }

  emitLine(event: object): void {
    this.stdout.write(`${JSON.stringify(event)}\n`);
  }

  finish(code: number | null = 0): void {
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code);
  }
}

describe("resolveActiveDictationProvider", () => {
  it("obeys provider selection and availability invariants across all inputs", () => {
    fc.assert(fc.property(
      fc.option(fc.boolean(), { nil: undefined }),
      fc.option(fc.constantFrom<DesktopAudioTranscriptionProvider>("auto", "apple", "openai"), { nil: undefined }),
      fc.option(
        fc.constantFrom<DesktopAppleSpeechAvailability>(
          "ready",
          "assets-missing",
          "needs-macos-26",
          "unsupported",
          "unavailable",
        ),
        { nil: undefined },
      ),
      fc.option(fc.boolean(), { nil: undefined }),
      (enabled, provider, appleAvailability, hasOpenAiKey) => {
        const active = resolveActiveDictationProvider({
          enabled,
          provider,
          appleAvailability,
          hasOpenAiKey,
        });
        const appleReady = appleAvailability === "ready";
        const openaiReady = Boolean(hasOpenAiKey);
        if (enabled === false) {
          expect(active).toBeUndefined();
          return;
        }
        if (provider === "apple") {
          expect(active).toBe(appleReady ? "apple" : undefined);
          return;
        }
        if (provider === "openai") {
          expect(active).toBe(openaiReady ? "openai" : undefined);
          return;
        }
        // Default / "auto": prefer on-device Apple Speech, fall back to OpenAI.
        if (appleReady) {
          expect(active).toBe("apple");
        } else if (openaiReady) {
          expect(active).toBe("openai");
        } else {
          expect(active).toBeUndefined();
        }
      },
    ), { numRuns: 100 });
  });
});

describe("AppleSpeechDictationSession", () => {
  it("streams raw PCM, handles arbitrarily chunked NDJSON previews, and resolves once on finish", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.uint8Array({ minLength: 40, maxLength: 40 }), { minLength: 1, maxLength: 15 }),
      fc.array(fc.string({ maxLength: 40 }), { maxLength: 15 }),
      fc.string({ minLength: 1, maxLength: 80 }),
      fc.integer({ min: 1, max: 19 }),
      async (audio, previews, finalText, splitSize) => {
        let helper!: FakeHelperProcess;
        let spawnedArgs: readonly string[] = [];
        const onPreview = vi.fn();
        const onClose = vi.fn();
        const session = new AppleSpeechDictationSession(
          "/fixture/speech-transcriber",
          { preview: onPreview, close: onClose },
          {
            spawnProcess: (_binary, args) => {
              spawnedArgs = args;
              helper = new FakeHelperProcess();
              return helper;
            },
          },
        );
        try {
          expect(spawnedArgs).toEqual(["stream", "--rate", "24000"]);
          helper.emitLine({ kind: "ready", locale: "en_US", engine: "dictation" });
          await session.waitUntilReady();

          const first = new Uint8Array(4_800);
          session.append(first);
          for (const pcm of audio) session.append(pcm);

          // Deliver transcript previews split across arbitrary byte/char chunks.
          const payload = previews.map((text) => `${JSON.stringify({ kind: "transcript", text })}\n`).join("");
          for (let i = 0; i < payload.length; i += splitSize) {
            helper.stdout.write(payload.slice(i, i + splitSize));
          }

          const finishing = session.finish();
          const duplicate = session.finish();
          await new Promise((r) => setImmediate(r));
          expect(helper.stdinEnded).toBe(true);
          expect(onClose).not.toHaveBeenCalled();

          helper.emitLine({ kind: "done", text: finalText });
          expect(await finishing).toBe(finalText.trim());
          expect(await duplicate).toBe(finalText.trim());
          expect(onPreview.mock.calls.flat()).toEqual(previews);

          const received = Buffer.concat(helper.stdinChunks);
          const expected = Buffer.concat([Buffer.from(first), ...audio.map((pcm) => Buffer.from(pcm))]);
          expect(received.equals(expected)).toBe(true);
          expect(helper.killedSignals.length).toBeGreaterThanOrEqual(1);
        } finally {
          session.close();
        }
      },
    ), { numRuns: 40 });
  });

  it("settles startup and finish when canceled before ready", async () => {
    let helper!: FakeHelperProcess;
    const session = new AppleSpeechDictationSession(
      "/fixture/speech-transcriber",
      { preview: vi.fn(), close: vi.fn() },
      {
        spawnProcess: () => {
          helper = new FakeHelperProcess();
          return helper;
        },
      },
    );
    session.close();
    await expect(session.waitUntilReady()).rejects.toThrow("Dictation ended.");
    await expect(session.finish()).resolves.toBe("");
    expect(helper.killedSignals).toContain("SIGKILL");
  });

  it("maps fixed helper error codes without forwarding raw stderr", async () => {
    let helper!: FakeHelperProcess;
    const session = new AppleSpeechDictationSession(
      "/fixture/speech-transcriber",
      { preview: vi.fn(), close: vi.fn() },
      {
        spawnProcess: () => {
          helper = new FakeHelperProcess();
          return helper;
        },
      },
    );
    helper.stderr.write("private raw os detail\n");
    helper.emitLine({ kind: "error", code: "assets-missing" });
    await expect(session.waitUntilReady()).rejects.toThrow(
      mapAppleSpeechErrorCode("assets-missing", true),
    );
  });
});

describe("probeAppleSpeechStatus and AppleSpeechStatusCache", () => {
  it("reports unsupported off macOS without spawning", async () => {
    const spawnProcess = vi.fn();
    const status = await probeAppleSpeechStatus({ platform: "linux", spawnProcess });
    expect(status).toEqual({ availability: "unsupported", locales: [], supportedLocales: [] });
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it("parses helper status and refreshes cache after asset install", async () => {
    let installed = false;
    const spawnProcess = (_binary: string, args: readonly string[]): SpeechHelperProcess => {
      const proc = new FakeHelperProcess();
      queueMicrotask(() => {
        if (args[0] === "status") {
          proc.emitLine(installed
            ? { speech: "ready", engine: "dictation", locales: ["en_US"], supportedLocales: ["en_US"] }
            : { speech: "assets-missing", engine: "dictation", locales: [], supportedLocales: ["en_US"] });
          proc.finish(0);
        } else if (args[0] === "install-assets") {
          installed = true;
          proc.emitLine({ status: "installed", locale: "en_US" });
          proc.finish(0);
        }
      });
      return proc;
    };

    const cache = new AppleSpeechStatusCache(
      () => probeAppleSpeechStatus({ platform: "darwin", binary: "/fixture/bin", spawnProcess }),
      () => installAppleSpeechAssets({ platform: "darwin", binary: "/fixture/bin", spawnProcess }),
      "darwin",
    );
    const notified = vi.fn();
    cache.subscribe(notified);

    const before = await cache.ensureStatus();
    expect(before).toEqual({
      availability: "assets-missing",
      locales: [],
      supportedLocales: ["en_US"],
    });
    expect(notified).toHaveBeenCalledTimes(1);

    const after = await cache.installAssets();
    expect(after).toEqual({
      availability: "ready",
      locales: ["en_US"],
      supportedLocales: ["en_US"],
    });
    expect(notified).toHaveBeenCalledTimes(2);
    expect(cache.getStatus()).toEqual(after);
  });
});

describe("models.audio_transcription_provider config", () => {
  it("persists apple/openai, removes auto default, and rejects invalid providers", () => {
    const dir = mkdtempSync(join(tmpdir(), "pwragent-audio-config-"));
    const configPath = join(dir, "config.toml");
    try {
      const withApple = applyDesktopSettingsPatch(configPath, {
        models: { audioTranscriptionProvider: "apple" },
      });
      expect(withApple.text).toContain('audio_transcription_provider = "apple"');
      expect(readDesktopSettingsConfig(configPath).models?.audioTranscriptionProvider).toBe("apple");

      const withOpenAi = applyDesktopSettingsPatch(configPath, {
        models: { audioTranscriptionProvider: "openai" },
      });
      expect(withOpenAi.text).toContain('audio_transcription_provider = "openai"');
      expect(readDesktopSettingsConfig(configPath).models?.audioTranscriptionProvider).toBe("openai");

      const resetAuto = applyDesktopSettingsPatch(configPath, {
        models: { audioTranscriptionProvider: "auto" },
      });
      expect(resetAuto.text).not.toContain("audio_transcription_provider");
      expect(readDesktopSettingsConfig(configPath).models?.audioTranscriptionProvider).toBeUndefined();

      expect(() =>
        applyDesktopSettingsPatch(configPath, {
          models: { audioTranscriptionProvider: "invalid" as DesktopAudioTranscriptionProvider },
        }),
      ).toThrow("Invalid audio transcription provider.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

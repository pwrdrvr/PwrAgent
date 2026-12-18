import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  DesktopAppleSpeechAvailability,
  DesktopAudioTranscriptionProvider,
} from "@pwragent/shared/contracts/settings";
import {
  describeAudioTranscriptionIndexRow,
  resolveActiveDictationProvider,
} from "../../shared/audio-transcription";
import {
  AppleSpeechDictationSession,
  AppleSpeechStatusCache,
  installAppleSpeechAssets,
  mapAppleSpeechErrorCode,
  probeAppleSpeechStatus,
  resolveSpeechTranscriberBinary,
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

  it("describes the Audio transcription settings row accurately for every provider and availability state", () => {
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
        const row = describeAudioTranscriptionIndexRow({
          enabled,
          provider,
          appleAvailability,
          hasOpenAiKey,
        });
        const active = resolveActiveDictationProvider({
          enabled,
          provider,
          appleAvailability,
          hasOpenAiKey,
        });
        expect(row.chipKind).toBe(active ? "ok" : "muted");
        if (enabled === false) {
          expect(row.chip).toBe("Disabled");
          return;
        }
        if (provider === "openai" && !hasOpenAiKey) {
          expect(row.chip).toBe("No API key");
          expect(row.meta).toContain("gpt-live-transcribe");
        }
        if (provider === "apple") {
          expect(row.meta).toContain("Apple Speech");
          expect(row.meta).not.toContain("gpt-live-transcribe");
          if (appleAvailability === "needs-macos-26") {
            expect(row.chip).toBe("Requires macOS 26+");
          } else if (appleAvailability === "assets-missing") {
            expect(row.chip).toBe("Model needed");
          } else if (appleAvailability !== "ready") {
            expect(row.chip).toBe("Unavailable");
          }
        }
      },
    ), { numRuns: 100 });
  });
});

describe("AppleSpeechDictationSession", () => {
  it("streams raw PCM, handles arbitrarily chunked final/volatile NDJSON events, and resolves once on finish", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.uint8Array({ minLength: 40, maxLength: 40 }), { minLength: 1, maxLength: 15 }),
      fc.array(
        fc.oneof(
          fc.record({ kind: fc.constant("final" as const), text: fc.string({ maxLength: 20 }) }),
          fc.record({ kind: fc.constant("volatile" as const), text: fc.string({ maxLength: 20 }) }),
        ),
        { maxLength: 15 },
      ),
      fc.string({ minLength: 1, maxLength: 80 }),
      fc.integer({ min: 1, max: 19 }),
      async (audio, events, finalText, splitSize) => {
        let helper!: FakeHelperProcess;
        let spawnedArgs: readonly string[] = [];
        const deltas: string[] = [];
        const volatiles: string[] = [];
        const onClose = vi.fn();
        const session = new AppleSpeechDictationSession(
          "/fixture/speech-transcriber",
          {
            delta: (text) => deltas.push(text),
            volatile: (text) => volatiles.push(text),
            close: onClose,
          },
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

          const payload = events.map((ev) => `${JSON.stringify(ev)}\n`).join("");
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
          expect(deltas).toEqual(events.filter((e) => e.kind === "final").map((e) => e.text));
          expect(volatiles).toEqual(events.filter((e) => e.kind === "volatile").map((e) => e.text));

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

  // Pinned MBT regressions from commit a34684d58 audit.
  it("rejects finish when helper crashes with non-zero exit or signal during finishing", async () => {
    for (const [code, signal] of [[1, null], [0, "SIGSEGV"]] as const) {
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
      helper.emitLine({ kind: "ready", locale: "en_US" });
      await session.waitUntilReady();
      session.append(new Uint8Array(4_800));
      helper.emitLine({ kind: "volatile", text: "partial" });
      const finishing = session.finish();
      helper.stdout.end();
      helper.emit("close", code, signal);
      await expect(finishing).rejects.toThrow("Apple on-device dictation ended unexpectedly.");
    }
  });

  it("flushes a trailing newline-free done event on clean helper exit", async () => {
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
    helper.emitLine({ kind: "ready", locale: "en_US" });
    await session.waitUntilReady();
    session.append(new Uint8Array(4_800));
    const finishing = session.finish();
    helper.stdout.write(JSON.stringify({ kind: "done", text: "trailing without newline" }));
    helper.stdout.end();
    helper.emit("close", 0, null);
    await expect(finishing).resolves.toBe("trailing without newline");
  });

  it("surfaces an error when helper emits done prematurely while still listening", async () => {
    let helper!: FakeHelperProcess;
    const onClose = vi.fn();
    const session = new AppleSpeechDictationSession(
      "/fixture/speech-transcriber",
      { preview: vi.fn(), close: onClose },
      {
        spawnProcess: () => {
          helper = new FakeHelperProcess();
          return helper;
        },
      },
    );
    helper.emitLine({ kind: "ready", locale: "en_US" });
    await session.waitUntilReady();
    helper.emitLine({ kind: "done", text: "premature" });
    expect(onClose).toHaveBeenCalledWith("Apple on-device dictation ended unexpectedly.");
    session.close();
  });

  it("scans chunked stdout lines and batched lines in linear time", async () => {
    const chunkedScans: Record<number, number> = {};
    const batchedSlices: Record<number, number> = {};
    for (const n of [100, 400]) {
      let helper!: FakeHelperProcess;
      const session = new AppleSpeechDictationSession(
        "/fixture/speech-transcriber",
        { delta: vi.fn(), volatile: vi.fn(), close: vi.fn() },
        {
          spawnProcess: () => {
            helper = new FakeHelperProcess();
            return helper;
          },
        },
      );
      helper.emitLine({ kind: "ready" });
      await session.waitUntilReady();

      const origIndexOf = String.prototype.indexOf;
      const origSlice = String.prototype.slice;
      let scans = 0;
      let sliceChars = 0;
      String.prototype.indexOf = function (search: string, pos?: number) {
        if (search === "\n") scans += this.length - (pos ?? 0);
        return origIndexOf.call(this, search, pos);
      };
      try {
        helper.stdout.write('{"kind":"volatile","text":"');
        for (let i = 0; i < n; i++) helper.stdout.write("abcdefghij123456");
        helper.stdout.write('"}\n');
      } finally {
        String.prototype.indexOf = origIndexOf;
      }
      chunkedScans[n] = scans;

      const batchPayload = Array.from(
        { length: n },
        (_, i) => `${JSON.stringify({ kind: "final", text: `word-${i}` })}\n`,
      ).join("");
      String.prototype.slice = function (start?: number, end?: number) {
        const res = origSlice.call(this, start, end);
        sliceChars += res.length;
        return res;
      };
      try {
        helper.stdout.write(batchPayload);
      } finally {
        String.prototype.slice = origSlice;
        session.close();
      }
      batchedSlices[n] = sliceChars;
    }
    // 4x input must scale linearly (<= 6x), not quadratically (~16x).
    expect(chunkedScans[400] / Math.max(1, chunkedScans[100])).toBeLessThan(6);
    expect(batchedSlices[400] / Math.max(1, batchedSlices[100])).toBeLessThan(6);
  });

  it("preserves multi-byte UTF-8 transcripts split across single-byte stdout chunks", async () => {
    let helper!: FakeHelperProcess;
    const deltas: string[] = [];
    const volatiles: string[] = [];
    const session = new AppleSpeechDictationSession(
      "/fixture/speech-transcriber",
      {
        delta: (text) => deltas.push(text),
        volatile: (text) => volatiles.push(text),
        close: vi.fn(),
      },
      {
        spawnProcess: () => {
          helper = new FakeHelperProcess();
          return helper;
        },
      },
    );
    helper.emitLine({ kind: "ready", locale: "en_US" });
    await session.waitUntilReady();
    session.append(new Uint8Array(4_800));

    const multiByteFinal = "Café — “日本語” 🚀";
    const multiByteVolatile = " über naïve — テスト";
    const fullFinal = `${multiByteFinal}${multiByteVolatile}`;
    const wire = Buffer.from(
      `${JSON.stringify({ kind: "final", text: multiByteFinal })}\n`
      + `${JSON.stringify({ kind: "volatile", text: multiByteVolatile })}\n`,
      "utf8",
    );
    // Feed 1 byte at a time so every multi-byte UTF-8 character is split across chunks.
    for (let i = 0; i < wire.length; i++) {
      helper.stdout.write(wire.subarray(i, i + 1));
    }
    const finishing = session.finish();
    const doneWire = Buffer.from(JSON.stringify({ kind: "done", text: fullFinal }), "utf8");
    for (let i = 0; i < doneWire.length; i++) {
      helper.stdout.write(doneWire.subarray(i, i + 1));
    }
    helper.stdout.end();
    helper.emit("close", 0, null);

    expect(await finishing).toBe(fullFinal);
    expect(deltas).toEqual([multiByteFinal]);
    expect(volatiles).toEqual([multiByteVolatile]);
    expect(deltas.join("")).not.toContain("\uFFFD");
    expect(volatiles.join("")).not.toContain("\uFFFD");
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

  // Pinned MBT regressions from commit a34684d58 audit.
  it("deduplicates concurrent installAssets calls and prevents stale refresh from overwriting install", async () => {
    const READY = { availability: "ready" as const, locales: ["en_US"], supportedLocales: ["en_US"] };
    const MISSING = { availability: "assets-missing" as const, locales: [], supportedLocales: ["en_US"] };
    const probeDeferred = Promise.withResolvers<typeof MISSING>();
    const installDeferred = Promise.withResolvers<typeof READY>();
    let installStarts = 0;
    const cache = new AppleSpeechStatusCache(
      () => probeDeferred.promise,
      () => {
        installStarts++;
        return installDeferred.promise;
      },
      "darwin",
    );

    const staleRefresh = cache.refresh();
    const installA = cache.installAssets();
    const installB = cache.installAssets();
    expect(installStarts).toBe(1);

    installDeferred.resolve(READY);
    expect(await installA).toEqual(READY);
    expect(await installB).toEqual(READY);

    // Older probe settles late with assets-missing; it must not regress the ready cache.
    probeDeferred.resolve(MISSING);
    await staleRefresh;
    expect(cache.getStatus()).toEqual(READY);
  });

  it("re-probes assets-missing in ensureStatus so externally installed speech assets are discovered", async () => {
    const READY = { availability: "ready" as const, locales: ["en_US"], supportedLocales: ["en_US"] };
    const MISSING = { availability: "assets-missing" as const, locales: [], supportedLocales: ["en_US"] };
    let probes = 0;
    const cache = new AppleSpeechStatusCache(
      async () => (++probes === 1 ? MISSING : READY),
      async () => READY,
      "darwin",
    );
    expect(await cache.ensureStatus()).toEqual(MISSING);
    expect(await cache.ensureStatus()).toEqual(READY);
    // Once ready, ensureStatus reuses the cached status without re-probing.
    expect(await cache.ensureStatus()).toEqual(READY);
    expect(probes).toBe(2);
  });

  it("does not block or reject ensureStatus/refresh while a background install fails", async () => {
    const MISSING = { availability: "assets-missing" as const, locales: [], supportedLocales: ["en_US"] };
    const installDeferred = Promise.withResolvers<typeof MISSING>();
    const cache = new AppleSpeechStatusCache(
      async () => MISSING,
      () => installDeferred.promise,
      "darwin",
    );
    await cache.refresh();

    const installPromise = cache.installAssets();
    // Must resolve immediately with cached status so auto dictation falls back to OpenAI.
    await expect(cache.ensureStatus()).resolves.toEqual(MISSING);
    await expect(cache.refresh()).resolves.toEqual(MISSING);

    installDeferred.reject(new Error("download failed"));
    await expect(installPromise).rejects.toThrow("download failed");
    await expect(cache.ensureStatus()).resolves.toEqual(MISSING);
  });

  it("re-probes cached unavailable and assets-missing states after cooldown without spamming probes", async () => {
    const UNAVAILABLE = { availability: "unavailable" as const, locales: [], supportedLocales: [] };
    const MISSING = { availability: "assets-missing" as const, locales: [], supportedLocales: ["en_US"] };
    const READY = { availability: "ready" as const, locales: ["en_US"], supportedLocales: ["en_US"] };
    let now = 1_000;
    let probes = 0;
    const responses = [UNAVAILABLE, MISSING, READY];
    const cache = new AppleSpeechStatusCache(
      async () => responses[Math.min(probes++, responses.length - 1)],
      async () => READY,
      "darwin",
      () => now,
      30_000,
    );

    // Initial cold read triggers one probe -> unavailable.
    cache.getStatus({ canRefresh: true });
    await new Promise((r) => setImmediate(r));
    expect(cache.getStatus().availability).toBe("unavailable");
    expect(probes).toBe(1);

    // Within cooldown, repeated UI reads do not spawn additional probes.
    now += 10_000;
    cache.getStatus({ canRefresh: true });
    cache.getStatus({ canRefresh: true });
    await new Promise((r) => setImmediate(r));
    expect(probes).toBe(1);

    // After cooldown, unavailable recovers to assets-missing.
    now += 25_000;
    cache.getStatus({ canRefresh: true });
    await new Promise((r) => setImmediate(r));
    expect(cache.getStatus().availability).toBe("assets-missing");
    expect(probes).toBe(2);

    // After another cooldown, assets-missing detects externally installed models -> ready.
    now += 35_000;
    cache.getStatus({ canRefresh: true });
    await new Promise((r) => setImmediate(r));
    expect(cache.getStatus().availability).toBe("ready");
    expect(probes).toBe(3);

    // Once ready, cooldown expiry never spawns further background probes.
    now += 120_000;
    cache.getStatus({ canRefresh: true });
    await new Promise((r) => setImmediate(r));
    expect(probes).toBe(3);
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

// Development resolves the helper that dev setup builds into
// build/native, from wherever Electron Vite placed this module.
it.each([
  "src/main/apple-speech-transcription.ts",
  "out/main/index.js",
  "out/main/chunks/git-remote-CTBbp73K.js",
])("finds the development speech helper from %s", (module) => {
  const desktop = mkdtempSync(join(tmpdir(), "pwragent-speech-helper-"));
  try {
    const helper = join(desktop, "build/native/speech-transcriber");
    mkdirSync(join(desktop, "build/native"), { recursive: true });
    writeFileSync(helper, "");
    chmodSync(helper, 0o755);
    expect(resolveSpeechTranscriberBinary({
      platform: "darwin",
      isPackaged: false,
      moduleUrl: pathToFileURL(join(desktop, module)).href,
    })).toBe(helper);
  } finally {
    rmSync(desktop, { recursive: true, force: true });
  }
});

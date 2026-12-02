import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DesktopAppleSpeechAvailability,
  DesktopAppleSpeechStatus,
} from "@pwragent/shared/contracts/settings";
import { DICTATION_RATE } from "../shared/audio-transcription";
import type { DictationSession } from "./audio-transcription";
import { applicationHost as app } from "./owner-host";

const CONNECT_TIMEOUT_MS = 15_000;
const FINAL_TIMEOUT_MS = 12_000;
const STATUS_TIMEOUT_MS = 8_000;
const INSTALL_TIMEOUT_MS = 300_000;
const MIN_PCM_BYTES = DICTATION_RATE * 2 / 10;
const MAX_STDIN_BACKLOG = DICTATION_RATE * 2 * 4;
const MAX_LINE_BYTES = 256 * 1024;
const PACKAGED_HELPER_NAME = "PwrAgentSpeechTranscriber";
const DEV_HELPER_NAME = "speech-transcriber";

const UNSUPPORTED_STATUS: DesktopAppleSpeechStatus = {
  availability: "unsupported",
  locales: [],
  supportedLocales: [],
};

const UNAVAILABLE_STATUS: DesktopAppleSpeechStatus = {
  availability: "unavailable",
  locales: [],
  supportedLocales: [],
};

const ASSETS_MISSING_HINT = "Download the Apple on-device speech model in Settings → AI Providers → Audio transcription.";

type Outcome = { text: string } | { error: string };

export type SpeechHelperProcess = Pick<
  ChildProcessWithoutNullStreams,
  "stdin" | "stdout" | "stderr" | "kill"
> & {
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
};

export type SpeechHelperSpawn = (
  binary: string,
  args: readonly string[],
) => SpeechHelperProcess;

function defaultSpawn(binary: string, args: readonly string[]): SpeechHelperProcess {
  return spawn(binary, [...args], {
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveSpeechTranscriberBinary(options?: {
  platform?: NodeJS.Platform;
  isPackaged?: boolean;
  resourcesPath?: string;
  devBinaryPath?: string;
}): string | undefined {
  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin") return undefined;
  const isPackaged = options?.isPackaged ?? app.isPackaged === true;
  const candidate = isPackaged
    ? (options?.resourcesPath ?? process.resourcesPath)
      ? join(options?.resourcesPath ?? process.resourcesPath, PACKAGED_HELPER_NAME)
      : undefined
    : options?.devBinaryPath
      ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../build/native", DEV_HELPER_NAME);
  if (!candidate || !isExecutable(candidate)) return undefined;
  return candidate;
}

function normalizeAvailability(value: unknown): DesktopAppleSpeechAvailability {
  if (
    value === "ready"
    || value === "assets-missing"
    || value === "needs-macos-26"
    || value === "unsupported"
  ) {
    return value;
  }
  return "unavailable";
}

function normalizeLocaleList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

export function mapAppleSpeechErrorCode(code: string | undefined, connecting: boolean): string {
  switch (code) {
    case "needs-macos-26":
      return "On-device Apple dictation requires macOS 26 or later.";
    case "assets-missing":
      return `Apple on-device speech assets are not installed. ${ASSETS_MISSING_HINT}`;
    case "unsupported":
      return "On-device Apple dictation is not available on this Mac.";
    default:
      return connecting
        ? "Could not start Apple on-device dictation."
        : "Apple on-device dictation could not transcribe this recording.";
  }
}

function runHelperCommand(
  binary: string,
  args: readonly string[],
  timeoutMs: number,
  spawnProcess: SpeechHelperSpawn = defaultSpawn,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    let child: SpeechHelperProcess;
    try {
      child = spawnProcess(binary, args);
    } catch (error) {
      rejectRun(error);
      return;
    }
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      action();
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* best effort */ }
      finish(() => rejectRun(new Error(`Apple speech helper timed out after ${timeoutMs} ms.`)));
    }, timeoutMs);
    const collect = (sink: Buffer[]) => (chunk: Buffer | string): void => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      bytes += buf.length;
      if (bytes > MAX_LINE_BYTES) {
        try { child.kill("SIGKILL"); } catch { /* best effort */ }
        finish(() => rejectRun(new Error("Apple speech helper output exceeded limit.")));
        return;
      }
      sink.push(buf);
    };
    child.stdout.on("data", collect(stdoutChunks));
    child.stderr.on("data", collect(stderrChunks));
    child.stdin.on("error", () => undefined);
    child.stdin.end();
    child.once("error", (error) => finish(() => rejectRun(error)));
    child.once("close", (code) => {
      finish(() => resolveRun({
        code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      }));
    });
  });
}

export async function probeAppleSpeechStatus(options?: {
  platform?: NodeJS.Platform;
  binary?: string;
  spawnProcess?: SpeechHelperSpawn;
}): Promise<DesktopAppleSpeechStatus> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin") return UNSUPPORTED_STATUS;
  const binary = options?.binary ?? resolveSpeechTranscriberBinary({ platform });
  if (!binary) return UNAVAILABLE_STATUS;
  try {
    const result = await runHelperCommand(binary, ["status"], STATUS_TIMEOUT_MS, options?.spawnProcess);
    if (result.code !== 0) return UNAVAILABLE_STATUS;
    const line = result.stdout.trim().split(/\r?\n/).find((entry) => entry.trim().length > 0);
    if (!line) return UNAVAILABLE_STATUS;
    const parsed = JSON.parse(line) as {
      speech?: unknown;
      locales?: unknown;
      supportedLocales?: unknown;
    };
    return {
      availability: normalizeAvailability(parsed.speech),
      locales: normalizeLocaleList(parsed.locales),
      supportedLocales: normalizeLocaleList(parsed.supportedLocales),
    };
  } catch {
    return UNAVAILABLE_STATUS;
  }
}

export async function installAppleSpeechAssets(options?: {
  platform?: NodeJS.Platform;
  binary?: string;
  locale?: string;
  spawnProcess?: SpeechHelperSpawn;
}): Promise<DesktopAppleSpeechStatus> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin") {
    throw new Error("On-device Apple dictation is available on macOS 26 or later.");
  }
  const binary = options?.binary ?? resolveSpeechTranscriberBinary({ platform });
  if (!binary) {
    throw new Error("The Apple speech helper is not installed in this build.");
  }
  const args = options?.locale ? ["install-assets", "--locale", options.locale] : ["install-assets"];
  const result = await runHelperCommand(binary, args, INSTALL_TIMEOUT_MS, options?.spawnProcess);
  if (result.code !== 0) {
    const code = result.stderr.trim().split(/\r?\n/)[0];
    throw new Error(mapAppleSpeechErrorCode(code, true));
  }
  return await probeAppleSpeechStatus({ platform, binary, spawnProcess: options?.spawnProcess });
}

export class AppleSpeechDictationSession implements DictationSession {
  private readonly child: SpeechHelperProcess;
  private readonly ready = Promise.withResolvers<string | undefined>();
  private readonly final = Promise.withResolvers<Outcome>();
  private readonly finalTimeoutMs: number;
  private timeout: ReturnType<typeof setTimeout>;
  private state: "connecting" | "listening" | "finishing" | "closed" = "connecting";
  private bytes = 0;
  private stdoutBuffer = "";
  private latestText = "";

  constructor(
    binary: string,
    private readonly callbacks: {
      preview: (text: string) => void;
      close: (error?: string) => void;
    },
    options?: {
      locale?: string;
      spawnProcess?: SpeechHelperSpawn;
      connectTimeoutMs?: number;
      finalTimeoutMs?: number;
    },
  ) {
    const args = ["stream", "--rate", String(DICTATION_RATE)];
    if (options?.locale) args.push("--locale", options.locale);
    const spawnProcess = options?.spawnProcess ?? defaultSpawn;
    try {
      this.child = spawnProcess(binary, args);
    } catch {
      throw new Error("Could not start Apple on-device dictation.");
    }
    this.finalTimeoutMs = options?.finalTimeoutMs ?? FINAL_TIMEOUT_MS;
    this.timeout = setTimeout(
      () => this.close("Apple on-device dictation did not start in time."),
      options?.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
    );
    this.child.stdin.on("error", () => {
      if (this.state === "listening") {
        this.close("Apple on-device dictation stopped unexpectedly.");
      }
    });
    this.child.stdout.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.onStdout(text);
    });
    this.child.stderr.on("data", () => {
      // Fixed error codes are emitted on stdout stream events; ignore raw stderr.
    });
    this.child.once("error", () => {
      this.close(
        this.state === "connecting"
          ? "Could not start Apple on-device dictation."
          : "Apple on-device dictation stopped unexpectedly.",
      );
    });
    this.child.once("close", () => {
      if (this.state === "finishing") {
        this.close(undefined, this.latestText.trim());
      } else {
        this.close("Apple on-device dictation ended unexpectedly.");
      }
    });
  }

  async waitUntilReady(): Promise<void> {
    const error = await this.ready.promise;
    if (error || !this.listening) throw new Error(error ?? "Dictation ended.");
  }

  get listening(): boolean {
    return this.state === "listening";
  }

  append(pcm: Uint8Array): void {
    if (!this.listening) return;
    if (this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      this.close("Apple on-device dictation stopped accepting audio.");
      return;
    }
    if (this.child.stdin.writableLength > MAX_STDIN_BACKLOG) {
      this.close("On-device dictation could not keep up.");
      return;
    }
    this.bytes += pcm.byteLength;
    try {
      this.child.stdin.write(pcm);
    } catch {
      this.close("Apple on-device dictation stopped accepting audio.");
    }
  }

  async finish(): Promise<string> {
    if (this.listening) {
      if (this.bytes < MIN_PCM_BYTES) {
        this.close();
      } else {
        this.state = "finishing";
        this.timeout = setTimeout(
          () => this.close("Apple on-device dictation did not finalize the transcript in time."),
          this.finalTimeoutMs,
        );
        try {
          this.child.stdin.end();
        } catch {
          this.close("Apple on-device dictation failed while finalizing.");
        }
      }
    } else if (this.state === "connecting") {
      this.close();
    }
    const result = await this.final.promise;
    if ("error" in result) throw new Error(result.error);
    return result.text;
  }

  close(error?: string, text = ""): void {
    if (this.state === "closed") return;
    const wasListening = this.listening;
    this.state = "closed";
    clearTimeout(this.timeout);
    this.ready.resolve(error);
    this.final.resolve(error ? { error } : { text });
    this.callbacks.close(wasListening ? error : undefined);
    try {
      if (!this.child.stdin.destroyed) this.child.stdin.destroy();
    } catch {
      /* best effort */
    }
    try {
      this.child.kill("SIGKILL");
    } catch {
      /* best effort */
    }
  }

  private onStdout(chunk: string): void {
    if (this.state === "closed") return;
    this.stdoutBuffer += chunk;
    if (this.stdoutBuffer.length > MAX_LINE_BYTES) {
      this.close("Apple on-device dictation returned too much data.");
      return;
    }
    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0 && !this.isClosed()) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line) this.handleEventLine(line);
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  private isClosed(): boolean {
    return this.state === "closed";
  }

  private handleEventLine(line: string): void {
    let event: {
      kind?: string;
      text?: string;
      code?: string;
    } | null;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    switch (event?.kind) {
      case "ready":
        if (this.state === "connecting") {
          clearTimeout(this.timeout);
          this.state = "listening";
          this.ready.resolve(undefined);
        }
        break;
      case "transcript":
        if ((this.listening || this.state === "finishing") && typeof event.text === "string") {
          this.latestText = event.text;
          this.callbacks.preview(event.text);
        }
        break;
      case "done":
        if (this.state === "finishing" || this.listening) {
          const text = typeof event.text === "string" ? event.text.trim() : this.latestText.trim();
          this.close(undefined, text);
        }
        break;
      case "error":
        this.close(mapAppleSpeechErrorCode(
          typeof event.code === "string" ? event.code : undefined,
          this.state === "connecting",
        ));
        break;
    }
  }
}

export class AppleSpeechStatusCache {
  private cached: DesktopAppleSpeechStatus | undefined;
  private inflight: Promise<DesktopAppleSpeechStatus> | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly probeFn: () => Promise<DesktopAppleSpeechStatus> = () => probeAppleSpeechStatus(),
    private readonly installFn: () => Promise<DesktopAppleSpeechStatus> = () => installAppleSpeechAssets(),
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  getStatus(options?: { canRefresh?: boolean }): DesktopAppleSpeechStatus {
    if (this.platform !== "darwin") return UNSUPPORTED_STATUS;
    if (this.cached) return this.cached;
    if (options?.canRefresh && !this.inflight) {
      void this.refresh();
    }
    return UNAVAILABLE_STATUS;
  }

  async ensureStatus(): Promise<DesktopAppleSpeechStatus> {
    if (this.platform !== "darwin") return UNSUPPORTED_STATUS;
    if (this.cached && this.cached.availability !== "unavailable") return this.cached;
    return await this.refresh();
  }

  async refresh(): Promise<DesktopAppleSpeechStatus> {
    if (this.platform !== "darwin") return UNSUPPORTED_STATUS;
    if (this.inflight) return await this.inflight;
    const run = this.probeFn()
      .catch(() => UNAVAILABLE_STATUS)
      .then((next) => {
        const changed = JSON.stringify(this.cached) !== JSON.stringify(next);
        this.cached = next;
        this.inflight = undefined;
        if (changed) this.notify();
        return next;
      });
    this.inflight = run;
    return await run;
  }

  async installAssets(): Promise<DesktopAppleSpeechStatus> {
    const next = await this.installFn();
    const changed = JSON.stringify(this.cached) !== JSON.stringify(next);
    this.cached = next;
    if (changed) this.notify();
    return next;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

let sharedCache: AppleSpeechStatusCache | undefined;

export function getAppleSpeechStatusCache(): AppleSpeechStatusCache {
  sharedCache ??= new AppleSpeechStatusCache();
  return sharedCache;
}

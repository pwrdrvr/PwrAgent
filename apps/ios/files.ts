import { replyFileName } from "../../packages/shared/src/reply-file-path";

/** What Swift takes in one message. A multiple of three, so the base64 of the pieces joins. */
const BRIDGE_PIECE = 768 * 1024;
/** A double tap opens a file. It does not open and then stop it. */
const DOUBLE_TAP_MS = 400;
/** A file that opens sooner speaks for itself. */
const HEARD_AFTER_MS = 500;

export type FileSource = {
  /** Why no file of this thread can open right now. */
  blocked(): string | undefined;
  read(path: string, signal: AbortSignal, progress: (share: number) => void): Promise<Uint8Array>;
  /** What the computer said was wrong, in words for a person. */
  reason(error: unknown): string | undefined;
  announce(text: string): void;
  /** For VoiceOver only. A link shows its own progress. */
  hear(text: string): void;
  now?(): number;
  swift(action: "begin" | "write" | "show" | "drop", id: string, extra?: Record<string, string>): Promise<string>;
  base64(bytes: Uint8Array): string;
  /** The app's own text size, beside the iPhone's. */
  textScale(): number;
};

/** What a link opens. The computer checks the path. Only the phone needs the line. */
type Target = { path: string; line?: string };

const targetOf = ({ dataset }: HTMLElement): Target => ({ path: dataset.file!, line: dataset.line });
const same = (one: Target | undefined, other: Target) => one?.path === other.path && one.line === other.line;

/**
 * The files that the replies of one open thread link. A tap reads one from
 * the computer that runs the thread and shows it in the iPhone's own viewer.
 * A second tap stops it. Only one is read at a time.
 */
export class ReplyFiles {
  private opening?: Target & { share: number; at: number; stop: AbortController };

  constructor(private readonly source: FileSource, private readonly surface: HTMLElement, private readonly signal: AbortSignal) {
    // A listener takes only a signal of its own window, as in list-controls.
    const local = new window.AbortController();
    surface.addEventListener("click", event => {
      const link = (event.target as Element).closest<HTMLElement>("button[data-file]");
      if (link) void this.open(targetOf(link));
    }, { signal: local.signal });
    signal.addEventListener("abort", () => {
      local.abort();
      this.opening?.stop.abort();
    }, { once: true });
  }

  /** Make the file links of a reply buttons. A reply that is drawn again keeps a file's progress. */
  dress(body: HTMLElement) {
    for (const mark of body.querySelectorAll<HTMLElement>("code[data-file]")) {
      const link = document.createElement("button");
      link.type = "button";
      link.className = mark.className;
      link.textContent = mark.textContent;
      Object.assign(link.dataset, mark.dataset);
      this.draw(link);
      mark.replaceWith(link);
    }
  }

  private draw(link: HTMLElement) {
    const name = link.textContent!, current = same(this.opening, targetOf(link)) ? this.opening : undefined;
    link.toggleAttribute("data-opening", !!current);
    if (current) link.style.setProperty("--share", Math.round(8 + current.share * 92) + "%");
    else link.style.removeProperty("--share");
    link.setAttribute("aria-label", current ? "Stop opening " + name : "Open file: " + name);
  }

  private drawAll() {
    for (const link of this.surface.querySelectorAll<HTMLElement>("button[data-file]")) this.draw(link);
  }

  private async open(target: Target) {
    const { path, line } = target, again = same(this.opening, target), at = this.source.now?.() ?? performance.now();
    if (again && at - this.opening!.at < DOUBLE_TAP_MS) return;
    this.opening?.stop.abort();
    this.opening = undefined;
    if (again) {
      this.source.hear("Stopped");
      return this.drawAll();
    }
    const blocked = this.source.blocked();
    if (blocked) {
      this.drawAll();
      return this.source.announce(blocked);
    }
    const mine = this.opening = { path, line, share: 0, at, stop: new AbortController() };
    const signal = AbortSignal.any([this.signal, mine.stop.signal]);
    this.drawAll();
    const wait = setTimeout(() => { if (this.opening === mine) this.source.hear("Opening " + replyFileName(path)); }, HEARD_AFTER_MS);
    try {
      const bytes = await this.source.read(path, signal, share => {
        mine.share = share;
        if (this.opening === mine) this.drawAll();
      });
      signal.throwIfAborted();
      await this.show(replyFileName(path), line, bytes, signal);
    } catch (error) {
      const why = this.source.reason(error);
      if (!signal.aborted) this.source.announce("Couldn’t open " + replyFileName(path) + "." + (why ? " " + why : ""));
    } finally {
      clearTimeout(wait);
      if (this.opening === mine) {
        this.opening = undefined;
        this.drawAll();
      }
    }
  }

  private async show(name: string, line: string | undefined, bytes: Uint8Array, signal: AbortSignal) {
    const id = crypto.randomUUID(), { swift, base64, textScale } = this.source;
    await swift("begin", id, { name });
    try {
      for (let at = 0; at < bytes.length; at += BRIDGE_PIECE) {
        signal.throwIfAborted();
        await swift("write", id, { data: base64(bytes.subarray(at, at + BRIDGE_PIECE)) });
      }
      signal.throwIfAborted();
      await swift("show", id, { scale: String(textScale()), ...(line ? { line } : {}) });
    } catch (error) {
      void swift("drop", id).catch(() => {});
      throw error;
    }
  }
}

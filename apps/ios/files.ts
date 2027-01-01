import { replyFileName } from "../../packages/shared/src/reply-file-path";

/** What Swift takes in one message. A multiple of three, so the base64 of the pieces joins. */
const BRIDGE_PIECE = 768 * 1024;

export type FileSource = {
  /** Why no file of this thread can open right now. */
  blocked(): string | undefined;
  read(path: string, signal: AbortSignal, progress: (share: number) => void): Promise<Uint8Array>;
  /** What the computer said was wrong, in words for a person. */
  reason(error: unknown): string | undefined;
  announce(text: string): void;
  swift(action: "begin" | "write" | "show" | "drop", id: string, extra?: Record<string, string>): Promise<string>;
  base64(bytes: Uint8Array): string;
};

/**
 * The files that the replies of one open thread link. A tap reads one from
 * the computer that runs the thread and shows it in the iPhone's own viewer.
 * A second tap stops it. Only one is read at a time.
 */
export class ReplyFiles {
  private opening?: { path: string; share: number; stop: AbortController };

  constructor(private readonly source: FileSource, private readonly surface: HTMLElement, private readonly signal: AbortSignal) {
    // A listener takes only a signal of its own window, as in list-controls.
    const local = new window.AbortController();
    surface.addEventListener("click", event => {
      const path = (event.target as Element).closest<HTMLElement>("button[data-file]")?.dataset.file;
      if (path) void this.open(path);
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
      link.dataset.file = mark.dataset.file;
      this.draw(link);
      mark.replaceWith(link);
    }
  }

  private draw(link: HTMLElement) {
    const name = link.textContent!, current = this.opening?.path === link.dataset.file ? this.opening : undefined;
    link.toggleAttribute("data-opening", !!current);
    if (current) link.style.setProperty("--share", Math.round(current.share * 100) + "%");
    else link.style.removeProperty("--share");
    link.setAttribute("aria-label", current ? "Stop opening " + name : "Open file: " + name);
  }

  private drawAll() {
    for (const link of this.surface.querySelectorAll<HTMLElement>("button[data-file]")) this.draw(link);
  }

  private async open(path: string) {
    const same = this.opening?.path === path;
    this.opening?.stop.abort();
    this.opening = undefined;
    if (same) return this.drawAll();
    const blocked = this.source.blocked();
    if (blocked) {
      this.drawAll();
      return this.source.announce(blocked);
    }
    const mine = this.opening = { path, share: 0, stop: new AbortController() };
    const signal = AbortSignal.any([this.signal, mine.stop.signal]);
    this.drawAll();
    try {
      const bytes = await this.source.read(path, signal, share => {
        mine.share = share;
        if (this.opening === mine) this.drawAll();
      });
      signal.throwIfAborted();
      await this.show(replyFileName(path), bytes, signal);
    } catch (error) {
      if (!signal.aborted) this.source.announce(this.source.reason(error) || "Couldn’t open " + replyFileName(path) + ".");
    } finally {
      if (this.opening === mine) {
        this.opening = undefined;
        this.drawAll();
      }
    }
  }

  private async show(name: string, bytes: Uint8Array, signal: AbortSignal) {
    const id = crypto.randomUUID(), { swift, base64 } = this.source;
    await swift("begin", id, { name });
    try {
      for (let at = 0; at < bytes.length; at += BRIDGE_PIECE) {
        signal.throwIfAborted();
        await swift("write", id, { data: base64(bytes.subarray(at, at + BRIDGE_PIECE)) });
      }
      signal.throwIfAborted();
      await swift("show", id);
    } catch (error) {
      void swift("drop", id).catch(() => {});
      throw error;
    }
  }
}

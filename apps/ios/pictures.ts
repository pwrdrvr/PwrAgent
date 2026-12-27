import type { readPicture } from "../../packages/federation/relay/viewer";

/** One image of a message, as its history page names it (CONNECT v13). */
export type Picture = {
  message: string; ref: Uint8Array; key: string; width?: number; height?: number;
  /** Where the message's own text embeds it. */
  source?: string;
  alt?: string;
};
type Size = "preview" | "full";
type Loaded = Awaited<ReturnType<typeof readPicture>>;
type Read = (picture: Picture, size: Size, signal: AbortSignal, progress: (share: number) => void) => Promise<Loaded>;
type Held = { url?: string; reduced?: boolean; pending?: Promise<Held> };

export function pictures(message: string, rows: unknown): Picture[] {
  return !Array.isArray(rows) ? [] : (rows as Map<number, unknown>[]).map(row => {
    const ref = row.get(1) as Uint8Array;
    return { message, ref, key: Array.from(ref, byte => byte.toString(16).padStart(2, "0")).join(""),
      width: row.get(2) as number | undefined, height: row.get(3) as number | undefined,
      source: row.get(4) as string | undefined, alt: row.get(5) as string | undefined };
  });
}

/** One spelling for an address a message wrote and the one its owner resolved. */
function address(value: string) {
  let path = value.trim().replace(/^file:\/\/(?:localhost(?=\/))?/i, "");
  try { path = decodeURIComponent(path); } catch { /* A file name may hold a bare percent sign. */ }
  return path.replace(/\\/g, "/").replace(/^\/(?=[a-z]:\/)/i, "").replace(/^(?:\.\/)+/, "");
}

/** Whether a message's Markdown address names this picture. */
export function embeds(target: string, { source }: Picture) {
  if (!source) return false;
  const wrote = address(target), full = address(source);
  if (full === wrote || full === wrote.replace(/(?::\d+){1,2}$|#L\d+$/, "")) return true;
  // The owner resolved a relative address, or one from its home folder.
  const tail = wrote.replace(/^~\//, "").replace(/^(?:\.\.\/)+/, "");
  return !!tail && !/^(?:\/|[a-z][a-z\d+.-]*:)/i.test(tail) && full.endsWith("/" + tail);
}

/** The images of one open thread. Their bytes live as long as its view does. */
export class Pictures {
  private readonly held = new Map<string, Held>();
  private readonly waiting = new Map<Element, () => void>();
  private readonly failed = new Map<Element, () => void>();
  private readonly sight?: IntersectionObserver;
  private viewer?: HTMLDialogElement;

  constructor(private readonly read: Read, surface: HTMLElement, private readonly signal: AbortSignal) {
    // Read a picture shortly before it scrolls into view, not a whole history.
    if (window.IntersectionObserver) this.sight = new window.IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) if (isIntersecting) {
        this.sight!.unobserve(target);
        this.waiting.get(target)?.();
        this.waiting.delete(target);
      }
    }, { root: surface, rootMargin: "600px 0px" });
    signal.addEventListener("abort", () => {
      this.sight?.disconnect();
      this.waiting.clear();
      this.failed.clear();
      this.viewer?.close();
      for (const { url } of this.held.values()) if (url) URL.revokeObjectURL(url);
      this.held.clear();
    }, { once: true });
  }

  /** Show each picture where the text embeds it, and the others below the text. */
  place(body: HTMLElement, list: readonly Picture[]) {
    const left = new Set(list);
    for (const mark of body.querySelectorAll<HTMLElement>("[data-image]")) {
      const picture = list.find(picture => embeds(mark.dataset.image!, picture));
      if (!picture) continue;
      left.delete(picture);
      mark.replaceWith(this.tile(picture, mark.dataset.alt));
    }
    if (!left.size) return;
    const strip = document.createElement("div");
    strip.className = left.size > 1 ? "pictures many" : "pictures";
    strip.append(...[...left].map(picture => this.tile(picture)));
    body.append(strip);
  }

  /** The computer is back. Read again what failed, once. */
  resume() {
    const failed = [...this.failed];
    this.failed.clear();
    for (const [tile, load] of failed) if (tile.isConnected) load();
  }

  private tile(picture: Picture, written?: string) {
    const name = written || picture.alt || "Image";
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "picture";
    // Hold the place it will fill, so the messages around it never move.
    if (picture.width && picture.height) {
      tile.style.setProperty("--w", String(picture.width));
      tile.style.setProperty("--ratio", String(Math.min(4, Math.max(.5, picture.width / picture.height))));
    }
    const image = document.createElement("img");
    image.alt = name;
    image.draggable = false;
    const note = document.createElement("span");
    const state = (kind: "waiting" | "ready" | "failed") => {
      tile.dataset.state = kind;
      tile.setAttribute("aria-label", kind === "failed" ? name + ". Couldn’t load this image. Try again" : "Open image: " + name);
      note.textContent = kind === "failed" ? "Couldn’t load · Try again" : "";
    };
    const show = (url: string) => {
      image.onerror = () => { image.remove(); state("failed"); };
      image.src = url;
      if (!image.isConnected) tile.prepend(image);
      state("ready");
    };
    const load = () => {
      this.failed.delete(tile);
      state("waiting");
      this.load(picture, "preview").then(({ url }) => { if (!this.signal.aborted) show(url!); },
        () => {
          if (this.signal.aborted) return;
          state("failed");
          this.failed.set(tile, load);
        });
    };
    tile.append(note);
    tile.onclick = () => {
      if (tile.dataset.state === "failed") load();
      else if (tile.dataset.state === "ready") this.open(picture, name, tile);
    };
    const ready = this.held.get(picture.key + "/preview")?.url;
    if (ready) show(ready);
    else {
      state("waiting");
      if (this.sight) {
        this.waiting.set(tile, load);
        this.sight.observe(tile);
      } else load();
    }
    return tile;
  }

  private load(picture: Picture, size: Size, signal = this.signal, progress: (share: number) => void = () => {}): Promise<Held> {
    const key = picture.key + "/" + size, held = this.held.get(key);
    if (held?.url) return Promise.resolve(held);
    if (held?.pending) return held.pending;
    const entry: Held = {};
    // Only a preview is shared. A person can close a full image part way.
    if (size === "preview") this.held.set(key, entry);
    return entry.pending = this.read(picture, size, signal, progress).then(({ bytes, type, reduced }) => {
      signal.throwIfAborted();
      entry.url = URL.createObjectURL(new Blob([bytes], { type }));
      entry.reduced = reduced;
      entry.pending = undefined;
      return entry;
    }).catch(error => {
      if (this.held.get(key) === entry) this.held.delete(key);
      throw error;
    });
  }

  /** The image over the whole screen. A tap zooms where it lands, and so does a pinch. */
  private open(picture: Picture, name: string, from: HTMLElement) {
    if (this.viewer || this.signal.aborted) return;
    const preview = this.held.get(picture.key + "/preview")!;
    const life = new AbortController();
    const dialog = this.viewer = document.createElement("dialog");
    dialog.className = "picture-viewer";
    dialog.setAttribute("aria-label", name);
    const done = document.createElement("button");
    done.type = "button";
    done.textContent = "Done";
    done.onclick = () => dialog.close();
    const state = document.createElement("p");
    state.setAttribute("role", "status");
    const stage = document.createElement("div");
    stage.className = "picture-stage";
    stage.tabIndex = 0;
    const image = document.createElement("img");
    image.alt = name;
    image.src = preview.url!;
    stage.append(image);
    dialog.append(stage, done, state);

    // A width in the stage, so its own scrolling pans. Fit is 1.
    let scale = 1;
    const zoom = (next: number, x: number, y: number) => {
      next = Math.min(8, Math.max(1, next));
      const before = image.getBoundingClientRect();
      const along = (x - before.left) / (before.width || 1), down = (y - before.top) / (before.height || 1);
      scale = next;
      image.style.setProperty("--zoom", String(scale));
      const after = image.getBoundingClientRect();
      stage.scrollLeft += after.left + along * after.width - x;
      stage.scrollTop += after.top + down * after.height - y;
    };
    image.onclick = event => zoom(scale > 1 ? 1 : 2.5, event.clientX, event.clientY);
    // WebKit reports a pinch as its own events. Take it, or the page zooms.
    let began = 1;
    stage.addEventListener("gesturestart", event => { event.preventDefault(); began = scale; });
    stage.addEventListener("gesturechange", event => {
      event.preventDefault();
      const pinch = event as MouseEvent & { scale: number };
      zoom(began * pinch.scale, pinch.clientX, pinch.clientY);
    });

    let full: string | undefined;
    if (preview.reduced) {
      state.textContent = "Loading full size…";
      this.load(picture, "full", AbortSignal.any([this.signal, life.signal]), share => {
        if (!life.signal.aborted) state.textContent = "Loading full size · " + Math.floor(share * 100) + "%";
      }).then(({ url }) => {
        full = url;
        if (life.signal.aborted) return URL.revokeObjectURL(url!);
        image.src = url!;
        state.textContent = "";
      }, () => { if (!life.signal.aborted) state.textContent = "Couldn’t load the full size. This is a smaller copy."; });
    }
    dialog.onclose = () => {
      life.abort();
      if (full) URL.revokeObjectURL(full);
      this.viewer = undefined;
      dialog.remove();
      if (!this.signal.aborted && from.isConnected) from.focus({ preventScroll: true });
    };
    document.body.append(dialog);
    dialog.showModal();
  }
}

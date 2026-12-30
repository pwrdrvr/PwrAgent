import { maxConnectImageBytes, maxConnectImages, type ConnectImageType } from "../../packages/shared/src/contracts/pwf3-registry";

/** Keep the existing photo records readable. The local vault stores only
 * UUID-addressed bytes. A picked name is never a path in that vault. */
export type StoredAttachment = { id: string; size: number; digest: string } & (
  { type: ConnectImageType; name?: undefined } | { type: "application/octet-stream"; name: string }
);
export function attachmentCount(items: readonly StoredAttachment[]) {
  if (!items.some(item => item.name)) return counted(items.length);
  return items.length === 1 ? "1 file" : items.length + " attachments";
}

type Shot = {
  id: string;
  /** Absent while the image is being read. */
  stored?: StoredAttachment;
  bytes?: Uint8Array<ArrayBuffer>;
  url?: string;
  /** Its bytes are also a file on this iPhone. */
  filed?: boolean;
  /** The share already sent, while a message is going out. */
  sent?: number;
};
/** Where a draft's images outlive the page. */
export type ImageStore = {
  write(id: string, bytes: Uint8Array): Promise<unknown>;
  read(id: string): Promise<Uint8Array<ArrayBuffer> | undefined>;
  /** Save which images the draft holds. */
  save(): void;
};

// The budget a provider spends on one image, in 32 px patches. Anything over
// it is thrown away there, so do not send it.
const PATCH = 32, MAX_PATCHES = 4096;
/** A screenshot stays exact. A photograph saved as PNG is far smaller as JPEG. */
const MAX_PNG_BYTES = 1.5 * 1024 * 1024;

const patches = (width: number, height: number) => Math.ceil(width / PATCH) * Math.ceil(height / PATCH);

/** The largest size in the same shape that fits the budget. */
export function fit(width: number, height: number) {
  let scale = 1;
  const size = () => ({ width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) });
  for (let used = patches(width, height); used > MAX_PATCHES; used = patches(size().width, size().height)) {
    scale *= Math.min(0.995, Math.sqrt(MAX_PATCHES / used));
  }
  return size();
}

export const counted = (count: number) => count === 1 ? "1 image" : count + " images";

export const imageBytes = (base64: string) => Uint8Array.from(atob(base64), character => character.charCodeAt(0));

export async function imageDigest(bytes: Uint8Array<ArrayBuffer>) {
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))));
}

class TooLarge extends Error {}
const UNREAD = "An image couldn’t be opened. Tap Send to try again.";

/**
 * Redraw an image upright, within the budget, as PNG or JPEG. Drawing it
 * again also leaves behind where and when a photograph was taken.
 */
async function prepare(file: Blob): Promise<Blob> {
  // WebKit applies the photograph's own orientation here.
  const picture = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  try {
    Object.assign(canvas, fit(picture.width, picture.height));
    const context = canvas.getContext("2d")!;
    const encode = (type: ConnectImageType) => new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => blob?.size && blob.type === type ? resolve(blob) : reject(new Error("Not encoded")), type, 0.85);
    });
    context.drawImage(picture, 0, 0, canvas.width, canvas.height);
    if (file.type === "image/png") {
      const exact = await encode("image/png");
      if (exact.size <= MAX_PNG_BYTES) return exact;
    }
    // JPEG has no transparency. Without a backdrop it would turn black.
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(picture, 0, 0, canvas.width, canvas.height);
    const small = await encode("image/jpeg");
    if (small.size > maxConnectImageBytes) throw new TooLarge();
    return small;
  } finally {
    picture.close();
    // Give the pixels back now. WebKit keeps a canvas's memory otherwise.
    canvas.width = canvas.height = 0;
  }
}

/** The images of one unsent message, in the order they were added. */
export class DraftImages {
  private shots: Shot[] = [];
  private working: Promise<unknown> = Promise.resolve();
  private loading?: Promise<void>;
  private saving: Promise<void> = Promise.resolve();
  /** What the iPhone is still handing over, and what to call it meanwhile. */
  private readonly pasting = new Map<object, string>();
  /** Why something was left out, until the next change. */
  problem = "";
  /** Best-effort surrender of a stage for a removed draft entry. */
  removed?: (id: string) => void;
  /** Redraws whatever shows this draft now. */
  changed = () => {};

  constructor(private store?: ImageStore) {}

  get count() { return this.shots.length; }
  /** Whether the person has put anything here, even if it has not arrived yet. */
  get used() { return !!this.count || !!this.converting; }
  get converting() { return [...this.pasting.values()].at(-1); }
  get waiting() { return !!this.converting || this.shots.some(shot => !shot.stored || !shot.bytes); }
  get list(): readonly Readonly<Shot>[] { return this.shots; }
  /** Every file this draft still needs, including one being read. */
  get ids() { return this.shots.map(({ id }) => id); }
  get stored() { return this.shots.flatMap(({ stored }) => stored ?? []); }

  private update(save = true) {
    if (save) this.store?.save();
    this.changed();
  }

  /** Add files after what is there. Reads them one at a time. */
  add(files: readonly Blob[]) {
    const images = files.filter(({ type }) => type.startsWith("image/"));
    this.append(images, files.length - images.length);
  }

  /** Only an explicit file selection can add a non-image. Never take
   * another clipboard representation as an arbitrary upload. */
  addFiles(files: readonly File[]) {
    this.append(files, 0);
  }

  private append(files: readonly (Blob & { name?: string })[], omitted: number) {
    const taken = files.slice(0, Math.max(0, maxConnectImages - this.shots.length));
    const over = files.length - taken.length;
    this.problem = over ? over + " not added. " + maxConnectImages + " is the most."
      : omitted ? (omitted === 1 ? "That file isn’t an image" : "Some files aren’t images") : "";
    for (const file of taken) {
      const shot: Shot = { id: crypto.randomUUID() };
      this.shots.push(shot);
      const held = () => this.shots.includes(shot);
      this.working = this.working.then(async () => {
        if (!held()) return;
        const photo = file.type.startsWith("image/");
        try {
          if (!photo && (!file.size || file.size > maxConnectImageBytes)) throw new TooLarge();
          const blob = photo ? await prepare(file) : file;
          const bytes = new Uint8Array(await blob.arrayBuffer());
          const meta = { id: shot.id, size: bytes.length, digest: await imageDigest(bytes) };
          const stored: StoredAttachment = photo ? { ...meta, type: blob.type as ConnectImageType }
            : { ...meta, type: "application/octet-stream", name: file.name?.split(/[\\/]/).at(-1)?.trim().slice(0, 160) || "file" };
          if (!held()) return;
          await this.store?.write(shot.id, bytes);
          if (!held()) return;
          Object.assign(shot, { stored, bytes, filed: !!this.store, url: photo ? URL.createObjectURL(blob) : undefined });
        } catch (error) {
          if (!held()) return;
          this.shots.splice(this.shots.indexOf(shot), 1);
          this.problem = photo
            ? error instanceof TooLarge ? "An image is over 5 MB and was left out" : "An image couldn’t be read and was left out"
            : !file.size ? "An empty file was left out" : error instanceof TooLarge
              ? "A file is over 5 MB and was left out" : "A file couldn’t be read and was left out";
        }
        this.update();
      });
    }
    this.update(false);
  }

  /**
   * Add what the iPhone hands over, once it has: a paste no web page can read,
   * or photos the person chooses. Until then the message is not complete, so
   * nothing can send it. An answer in words says why there is nothing.
   */
  async convert(result: Promise<readonly Blob[] | string>, label = "Pasting…") {
    const paste = {};
    this.pasting.set(paste, label);
    this.problem = "";
    this.changed();
    const files = await result;
    // Clearing the draft gives up on it too.
    if (!this.pasting.delete(paste)) return;
    if (typeof files === "string") this.say(files);
    else if (files.length) this.add(files);
    else this.say("Nothing on the clipboard can be pasted here");
  }

  say(problem: string) {
    this.problem = problem;
    this.changed();
  }

  remove(id: string) {
    const at = this.shots.findIndex(shot => shot.id === id);
    if (at < 0) return;
    const [shot] = this.shots.splice(at, 1);
    if (shot!.url) URL.revokeObjectURL(shot!.url);
    this.removed?.(id);
    this.problem = "";
    this.update();
  }

  clear() {
    this.pasting.clear();
    for (const { id, url } of this.shots.splice(0)) {
      if (url) URL.revokeObjectURL(url);
      this.removed?.(id);
    }
    this.problem = "";
    this.update();
  }

  /**
   * Take what an earlier run of the app saved, before anything added since. A
   * composer can hold this draft already. This saves nothing: the other drafts
   * may not be read yet, and saving now would leave them out.
   */
  reopen(images: readonly StoredAttachment[]) {
    const known = new Set(this.ids);
    const before: Shot[] = [];
    for (const stored of images) if (!known.has(stored.id)) {
      known.add(stored.id);
      before.push({ id: stored.id, stored });
    }
    this.shots.unshift(...before);
    this.update(false);
  }

  /** Bring back an unsent message's images. Their files are still here. */
  restore(images: readonly StoredAttachment[]) {
    this.reopen(images);
    this.update();
    void this.load();
  }

  /** Read back what an earlier run of the app saved. Also retries a read that failed. */
  load() {
    return this.loading ??= (async () => {
      if (this.problem === UNREAD) this.problem = "";
      const tried = new Set<Shot>();
      // An unsent message can come back while this waits. Read its images too.
      const next = () => this.shots.find(shot => shot.stored && !shot.bytes && !tried.has(shot));
      for (let shot = next(); shot; shot = next()) {
        tried.add(shot);
        // A locked iPhone refuses to read a file that is still there.
        const bytes = await this.store?.read(shot.id).catch(() => null);
        if (!this.shots.includes(shot)) continue;
        if (bytes === null) this.say(UNREAD);
        else if (bytes?.length === shot.stored!.size) {
          Object.assign(shot, { bytes, filed: true, url: shot.stored!.name ? undefined :
            URL.createObjectURL(new Blob([bytes], { type: shot.stored!.type })) });
          this.update(false);
        } else {
          this.shots.splice(this.shots.indexOf(shot), 1);
          this.problem = shot.stored!.name ? "A file is no longer on this iPhone" : "An image is no longer on this iPhone";
          this.update();
        }
      }
    })().finally(() => { this.loading = undefined; });
  }

  /** Hand a new thread's images to its first reply, and keep them there. */
  keep(store: ImageStore) {
    // Each computer has its own files, and these can come from another's.
    if (this.store) for (const shot of this.shots) if (shot.bytes) shot.filed = false;
    this.store = store;
    return this.saved();
  }

  /**
   * Write every file that is still missing, or fail and keep the bytes here.
   * Sending lets go of the bytes, so only a file can come back after it.
   */
  saved() {
    return this.saving = this.saving.catch(() => {}).then(async () => {
      const missing = this.shots.filter(({ bytes, filed }) => bytes && !filed);
      if (!missing.length) return;
      try {
        for (const shot of missing) {
          // Removing one meanwhile must not skip the next.
          if (!this.shots.includes(shot)) continue;
          await this.store?.write(shot.id, shot.bytes!);
          shot.filed = true;
        }
      } finally { this.update(); }
    });
  }

  /** Show how much of each image has gone, or stop showing it. */
  progress(sent?: readonly number[]) {
    this.shots.forEach((shot, i) => { shot.sent = sent?.[i]; });
    this.changed();
  }
}

/**
 * What a paste holds for a message. WebKit gives one file for each copied
 * item, in order, however many formats that item has.
 */
export function pasted(data: Pick<DataTransfer, "files" | "types" | "getData">) {
  const files = [...data.files];
  let text = data.getData("text/plain");
  // Copying a web image brings its address, and copying a file its name.
  // Neither is something the person wrote.
  if (/^(?:https?|file|data|blob):\S+$/i.test(text.trim()) || files.some(({ name }) => name === text.trim())) text = "";
  return { files, text, unknown: !files.length && !data.types.length };
}

/** Type text at the caret, so Undo takes it back like any other typing. */
export function insertText(field: HTMLTextAreaElement, text: string) {
  field.focus();
  if (document.execCommand?.("insertText", false, text)) return;
  field.setRangeText(text, field.selectionStart, field.selectionEnd, "end");
  field.dispatchEvent(new window.Event("input", { bubbles: true }));
}

const SVG = "http://www.w3.org/2000/svg";
export function icon(viewBox: string, path: string, style = "") {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("aria-hidden", "true");
  if (style) svg.setAttribute("class", style);
  svg.append(document.createElementNS(SVG, "path"));
  svg.firstElementChild!.setAttribute("d", path);
  return svg;
}

/** The count a sent message shows. The pictures stay on the computer. */
export function imageCount(count: number, label = counted(count)) {
  const node = document.createElement("span");
  node.className = "image-count";
  node.append(icon("0 0 16 16", "M2.5 4A1.5 1.5 0 0 1 4 2.5h8A1.5 1.5 0 0 1 13.5 4v8a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 12zM3 11.5l3.2-3.2 2.3 2.3 1.6-1.6 3 3M10.5 5.8v.1"), label);
  return node;
}

/** The button that opens the iPhone's photos. */
export function photosButton() {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "add-photos";
  button.setAttribute("aria-label", "Add photos");
  button.append(icon("0 0 24 24", "M6 4.5h12a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3v-9a3 3 0 0 1 3-3zM10.1 9.8a1.6 1.6 0 1 1-3.2 0 1.6 1.6 0 0 1 3.2 0zM4 17l4.8-4.6 3.6 3.4 2.8-2.6 5 4.6"));
  return button;
}

/** WebKit hands back only user-chosen files. A result from a picker left
 * open on an older screen cannot populate a different thread's draft. */
export function filePicker() {
  const input = document.createElement("input");
  input.type = "file";
  input.hidden = input.multiple = true;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "add-photos add-files";
  button.setAttribute("aria-label", "Attach files");
  button.append(icon("0 0 24 24", "M20 11 11 20a6 6 0 0 1-8.5-8.5L12 2a4 4 0 0 1 5.7 5.7L8.4 17a2 2 0 0 1-2.8-2.8L14 6"));
  button.hidden = true;
  return {
    input, button,
    draw(allowed: boolean, locked: boolean) {
      button.hidden = !allowed;
      button.disabled = !allowed || locked;
    },
    bind(draft: DraftImages, active: () => boolean) {
      button.onclick = () => {
        if (button.disabled || !active()) return;
        input.value = "";
        input.onchange = () => {
          if (active() && !button.disabled && input.files?.length) draft.addFiles([...input.files]);
          input.value = "";
        };
        input.click();
      };
    },
  };
}

export type Strip = { list: HTMLUListElement; note: HTMLElement; field: HTMLTextAreaElement; photos: HTMLButtonElement };

/** Draw one composer's images, and the line that counts them or says what is wrong. */
export function drawImages({ list, note, field, photos }: Strip, images: DraftImages | undefined, locked: boolean, blocked?: string) {
  const shots = images?.list ?? [];
  const known = new Map([...list.children].map(node => [(node as HTMLElement).dataset.id, node as HTMLElement]));
  const next = shots.map((shot, i) => {
    // Keep each node, so focus and a thumbnail survive a change beside them.
    let item = known.get(shot.id);
    if (!item) {
      item = document.createElement("li");
      item.dataset.id = shot.id;
      item.append(document.createElement("img"));
    }
    const label = i + 1 + " of " + shots.length;
    item.className = "shot" + (shot.bytes ? "" : " waiting");
    const name = shot.stored?.name;
    const image = item.querySelector("img");
    const kind = name ? "file " + name + ", " : "image ";
    if (name) {
      image?.remove();
      item.classList.add("shot-file");
      if (!item.querySelector("span")) {
        const file = document.createElement("span");
        file.textContent = name;
        item.prepend(file);
      }
    } else if (image) {
      image.alt = "Image " + label + (shot.bytes ? "" : ", not ready yet");
      if (shot.url && image.getAttribute("src") !== shot.url) image.src = shot.url;
    }
    const sending = shot.sent !== undefined;
    let bar = item.querySelector("progress");
    if (!sending) bar?.remove();
    else {
      if (!bar) item.append(bar = document.createElement("progress"));
      bar.max = 1;
      bar.value = shot.sent!;
      bar.setAttribute("aria-label", "Sending " + kind + label);
    }
    let remove = item.querySelector("button");
    if (locked) remove?.remove();
    else {
      if (!remove) {
        item.append(remove = document.createElement("button"));
        remove.type = "button";
        remove.append(icon("0 0 10 10", "m1 1 8 8M9 1 1 9"));
      }
      remove.setAttribute("aria-label", "Remove " + kind + label);
      remove.onclick = () => {
        images!.remove(shot.id);
        const left = list.querySelectorAll<HTMLElement>(".shot button");
        (left[Math.min(i, left.length - 1)] ?? field).focus();
      };
    }
    return item;
  });
  for (const [id, node] of known) if (!shots.some(shot => shot.id === id)) node.remove();
  next.forEach((node, i) => { if (list.children[i] !== node) list.insertBefore(node, list.children[i] ?? null); });
  list.hidden = !shots.length;
  photos.disabled = locked || !images || !!images.converting;
  const problem = images?.problem ?? "";
  const count = shots.length && images ? images.waiting ? counted(shots.length) : attachmentCount(images.stored) : "";
  const text = blocked || [count, images?.converting ?? problem].filter(Boolean).join(" · ");
  if (note.textContent !== text) note.textContent = text;
  note.className = "shots-note" + (blocked || problem ? " fail" : "");
}

// The thread composer's pure rules. Send availability never depends on
// whether the transcript snapshot is current: a reply carries only its
// thread, client ID, time, text and images.

export interface ComposerFacts {
  // A thread view that has connected at least once and is not denied.
  open: boolean;
  online: boolean;
  // (scopes & 7) === 7 on the current or last connected session.
  replyable: boolean;
  submitting: boolean;
  // A local receipt on this exact owner, backend and thread that its owner has
  // not confirmed as queued.
  pending: boolean;
  text: string;
  /** Images in the draft, and whether one is still being read. */
  images: number;
  reading: boolean;
  /** Why this computer or model cannot take the draft's images. */
  imagesRefused: boolean;
}

export type Blocker = "hidden" | "offline" | "read-only" | "busy" | "pending" | "empty" | "too-long" | "reading" | "images";

export const MAX_REPLY_BYTES = 16384;

export function sendBlocker(facts: ComposerFacts): Blocker | undefined {
  if (!facts.open) return "hidden";
  if (!facts.replyable) return "read-only";
  if (!facts.online) return "offline";
  if (facts.submitting) return "busy";
  if (facts.pending) return "pending";
  if (!facts.text.trim() && !facts.images) return "empty";
  if (new TextEncoder().encode(facts.text).length > MAX_REPLY_BYTES) return "too-long";
  if (facts.reading) return "reading";
  if (facts.images && facts.imagesRefused) return "images";
  return undefined;
}

// Five lines while the keyboard leaves under 600px, otherwise six.
export function composerCap(viewportHeight = window.visualViewport?.height) {
  return viewportHeight !== undefined && viewportHeight < 600 ? 132 : 154;
}

// Fit the field to its text, between one line and the cap. Past the cap it
// scrolls internally. Measuring at height auto drops the field's scroll
// position, so restore it, and follow a caret at the end of the text.
export function grow(editor: HTMLTextAreaElement, cap = composerCap()) {
  const top = editor.scrollTop;
  editor.style.height = "auto";
  const content = editor.scrollHeight;
  editor.style.height = Math.max(44, Math.min(content, cap)) + "px";
  editor.style.overflowY = content > cap ? "auto" : "hidden";
  if (content > cap) editor.scrollTop = editor.selectionEnd === editor.value.length ? content : top;
}

export function pillLabel(arrived: number) {
  if (!arrived) return "Latest";
  return arrived === 1 ? "1 new message" : arrived + " new messages";
}

const SVG = "http://www.w3.org/2000/svg";
const icons = {
  clock: ["M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11", "M8 5v3.2l2 1.3"],
  alert: ["M8 2.5 14 13H2z", "M8 6.5v3", "M8 11.2v.1"],
  check: ["M3 8.5 6.5 12 13 4.5"],
  offline: ["M2 2l12 12", "M5.2 8.2a4 4 0 0 1 2-1", "M2.5 5.6a8 8 0 0 1 3-1.8", "M10.6 4.2a8 8 0 0 1 2.9 1.4", "M8 12.2v.1"],
} as const;
export type Icon = keyof typeof icons;
export type Tone = "warn" | "fail" | "mute" | undefined;

function icon(name: Icon) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  for (const d of icons[name]) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

// One status line: an icon, the text, then its actions.
export function receiptLine(receipt: HTMLElement, tone: Tone, name: Icon, text: string, ...actions: HTMLElement[]) {
  receipt.className = tone ?? "";
  const label = document.createElement("span");
  label.className = "text";
  label.textContent = text;
  receipt.replaceChildren(icon(name), label, ...actions);
}

export const SEND_ARROW = "M8 13V3M3.5 7.5 8 3l4.5 4.5";
export const SEND_ARC = "M8 2a6 6 0 1 0 6 6";

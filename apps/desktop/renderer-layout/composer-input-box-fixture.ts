import type { ComposerMeasurement, ComposerOp } from "./composer-input-box-model";
import "../src/renderer/src/styles/app.css";

declare global {
  interface Window {
    resetComposerInputBox?: () => Promise<ComposerMeasurement>;
    applyComposerOps?: (ops: ComposerOp[]) => Promise<ComposerMeasurement>;
  }
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

function element(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const root = document.getElementById("root")!;
let typed = 0;

function query<T extends HTMLElement = HTMLElement>(selector: string): T | null {
  return root.querySelector<T>(selector);
}

function inputElement(): HTMLElement {
  const input = element("div", "composer-tiptap-input");
  const view = element("div", "");
  const editor = element("div", "tiptap ProseMirror composer-tiptap-input__editor");
  editor.contentEditable = "true";
  editor.append(element("p", "", "first line of the message"));
  view.append(editor);
  input.append(view);
  return input;
}

function reviewElement(): HTMLElement {
  const review = element("fieldset", "composer__review-config");
  review.append(element("legend", "", "Review target"));
  const body = element("div", "composer__review-body");
  body.append(element("p", "composer__review-origin", "Uncommitted changes"));
  const options = element("div", "composer__review-options");
  options.append(element("button", "composer__review-option", "Base branch"));
  body.append(options);
  review.append(body);
  return review;
}

function lastLine(): HTMLElement {
  return query(".composer-tiptap-input__editor > p:last-child")!;
}

/** The shape `renderComposerView` renders inside a thread view. */
async function reset(): Promise<ComposerMeasurement> {
  document.documentElement.dataset.theme = "dark";
  document.documentElement.dataset.density = "comfortable";
  typed = 0;
  root.replaceChildren();
  const view = element("div", "thread-view__primary");
  view.style.cssText = "display:flex;flex-direction:column;width:900px;height:900px";
  const transcript = element("div", "transcript-panel");
  const slot = element("div", "thread-view__composer-slot");
  const form = element("form", "composer");
  const box = element("div", "composer__box");
  const controls = element("fieldset", "composer__pending-controls");
  const wrap = element("div", "composer__input-wrap");
  wrap.append(inputElement());
  controls.append(wrap);
  const footer = element("div", "composer__setup", "Model, access and send");
  box.append(controls, footer);
  form.append(box);
  slot.append(form);
  view.append(transcript, slot);
  root.append(view);
  query<HTMLElement>(".composer-tiptap-input__editor")!.focus();
  await nextFrame();
  return measure();
}

function apply(op: ComposerOp): void {
  const wrap = query(".composer__input-wrap")!;
  switch (op) {
    case "openPicker": {
      const picker = element("div", "composer__autocomplete composer__autocomplete--directories composer__autocomplete--above");
      picker.style.maxHeight = "320px";
      const listbox = element("div", "");
      listbox.setAttribute("role", "listbox");
      listbox.append(element("button", "composer__autocomplete-option", "codex-app-server-protocol"));
      picker.append(listbox);
      wrap.append(picker);
      lastLine().append(" @");
      break;
    }
    case "closePicker":
      query(".composer__autocomplete")!.remove();
      break;
    case "typeText":
      typed += 1;
      lastLine().append(` word${typed}`);
      break;
    case "deleteText": {
      const line = lastLine();
      line.textContent = (line.textContent ?? "").slice(0, -1) || "x";
      break;
    }
    case "insertChip": {
      const chip = element("span", "chip directory-chip composer-tiptap-input__mention", "@codex-app-server-protocol");
      lastLine().append(chip, " ");
      break;
    }
    case "addLine":
      query(".composer-tiptap-input__editor")!.append(element("p", "", "another line"));
      break;
    case "showFolders": {
      const row = element("div", "composer__directory-references");
      const folder = element("span", "composer__directory-reference");
      folder.append(element("span", "composer__directory-reference-label", "codex-app-server-protocol"));
      row.append(folder);
      // `renderComposerView` renders the row after the pending-controls
      // fieldset, between it and the control row.
      query(".composer__box > .composer__pending-controls")!.after(row);
      break;
    }
    case "hideFolders":
      query(".composer__directory-references")!.remove();
      break;
    case "showNote": {
      const note = element("p", "composer__meta", "$skill is hidden on this thread by the default profile.");
      const picker = query(".composer__autocomplete");
      wrap.insertBefore(note, picker);
      break;
    }
    case "hideNote":
      query(".composer__input-wrap > .composer__meta")!.remove();
      break;
    case "enterReview":
      query(".composer__autocomplete")?.remove();
      query(".composer-tiptap-input")!.replaceWith(reviewElement());
      break;
    case "leaveReview": {
      const input = inputElement();
      query(".composer__review-config")!.replaceWith(input);
      break;
    }
    case "editReview": {
      query(".composer__review-origin")!.textContent = `Uncommitted changes ${typed++}`;
      const options = query(".composer__review-options")!;
      if (options.children.length > 1) options.lastElementChild!.remove();
      else options.append(element("button", "composer__review-option", "Commit"));
      break;
    }
  }
}

function box(node: Element | null) {
  if (!node) return null;
  const rect = node.getBoundingClientRect();
  return { rects: node.getClientRects().length, top: rect.top, bottom: rect.bottom, height: rect.height };
}

function measure(): ComposerMeasurement {
  const input = query(".composer-tiptap-input");
  return {
    input: box(input),
    lines: [...root.querySelectorAll(".composer-tiptap-input__editor > p")].map((line) => ({
      ...box(line)!,
      text: line.textContent ?? "",
    })),
    review: box(query(".composer__review-config")),
    folders: query(".composer__directory-references") !== null,
    picker: query(".composer__autocomplete") !== null,
  };
}

window.resetComposerInputBox = reset;
window.applyComposerOps = async (ops) => {
  for (const op of ops) apply(op);
  await nextFrame();
  return measure();
};

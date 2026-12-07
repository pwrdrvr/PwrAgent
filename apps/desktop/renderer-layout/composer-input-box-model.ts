import fc from "fast-check";

/**
 * The thread composer's input in real layout, through the frames that change
 * the rows around it. Its promise: while the draft is shown, the input keeps
 * its own box, at least its one-line floor, with every line of the draft
 * painted inside it. While Review stands in for the input, the review panel
 * has a box.
 *
 * The fixture builds the box the way `renderComposerView` does: the input
 * wrap inside the `composer__pending-controls` fieldset, the `@` picker and
 * the hidden-skill note inside the wrap, then the Referenced folders row and
 * the control row after the fieldset. Each step applies its operations in one
 * frame, as one React commit would.
 */
export type ComposerOp =
  | "openPicker"
  | "closePicker"
  | "typeText"
  | "deleteText"
  | "insertChip"
  | "addLine"
  | "showFolders"
  | "hideFolders"
  | "showNote"
  | "hideNote"
  | "enterReview"
  | "leaveReview"
  | "editReview";

export const COMPOSER_OPS: readonly ComposerOp[] = [
  "openPicker",
  "closePicker",
  "typeText",
  "deleteText",
  "insertChip",
  "addLine",
  "showFolders",
  "hideFolders",
  "showNote",
  "hideNote",
  "enterReview",
  "leaveReview",
  "editReview",
];

export type ComposerModel = {
  picker: boolean;
  folders: boolean;
  note: boolean;
  review: boolean;
  lines: number;
};

/** Four lines stay under the input's 280px cap, so every line is in view. */
const MAX_LINES = 4;

export function initialComposerModel(): ComposerModel {
  return { picker: false, folders: false, note: false, review: false, lines: 1 };
}

/**
 * The next model, or undefined when the composer cannot produce `op` here:
 * the picker and draft edits belong to the input, and Review replaces it.
 */
export function stepComposerModel(model: ComposerModel, op: ComposerOp): ComposerModel | undefined {
  switch (op) {
    case "openPicker":
      return model.review || model.picker ? undefined : { ...model, picker: true };
    case "closePicker":
      return model.picker ? { ...model, picker: false } : undefined;
    case "typeText":
    case "deleteText":
    case "insertChip":
      return model.review ? undefined : model;
    case "addLine":
      return model.review || model.lines >= MAX_LINES ? undefined : { ...model, lines: model.lines + 1 };
    case "showFolders":
      return model.folders ? undefined : { ...model, folders: true };
    case "hideFolders":
      return model.folders ? { ...model, folders: false } : undefined;
    case "showNote":
      return model.note ? undefined : { ...model, note: true };
    case "hideNote":
      return model.note ? { ...model, note: false } : undefined;
    case "enterReview":
      return model.review ? undefined : { ...model, review: true, picker: false };
    case "leaveReview":
      // The fixture mounts a fresh one-line draft, as the input returns
      // after the `/review` draft is sent or cleared.
      return model.review ? { ...model, review: false, lines: 1 } : undefined;
    case "editReview":
      return model.review ? model : undefined;
  }
}

type Box = { rects: number; top: number; bottom: number; height: number };

export type ComposerMeasurement = {
  input: Box | null;
  lines: Array<Box & { text: string }>;
  review: Box | null;
  folders: boolean;
  picker: boolean;
};

/** One-line floor of `.composer-tiptap-input`, less subpixel rounding. */
const INPUT_FLOOR = 47.5;

export function composerInputViolations(
  model: ComposerModel,
  measured: ComposerMeasurement,
): string[] {
  const violations: string[] = [];
  if (measured.folders !== model.folders) violations.push(`folders row shown=${measured.folders}`);
  if (measured.picker !== model.picker) violations.push(`picker shown=${measured.picker}`);
  if (model.review) {
    if (!measured.review || measured.review.rects === 0 || measured.review.height <= 0) {
      violations.push(`review panel has no box: ${JSON.stringify(measured.review)}`);
    }
    return violations;
  }
  const input = measured.input;
  if (!input || input.rects === 0) {
    violations.push(`input has no box: ${JSON.stringify(input)}`);
    return violations;
  }
  if (input.height < INPUT_FLOOR) violations.push(`input is ${input.height}px tall`);
  if (measured.lines.length !== model.lines) {
    violations.push(`${measured.lines.length} lines rendered, expected ${model.lines}`);
  }
  for (const [index, line] of measured.lines.entries()) {
    if (line.rects === 0 || line.height <= 0) {
      violations.push(`line ${index} has no box`);
    } else if (line.top < input.top - 0.5 || line.bottom > input.bottom + 0.5) {
      violations.push(`line ${index} at ${line.top}-${line.bottom} outside input ${input.top}-${input.bottom}`);
    }
  }
  return violations;
}

export type ComposerScenario = ComposerOp[][];

export const composerScenario: fc.Arbitrary<ComposerScenario> = fc.array(
  fc.subarray([...COMPOSER_OPS], { minLength: 1 }),
  { minLength: 1, maxLength: 12, size: "max" },
);

export const regressionScenarios: Array<{ name: string; scenario: ComposerScenario }> = [
  // The report: picking a project other than the thread's own from `@`. In
  // one commit the picker closes, the chip lands in the draft and the
  // Referenced folders row appears. While that row was rendered in the
  // fieldset around the size-container wrap, Chromium gave the editor no box,
  // and the composer showed only the folder row.
  {
    name: "picking another project from @",
    scenario: [["addLine"], ["openPicker"], ["closePicker", "insertChip", "showFolders"]],
  },
  // Found by the generated search: the same loss in the review panel, which
  // needs the size container, when the folders row arrives in the frame the
  // panel's contents change.
  {
    name: "folders row arriving while the review panel changes",
    scenario: [["enterReview"], ["showFolders", "editReview"]],
  },
];

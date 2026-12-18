import type { JSONContent } from "@tiptap/react";
import type { AppServerSkillSummary } from "@pwragent/shared/contracts/normalized-app-server";

/**
 * A zero-width mention token anchored at a plain-draft character offset.
 * Despite the name (which predates the other kinds), the token array
 * carries ALL mention kinds the composer supports:
 *   - skills (default, `kind` absent): `name`/`path` describe a skill;
 *     serializes to `[$name](path)` markdown.
 *   - directory references (`kind: "directory"`): `name` is the tracked
 *     directory's label and `path` its absolute path; serializes to
 *     `[@label](~/path)` markdown in the outgoing text.
 *   - file references (`kind: "file"`): `name` is the file's basename and
 *     `path` its absolute file path; serializes to the same
 *     `[@label](~/path)` markdown as directory references.
 *   - thread references (`kind: "thread"`): `name` is the resolved thread
 *     title and `path` its canonical `pwragent://thread/...` URL; serializes
 *     to the same Markdown link the transcript recognizes as a thread chip.
 *   - pull-request references (`kind: "pull-request"`): `name` is the
 *     `owner/repo#123` label and `path` the repository-scoped PR URL; serializes to the
 *     Markdown link the transcript hydrates into its live PR chip.
 *   - instance references (`kind: "instance"`): `name` is the machine/profile
 *     label and `path` its `pwragent://instance/...` URL.
 */
export type ComposerSkillToken = AppServerSkillSummary & {
  id: string;
  index: number;
  kind?: "directory" | "file" | "instance" | "pull-request" | "thread";
  /**
   * Pull-request chips only: the `pr-chip--*` modifiers the sidebar chip would
   * render for this PR, resolved when the token was minted. The composer draws
   * its chips through Tiptap DOM specs, which cannot mount `PrChip`, so the
   * status has to travel with the token or the chip renders permanently gray.
   * Absent only on a chip restored from an editor document saved before chips
   * carried their status; those keep rendering the gray "unknown" dot.
   */
  prChipModifiers?: string[];
  /**
   * Skill chips only: draw `origin.label` inside the chip. Set when the chip
   * was minted and the catalog held another skill of the same name, which is
   * the only time `$release` alone cannot say which file it runs. `origin`
   * itself rides on every skill chip that has one, for the hover card.
   */
  showOrigin?: boolean;
  /** Derived for display from the thread's skill profile. */
  hiddenByProfile?: boolean;
};

/**
 * The provider command a draft starts with, such as Claude's `/code-review`.
 * The editor draws `text` as a chip, but it stays ordinary draft text: Claude
 * reads a command from the start of the prompt, and every slash-command check
 * in the composer reads the draft.
 */
export type ComposerCommandChip = {
  /** The leading `/name` exactly as the draft spells it. */
  text: string;
  tooltip?: string;
};

export type ComposerInputChangeMetadata = {
  editorDocument?: JSONContent;
};

export type ComposerReferenceSigil = "#" | "@";

/** Positions in the live editor document. */
export type ComposerReferenceTrigger = {
  start: number;
  end: number;
  query: string;
};

export type ComposerInputHandle = {
  appendPlainText: (text: string, options?: { focusEnd?: boolean }) => boolean;
  /**
   * Adds a Markdown quote (`> ` lines) after the draft with an empty line
   * below it, and focuses that line. The existing draft is kept as written.
   */
  appendQuote: (quote: string) => boolean;
  deleteSelection: () => void;
  focus: (options?: { synchronous?: boolean }) => void;
  getEmojiTrigger: () => ComposerReferenceTrigger | undefined;
  getReferenceTriggers: () => Partial<Record<ComposerReferenceSigil, ComposerReferenceTrigger>>;
  insertMentionToken: (token: ComposerSkillToken) => boolean;
  /** True when the caret is collapsed at the start of the document, regardless of Markdown block/mark prefixes. */
  readonly isSelectionAtStart?: boolean;
  replaceEmojiTrigger: (emoji: string) => void;
  replaceReference: (sigil: ComposerReferenceSigil, tokens: ComposerSkillToken[]) => void;
  readonly selectionEnd: number;
  readonly selectionStart: number;
  readonly skillTokenCount: number;
  readonly value: string;
  setSelectionRange: (start: number, end: number) => void;
};

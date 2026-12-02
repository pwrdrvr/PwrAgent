import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Every BEM modifier the renderer puts in a class string has a stylesheet
 * selector, unless it is a listed hook.
 *
 * A modifier names a variant, so one that no rule selects is either a missed
 * style or a dead class. The Remove connection confirm in Plugins settings
 * carried `settings-profile-row__button--danger`, which nothing styled, so its
 * destructive action drew as a plain ghost button beside Cancel.
 *
 * The scan parses every non-test renderer module with the TypeScript parser
 * and splits each string literal and each static part of a template literal
 * on whitespace, so comments never count. A token that runs into `${` is a
 * prefix (`review-todo__priority--p${priority}`, or `pr-chip--${state}`) and
 * passes when some class starts with it, so a prefix proves only that one
 * value of the family is styled. A token that follows `}` without a space is
 * the tail of an interpolation and is skipped. Selectors come from every
 * `.css` file under the renderer source; test helpers under `src/test/` are
 * not scanned.
 *
 * Only modifiers are checked. Unstyled block and element classes are often
 * deliberate test or layout hooks and stay out of scope.
 */

const RENDERER_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const MODIFIER = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:__[a-z0-9]+(?:-[a-z0-9]+)*)?--[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The static start of a fully dynamic modifier: `block--` in `block--${tone}`. */
const MODIFIER_STEM = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:__[a-z0-9]+(?:-[a-z0-9]+)*)?--$/;

/**
 * Modifiers that are applied without a selector on purpose. Each entry says
 * who reads it. An entry that gains a selector or leaves the source fails the
 * test, so the list cannot go stale. An entry ending in `--` is the stem of a
 * dynamic family and goes stale once any class in that family is styled.
 */
const UNSTYLED_MODIFIER_HOOKS: ReadonlyMap<string, string> = new Map([
  ["app-update-banner--progress", "update-check e2e spec and banner unit test locate the progress state"],
  ["composer__queued--env-action-exited", "an exited run stays quiet on purpose; every run carries one status modifier"],
  ["pr-chip--checks-running", "lib/status-pulse.ts pulses the dot from JS; status-pulse.test forbids a CSS animation"],
  ["pr-chip--rollup", "renderer-layout oracles tell the rollup chip from numbered PR chips"],
  ["pr-chip--unknown", "PR link and composer tests tell a fallback chip from a resolved one"],
  ["queued-preview__code--block", "block code renders inline in the one-line preview; the queued-preview test reads it"],
  ["rail-chip__dot--blink", "lib/status-pulse.ts pulses the dot from JS; status-pulse.test forbids a CSS animation"],
  ["star-map__anchor--overview", "star-map cluster chrome test checks the overview anchor"],
  ["status-dot--blink", "lib/status-pulse.ts pulses the dot from JS; status-pulse.test forbids a CSS animation"],
  ["thread-header--placeholder", "thread-view test and e2e specs exclude the placeholder header"],
  ["thread-markdown--", "known gap: the summary variant is unstyled; to-do card thread-markdown-summary-variant decides"],
  ["thread-row__chip--binding", "thread-row chip tests find the binding chip"],
  ["thread-view--launchpad", "launchpad composer bounds e2e spec scopes to the launchpad view"],
  ["thread-view--pending", "app-shell test waits for the pending view"],
  ["transcript-message--delivery", "transcript tests find the combined delivery card"],
  ["transcript-message--pr-automation", "transcript tests find the PR automation message"],
  ["transcript-message--table", "markdown findings table e2e spec and transcript tests find table messages"],
]);

type ModifierUse = { token: string; prefix: boolean; file: string };

function walk(dir: string, accept: (file: string) => boolean, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    // `src/test/` holds test helpers and fixtures, not shipped markup.
    if (dir === RENDERER_SRC && entry.name === "test") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, accept, out);
    else if (accept(full)) out.push(full);
  }
  return out;
}

function isSourceModule(file: string): boolean {
  return /\.tsx?$/.test(file) && !/\.d\.ts$/.test(file) && !/\.(test|spec)\.tsx?$/.test(file);
}

/**
 * Splits one static string part into class-like tokens. `opensInto` is true
 * when an interpolation follows the text; `closesFrom` when one precedes it.
 */
function tokensOf(
  text: string,
  file: string,
  closesFrom: boolean,
  opensInto: boolean,
  out: ModifierUse[],
): void {
  const parts = text.split(/\s+/);
  parts.forEach((token, index) => {
    if (token === "") return;
    if (index === 0 && closesFrom) return;
    const prefix = opensInto && index === parts.length - 1;
    if (MODIFIER.test(token) || (prefix && MODIFIER_STEM.test(token))) {
      out.push({ token, prefix, file });
    }
  });
}

function collectModifierUses(): ModifierUse[] {
  const uses: ModifierUse[] = [];
  for (const file of walk(RENDERER_SRC, isSourceModule)) {
    const relative = path.relative(RENDERER_SRC, file);
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      false,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        tokensOf(node.text, relative, false, false, uses);
      } else if (ts.isTemplateHead(node)) {
        tokensOf(node.text, relative, false, true, uses);
      } else if (ts.isTemplateMiddle(node)) {
        tokensOf(node.text, relative, true, true, uses);
      } else if (ts.isTemplateTail(node)) {
        tokensOf(node.text, relative, true, false, uses);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return uses;
}

function collectSelectorClasses(): Set<string> {
  const classes = new Set<string>();
  for (const file of walk(RENDERER_SRC, (candidate) => candidate.endsWith(".css"))) {
    const css = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of css.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) classes.add(match[1]);
  }
  return classes;
}

function isStyled(use: ModifierUse, classes: ReadonlySet<string>): boolean {
  if (classes.has(use.token)) return true;
  if (!use.prefix) return false;
  for (const name of classes) {
    if (name.startsWith(use.token)) return true;
  }
  return false;
}

describe("BEM modifier selectors", () => {
  const uses = collectModifierUses();
  const classes = collectSelectorClasses();

  it("finds class strings and selectors to compare", () => {
    expect(uses.length).toBeGreaterThan(500);
    expect(classes.size).toBeGreaterThan(2000);
  });

  it("styles every modifier the renderer applies, except listed hooks", () => {
    const unstyled = new Map<string, Set<string>>();
    for (const use of uses) {
      if (isStyled(use, classes) || UNSTYLED_MODIFIER_HOOKS.has(use.token)) continue;
      const files = unstyled.get(use.token) ?? new Set<string>();
      files.add(use.file);
      unstyled.set(use.token, files);
    }
    const report = [...unstyled]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([token, files]) => `${token} (${[...files].sort().join(", ")})`);
    expect(report).toEqual([]);
  });

  it("keeps every listed hook applied and unstyled", () => {
    const applied = new Set(uses.map((use) => use.token));
    const stale = [...UNSTYLED_MODIFIER_HOOKS.keys()].filter(
      (token) =>
        !applied.has(token)
        || isStyled({ token, prefix: token.endsWith("--"), file: "" }, classes),
    );
    expect(stale).toEqual([]);
  });
});

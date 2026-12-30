#!/usr/bin/env node
/**
 * Builds the Settings search index from the settings panes' own JSX.
 *
 * Every `SettingsField`, `ToggleField`, `SegmentedField`, standalone
 * `SettingsSwitch` and `SettingsSection` already names itself with a label or
 * title. This reads those names straight from the source, works out which
 * page of Settings renders each one, and writes
 * `src/renderer/src/features/settings/settings-search-index.generated.ts`.
 * Nobody keeps a list by hand, so a renamed field cannot leave a stale entry
 * behind: `settings-search-index.test.ts` rebuilds the index and fails when
 * the checked-in file differs.
 *
 * Where a field lives is derived from the JSX around it:
 * - the section: the nearest enclosing `SettingsSection` (`sectionId`, else
 *   `title`, slugged the way `SettingsSection` slugs it at runtime);
 * - the Settings section: `SettingsSectionBody`'s `props.section === "…"`
 *   branches in SettingsScreen.tsx, followed down the component tree;
 * - the page: in a pane that takes the route's sub as `focus`, the nearest
 *   `focus === "…"` branch (`focus` alone means every agent page);
 * - a component's place: every place a pane renders it, so a component two
 *   panes share is indexed under both.
 *
 * A field can add words to match with `searchKeywords={["…"]}`, and say
 * what has to exist before it shows with `searchRequires="…"`; both are read
 * here from the field's own props. See apps/desktop/docs/settings-search.md.
 *
 * Usage: node scripts/settings-search-index.mjs [--check]
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RENDERER_ROOT = path.join(DESKTOP_ROOT, "src/renderer/src");
export const SETTINGS_SEARCH_INDEX_PATH = path.join(
  RENDERER_ROOT,
  "features/settings/settings-search-index.generated.ts",
);

const SCREEN_FILE = "features/settings/SettingsScreen.tsx";
/** Declares the `SettingsSection` union, which the screen and palette share. */
const SECTIONS_FILE = "features/settings/settings-nav.ts";
const SECTION_BODY = "SettingsSectionBody";
const SCAN_DIRS = [
  { dir: "features/settings", skip: new Set(["__tests__", "guided-setup"]) },
  { dir: "features/saved-prompts", skip: new Set(["__tests__"]) },
];

/** Tags that name one setting, and the prop that holds the name. */
const FIELD_TAGS = new Map([
  ["SettingsField", "label"],
  ["ToggleField", "label"],
  ["SegmentedField", "label"],
  ["SettingsSwitch", "label"],
]);
/** Tags that name a card of settings. */
const SECTION_TAGS = new Map([
  ["SettingsSection", "title"],
  ["SettingsSectionGroup", "title"],
]);

/**
 * Components whose settings search does not index, with their whole subtree,
 * and why. Each is a place no route opens on its own.
 */
export const UNSEARCHED_COMPONENTS = {
  JoinComputer: "The address and code are transient steps opened from the Connect card.",
  ConnectGatewaySetup: "The Connect card opens this guided dialog. No route opens a setup step.",
  DomainChoice: "Cloudflare shows the domain picker only during account discovery.",
  DirectConnectionsSettings: "Shown only where Dormer is installed, which search does not know.",
  EnvironmentEditor: "Edits one environment; it opens from that environment's row, not from a route.",
  LocalCommandFields: "Only shown when adding or editing a local command. Search targets the managed connections section.",
  ScriptFields: "Part of the environment editor above.",
};

/**
 * Components that name a setting from data, and why that one is left out.
 * Their literal labels are still indexed.
 */
export const DATA_NAMED_COMPONENTS = {
  AcpAgentSection: "One card per agent, named from the agent catalog.",
  AgentPresetFields: "One switch per connection or tool, named from the catalog.",
  ApiKeysScreen: "One card per credential kind, named from its metadata.",
  ArchivedThreadsSettings: "Groups are named after projects.",
  AutoCompactionSettings: "One row per model, named from the model catalog.",
  EnterpriseServerRow: "Named after the configured host.",
  EnvironmentList: "The selected project names its card.",
  GhToolSection: "Cards and rows are named after the forge product they set up.",
  GitHubCliSetup: "Install or Upgrade, by what is installed.",
  GitSettings: "Tool-group rows are named from the forge tool catalog.",
  GithubEnterpriseHostsSettings: "One row per configured host.",
  KeyboardSettings: "Shortcut groups are named from the keyboard action catalog.",
  ManagedMcpConnectionRow: "Per-connection switches are named after the connection.",
  NetworkSettings: "One URL row per proxy variable, named from the proxy-variable catalog.",
  OutpostModelProxiesSettings: "Access switches are named after enrolled Outposts.",
  ProviderOutposts: "One sharing switch per enrolled Outpost.",
  ProviderEnvironmentSettings: "One vault picker per environment row, named after the variable.",
  ProviderModelDefaultField: "One row per backend, named from the backend list.",
  PwrAgentProfileCard: "Each profile's switch is named after the profile.",
  SavedPromptsSettings: "Groups are named after projects.",
};

const SLUG = (value) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const isComponentName = (name) => /^[A-Z]/.test(name);
const DESCRIPTION_LIMIT = 280;

function listSourceFiles() {
  const files = [];
  const walk = (relDir, skip) => {
    for (const entry of fs.readdirSync(path.join(RENDERER_ROOT, relDir), { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel, skip);
      else if (/\.(tsx|ts)$/.test(entry.name) && !entry.name.endsWith(".generated.ts")) files.push(rel);
    }
  };
  for (const { dir, skip } of SCAN_DIRS) walk(dir, skip);
  return files.sort();
}

function parse(rel, text) {
  return ts.createSourceFile(
    rel,
    text,
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function unwrap(expression) {
  let current = expression;
  while (
    current
    && (ts.isParenthesizedExpression(current)
      || ts.isAsExpression(current)
      || ts.isSatisfiesExpression(current)
      || ts.isNonNullExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function functionOf(initializer) {
  const value = unwrap(initializer);
  if (!value) return undefined;
  if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return value;
  // memo(function X() {}), forwardRef((props, ref) => …)
  if (ts.isCallExpression(value)) {
    const first = value.arguments[0] ? unwrap(value.arguments[0]) : undefined;
    if (first && (ts.isArrowFunction(first) || ts.isFunctionExpression(first))) return first;
  }
  return undefined;
}

function containsJsx(node) {
  let found = false;
  const visit = (child) => {
    if (found) return;
    if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child) || ts.isJsxFragment(child)) {
      found = true;
      return;
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

function tagName(opening) {
  return opening.tagName.getText();
}

function attribute(opening, name) {
  return opening.attributes.properties.find(
    (property) => ts.isJsxAttribute(property) && property.name.getText() === name,
  );
}

/** The attribute's value as an expression; a bare string literal is its own. */
function attributeExpression(opening, name) {
  const attr = attribute(opening, name);
  if (!attr?.initializer) return undefined;
  if (ts.isStringLiteral(attr.initializer)) return attr.initializer;
  if (ts.isJsxExpression(attr.initializer)) return attr.initializer.expression;
  return undefined;
}

export function buildSettingsSearchIndex() {
  const files = listSourceFiles().map((rel) => ({
    rel,
    source: parse(rel, fs.readFileSync(path.join(RENDERER_ROOT, rel), "utf8")),
  }));
  const problems = [];

  // Module-level string constants, so `sectionId={PLUGINS_CODEX_MCP_SECTION_ID}`
  // and `focus === API_KEYS_FOCUS` resolve. A name two files bind to
  // different strings resolves to nothing rather than to the wrong one.
  const constants = new Map();
  for (const { source } of files) {
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        const value = unwrap(declaration.initializer);
        if (!ts.isIdentifier(declaration.name) || !value) continue;
        if (!ts.isStringLiteral(value) && !ts.isNoSubstitutionTemplateLiteral(value)) continue;
        const name = declaration.name.text;
        constants.set(name, constants.has(name) && constants.get(name) !== value.text ? null : value.text);
      }
    }
  }
  const literalOf = (expression) => {
    const value = unwrap(expression);
    if (!value) return undefined;
    if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) return value.text;
    if (ts.isIdentifier(value)) return constants.get(value.text) ?? undefined;
    return undefined;
  };
  /** Every string an expression can be: a literal, or both arms of a `?:`. */
  const literalsOf = (expression) => {
    const value = unwrap(expression);
    if (value && ts.isConditionalExpression(value)) {
      const whenTrue = literalOf(value.whenTrue);
      const whenFalse = literalOf(value.whenFalse);
      return whenTrue !== undefined && whenFalse !== undefined ? [whenTrue, whenFalse] : undefined;
    }
    const single = literalOf(value);
    return single === undefined ? undefined : [single];
  };

  // Function components, by `file#Name`. A JSX tag resolves to the
  // component of that name in its own file first, else to the only one.
  const components = new Map();
  const componentsByName = new Map();
  for (const { rel, source } of files) {
    for (const statement of source.statements) {
      const add = (name, fn) => {
        if (!isComponentName(name) || !fn.body) return;
        const component = { id: `${rel}#${name}`, name, rel, fn };
        components.set(component.id, component);
        componentsByName.set(name, [...(componentsByName.get(name) ?? []), component]);
      };
      if (ts.isFunctionDeclaration(statement) && statement.name) {
        add(statement.name.text, statement);
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          const fn = functionOf(declaration.initializer);
          if (ts.isIdentifier(declaration.name) && fn) add(declaration.name.text, fn);
        }
      }
    }
  }

  // The section ids, from the `SettingsSection` union.
  const sections = files.find((file) => file.rel === SECTIONS_FILE)?.source;
  const sectionIds = [];
  sections?.forEachChild((node) => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === "SettingsSection" && ts.isUnionTypeNode(node.type)) {
      for (const member of node.type.types) {
        if (ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal)) sectionIds.push(member.literal.text);
      }
    }
  });
  if (sectionIds.length === 0) problems.push(`No SettingsSection union found in ${SECTIONS_FILE}.`);
  const resolve = (tag, fromRel) => {
    const candidates = componentsByName.get(tag) ?? [];
    return candidates.find((candidate) => candidate.rel === fromRel)
      ?? (candidates.length === 1 ? candidates[0] : undefined);
  };
  const sectionBody = resolve(SECTION_BODY, SCREEN_FILE);
  if (!sectionBody) problems.push(`No ${SECTION_BODY} found in ${SCREEN_FILE}.`);

  // Panes whose `focus` prop is the route's sub: SettingsSectionBody passes
  // them `focus={…props.sub…}`. In those panes, `focus` picks the page.
  const pageComponents = new Set();
  if (sectionBody) {
    const visit = (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const focus = attributeExpression(node, "focus");
        const pane = focus && /\bprops\.sub\b/.test(focus.getText()) ? resolve(tagName(node), SCREEN_FILE) : undefined;
        if (pane) pageComponents.add(pane.id);
      }
      ts.forEachChild(node, visit);
    };
    visit(sectionBody.fn.body);
  }

  // Wrappers: a component that hands its own `label` prop to a field tag is a
  // field tag too, named at each place it is used (SecretField, TextField…).
  const fieldTags = new Map(FIELD_TAGS);
  const firstParam = (fn) => fn.parameters[0]?.name;
  const isOwnProp = (component, expression, prop) => {
    const value = unwrap(expression);
    const param = firstParam(component.fn);
    if (!value || !param) return false;
    if (ts.isIdentifier(param) && ts.isPropertyAccessExpression(value)) {
      return value.expression.getText() === param.text && value.name.text === prop;
    }
    if (ts.isObjectBindingPattern(param) && ts.isIdentifier(value)) {
      return value.text === prop && param.elements.some((element) => element.name.getText() === prop);
    }
    return false;
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const component of components.values()) {
      if (fieldTags.has(component.name)) continue;
      let wraps = false;
      const visit = (node) => {
        if (wraps) return;
        if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && fieldTags.has(tagName(node))) {
          if (isOwnProp(component, attributeExpression(node, fieldTags.get(tagName(node))), "label")) wraps = true;
        }
        ts.forEachChild(node, visit);
      };
      visit(component.fn.body);
      if (wraps) {
        fieldTags.set(component.name, "label");
        changed = true;
      }
    }
  }

  // Section wrappers, the same way: a component that hands its own `title`
  // to a section tag is titled at each place it is used (ApplicationSection).
  const sectionTags = new Map([...SECTION_TAGS].map(([tag, prop]) => [tag, { prop, base: tag }]));
  for (const component of components.values()) {
    if (sectionTags.has(component.name)) continue;
    const visit = (node) => {
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && SECTION_TAGS.has(tagName(node))) {
        if (isOwnProp(component, attributeExpression(node, SECTION_TAGS.get(tagName(node))), "title")) {
          sectionTags.set(component.name, { prop: "title", base: tagName(node), wrapper: component.id });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(component.fn.body);
  }

  // Walk each component, carrying where in the pane each node sits.
  const nodesByComponent = new Map();
  const dataNamedUsed = new Set();
  const renderedInDialogs = new Set();
  const edges = [];
  for (const component of components.values()) {
    const nodes = [];
    nodesByComponent.set(component.id, nodes);
    const isSectionBody = component === sectionBody;
    const isPagePane = pageComponents.has(component.id);
    const param = firstParam(component.fn);
    const focusTexts = new Set(isPagePane ? ["props.focus", "focus"] : []);
    if (isPagePane && param && ts.isIdentifier(param)) focusTexts.add(`${param.text}.focus`);
    const isFocus = (expression) => focusTexts.has(unwrap(expression)?.getText() ?? "");
    const isSectionProp = (expression) => isSectionBody && unwrap(expression)?.getText() === "props.section";
    // An agent card that renders for one agent only says so with its registry
    // id (`entry.registryId === "kimi"`) or harness (`props.harness === "codex"`):
    // that is the agent's page, not every agent's.
    const isRegistryId = (expression) => /(^|\.)(registryId|harness)$/.test(unwrap(expression)?.getText() ?? "");

    // Local constants a condition may name (`hasAntigravitySetup`), so the
    // condition is read through to what they hold.
    const localValues = new Map();
    const collectValues = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        localValues.set(node.name.text, node.initializer);
      }
      ts.forEachChild(node, collectValues);
    };
    ts.forEachChild(component.fn.body, collectValues);
    const analyzing = new Set();

    /** What a condition says about the branch it guards, true and false. */
    const analyze = (condition) => {
      const value = unwrap(condition);
      if (!value) return [{}, {}];
      if (ts.isIdentifier(value) && localValues.has(value.text) && !analyzing.has(value.text)) {
        analyzing.add(value.text);
        const result = analyze(localValues.get(value.text));
        analyzing.delete(value.text);
        return result;
      }
      if (ts.isPrefixUnaryExpression(value) && value.operator === ts.SyntaxKind.ExclamationToken) {
        const [whenTrue, whenFalse] = analyze(value.operand);
        return [whenFalse, whenTrue];
      }
      if (isFocus(value)) return [{ page: "*" }, { page: "" }];
      if (ts.isBinaryExpression(value)) {
        const operator = value.operatorToken.kind;
        if (operator === ts.SyntaxKind.EqualsEqualsEqualsToken || operator === ts.SyntaxKind.EqualsEqualsToken) {
          const [subject, other] = isFocus(value.left) || isSectionProp(value.left) || isRegistryId(value.left)
            ? [value.left, value.right]
            : [value.right, value.left];
          const literal = literalOf(other);
          if (literal !== undefined && (isFocus(subject) || isRegistryId(subject))) return [{ page: literal }, {}];
          if (literal !== undefined && isSectionProp(subject)) return [{ route: literal }, {}];
          if (isFocus(subject) && unwrap(other)?.getText() === "undefined") return [{ page: "" }, {}];
          return [{}, {}];
        }
        if (operator === ts.SyntaxKind.AmpersandAmpersandToken) {
          const [left] = analyze(value.left);
          const [right] = analyze(value.right);
          return [{ ...left, ...right }, {}];
        }
        if (operator === ts.SyntaxKind.BarBarToken) {
          // `focus === "codex" || focus === "codex-skill-profiles"`: the first
          // page the branch serves is where a search lands.
          const [left] = analyze(value.left);
          const [right] = analyze(value.right);
          return [left.page !== undefined || left.route !== undefined ? left : right, {}];
        }
      }
      return [{}, {}];
    };

    // Locals that hold JSX are walked where they are used, so
    // `const codexSection = (…)` lands on the page that renders it.
    const locals = new Map();
    const collectLocals = (node) => {
      if (node !== component.fn && (ts.isFunctionDeclaration(node)) && node.name && containsJsx(node)) {
        locals.set(node.name.text, node.body);
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && containsJsx(node.initializer)) {
        locals.set(node.name.text, node.initializer);
      }
      ts.forEachChild(node, collectLocals);
    };
    ts.forEachChild(component.fn.body, collectLocals);
    const localInitializers = new Set(locals.values());
    const visitedLocals = new Set();
    const activeLocals = new Set();

    const emitField = (opening, labelProp, context) => {
      const tag = tagName(opening);
      if (tag === "SettingsSwitch" && context.inControl) return;
      const labelExpression = attributeExpression(opening, labelProp);
      if (!labelExpression) return;
      if (isOwnProp(component, labelExpression, "label")) return;
      const labels = literalsOf(labelExpression);
      if (!labels) {
        if (component.name in DATA_NAMED_COMPONENTS) {
          dataNamedUsed.add(component.name);
        } else {
          problems.push(
            `${component.rel}: ${component.name} names a ${tag} with ${labelExpression.getText().replace(/\s+/g, " ").slice(0, 80)}.`
            + " Give it a literal label, or add the component to DATA_NAMED_COMPONENTS with the reason.",
          );
        }
        return;
      }
      const description = [attributeExpression(opening, "sub"), attributeExpression(opening, "help")]
        .map(literalOf)
        .filter(Boolean)
        .join(" ");
      for (const label of labels) {
        nodes.push({
          kind: "field",
          label,
          context,
          description: description || undefined,
          keywords: keywordsOf(opening),
          requires: literalOf(attributeExpression(opening, "searchRequires")) ?? context.requires,
        });
      }
    };
    const keywordsOf = (opening) => {
      const value = unwrap(attributeExpression(opening, "searchKeywords"));
      if (!value || !ts.isArrayLiteralExpression(value)) return undefined;
      const words = value.elements.map(literalOf).filter((word) => word !== undefined);
      return words.length > 0 ? words : undefined;
    };

    const walk = (node, context) => {
      if (localInitializers.has(node) && !activeLocals.has(node)) return;

      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
        const opening = ts.isJsxElement(node) ? node.openingElement : node;
        const tag = tagName(opening);
        // A dialog's settings open from a control, never from a route.
        const role = literalOf(attributeExpression(opening, "role"));
        if (role === "dialog" || role === "alertdialog" || attribute(opening, "aria-modal")) {
          // Its locals render in the dialog too, so they are not walked later.
          const skip = (inside) => {
            if (ts.isIdentifier(inside) && locals.has(inside.text)) visitedLocals.add(locals.get(inside.text));
            if (ts.isJsxOpeningElement(inside) || ts.isJsxSelfClosingElement(inside)) {
              const rendered = resolve(tagName(inside), component.rel);
              if (rendered) renderedInDialogs.add(rendered.id);
            }
            ts.forEachChild(inside, skip);
          };
          skip(node);
          return;
        }
        let inner = context;
        const sectionTag = sectionTags.get(tag);
        if (sectionTag && isOwnProp(component, attributeExpression(opening, sectionTag.prop), "title")) {
          // A wrapper's own section, titled where the wrapper is used: the
          // edge into this component already carries that card.
          if (ts.isJsxElement(node)) for (const child of node.children) walk(child, context);
          return;
        }
        if (sectionTag) {
          const isCard = sectionTag.base === "SettingsSection";
          const titleExpression = attributeExpression(opening, sectionTag.prop);
          const titles = titleExpression ? literalsOf(titleExpression) : undefined;
          const sectionIdExpression = attributeExpression(opening, "sectionId");
          const sectionId = sectionIdExpression ? literalOf(sectionIdExpression) : undefined;
          const requires = literalOf(attributeExpression(opening, "searchRequires")) ?? context.requires;
          if (!titles && titleExpression && component.name in DATA_NAMED_COMPONENTS) {
            dataNamedUsed.add(component.name);
          } else if (!titles && titleExpression) {
            problems.push(
              `${component.rel}: ${component.name} titles a ${tag} with ${titleExpression.getText().replace(/\s+/g, " ").slice(0, 80)}.`
              + " Give it a literal title, or add the component to DATA_NAMED_COMPONENTS with the reason.",
            );
          }
          // `SettingsSection` slugs `sectionId ?? title`; a group is found by title.
          const slugFor = (title) => isCard
            ? sectionIdExpression ? (sectionId !== undefined ? SLUG(sectionId) : undefined) : SLUG(title)
            : undefined;
          for (const title of titles ?? []) {
            nodes.push({
              kind: "section",
              label: title,
              context: { ...context, section: { title, slug: slugFor(title), group: !isCard } },
              description: literalOf(attributeExpression(opening, "description")),
              keywords: keywordsOf(opening),
              requires,
            });
          }
          inner = {
            ...context,
            requires,
            section: titles?.length === 1
              ? { title: titles[0], slug: slugFor(titles[0]), group: !isCard }
              : sectionId !== undefined
                ? { title: undefined, slug: isCard ? SLUG(sectionId) : undefined, group: !isCard }
                : { title: undefined, slug: undefined, group: !isCard },
          };
        } else if (fieldTags.has(tag)) {
          emitField(opening, fieldTags.get(tag), context);
        } else if (tag === "SettingsSectionStack") {
          // A pane names its page in its id, `<section>-<page>`
          // (`models-decision-local`), even where the branch that renders it
          // is not a `focus === "…"` test this can read.
          const paneId = literalOf(attributeExpression(opening, "paneId"));
          if (paneId !== undefined) inner = { ...context, pane: paneId };
        }
        const child = resolve(tag, component.rel);
        if (child && child !== component && !fieldTags.has(tag)) {
          edges.push({ parent: component.id, child: child.id, context: inner });
        }
        for (const property of opening.attributes.properties) {
          if (!ts.isJsxAttribute(property) || !property.initializer) continue;
          const inControl = fieldTags.has(tag) && property.name.getText() === "control";
          walk(property.initializer, inControl ? { ...context, inControl: true } : context);
        }
        if (ts.isJsxElement(node)) {
          for (const child of node.children) walk(child, inner);
        }
        return;
      }

      if (ts.isConditionalExpression(node)) {
        const [whenTrue, whenFalse] = analyze(node.condition);
        walk(node.condition, context);
        walk(node.whenTrue, { ...context, ...whenTrue });
        walk(node.whenFalse, { ...context, ...whenFalse });
        return;
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
        const [whenTrue] = analyze(node.left);
        walk(node.left, context);
        walk(node.right, { ...context, ...whenTrue });
        return;
      }
      if (ts.isIfStatement(node)) {
        const [whenTrue, whenFalse] = analyze(node.expression);
        walk(node.expression, context);
        walk(node.thenStatement, { ...context, ...whenTrue });
        if (node.elseStatement) walk(node.elseStatement, { ...context, ...whenFalse });
        return;
      }
      if (ts.isIdentifier(node) && locals.has(node.text) && !ts.isVariableDeclaration(node.parent)) {
        const initializer = locals.get(node.text);
        if (!activeLocals.has(initializer)) {
          activeLocals.add(initializer);
          visitedLocals.add(initializer);
          walk(initializer, context);
          activeLocals.delete(initializer);
        }
        return;
      }
      ts.forEachChild(node, (child) => walk(child, context));
    };
    walk(component.fn.body, {});
    // A local used only where it cannot be followed (a callback's argument)
    // still renders in this component.
    for (const initializer of localInitializers) {
      if (visitedLocals.has(initializer)) continue;
      activeLocals.add(initializer);
      walk(initializer, {});
      activeLocals.delete(initializer);
    }
  }

  // Sections SettingsSectionBody does not branch on fall through to its last
  // return. Exactly one may, or that return is ambiguous.
  const branched = new Set([
    ...edges.filter((edge) => edge.parent === sectionBody?.id).map((edge) => edge.context.route),
    ...(nodesByComponent.get(sectionBody?.id) ?? []).map((node) => node.context.route),
  ].filter((route) => route !== undefined));
  const fallthrough = sectionIds.filter((id) => !branched.has(id));
  if (fallthrough.length !== 1) {
    problems.push(
      `${SECTION_BODY} should leave exactly one section to its last return; it leaves ${fallthrough.join(", ") || "none"}.`,
    );
  }

  // Where each component renders: every route that reaches it.
  /** True when every path to a component runs through an unsearched one. */
  const reachesOnlyThroughUnsearched = (id, stack = new Set()) => {
    if (stack.has(id)) return true;
    stack.add(id);
    const parents = edges.filter((edge) => edge.child === id).map((edge) => edge.parent);
    const result = parents.length > 0 && parents.every((parent) =>
      components.get(parent).name in UNSEARCHED_COMPONENTS || reachesOnlyThroughUnsearched(parent, stack));
    stack.delete(id);
    return result;
  };
  const placementMemo = new Map();
  const placementsOf = (name, stack = new Set()) => {
    if (placementMemo.has(name)) return placementMemo.get(name);
    if (name === sectionBody?.id) return [{ section: fallthrough.length === 1 ? fallthrough[0] : undefined }];
    if (stack.has(name)) return [];
    if (components.get(name).name in UNSEARCHED_COMPONENTS) return [];
    stack.add(name);
    const placements = [];
    for (const edge of edges) {
      if (edge.child !== name) continue;
      for (const parent of placementsOf(edge.parent, stack)) placements.push(place(parent, edge.context));
    }
    stack.delete(name);
    placementMemo.set(name, placements);
    return placements;
  };
  function place(parent, context) {
    const section = context.route ?? parent.section;
    const panePage = section !== undefined && context.pane?.startsWith(`${section}-`)
      ? context.pane.slice(section.length + 1)
      : undefined;
    return {
      section,
      page: context.page !== undefined ? context.page : panePage ?? parent.page,
      card: context.section ?? parent.card,
      requires: context.requires ?? parent.requires,
    };
  }

  const entries = new Map();
  const unsearchedUsed = new Set();
  for (const [id, nodes] of nodesByComponent) {
    if (nodes.length === 0) continue;
    const { name, rel } = components.get(id);
    if (name in UNSEARCHED_COMPONENTS) {
      unsearchedUsed.add(name);
      continue;
    }
    const placements = placementsOf(id).filter((placement) => placement.section !== undefined);
    if (placements.length === 0) {
      // Rendered only by unsearched components or inside dialogs.
      if (placementsOf(id).length === 0 && (reachesOnlyThroughUnsearched(id) || renderedInDialogs.has(id))) continue;
      {
        problems.push(
          `${rel}: ${name} has settings no Settings page renders.`
          + " Render it from a pane, or add it to UNSEARCHED_COMPONENTS with the reason.",
        );
      }
      continue;
    }
    for (const node of nodes) {
      for (const parent of placements) {
        const placement = place(parent, node.context);
        const card = node.kind === "section" ? parent.card : placement.card;
        const entry = {
          kind: node.kind,
          label: node.label.trim(),
          section: placement.section,
          ...(placement.page ? { page: placement.page } : {}),
          ...(node.kind === "section"
            ? node.context.section.slug !== undefined
              ? { sectionSlug: node.context.section.slug }
              : {}
            : card?.slug !== undefined
              ? { sectionSlug: card.slug }
              : {}),
          ...(card?.title !== undefined && !(node.kind === "section" && card.title === node.label)
            ? { sectionTitle: card.title }
            : {}),
          ...(node.kind === "section" && node.context.section.group ? { group: true } : {}),
          ...(node.description ? { description: tidy(node.description) } : {}),
          ...(node.keywords ? { keywords: node.keywords } : {}),
          ...(node.requires ?? placement.requires ? { requires: node.requires ?? placement.requires } : {}),
        };
        if (!sectionIds.includes(entry.section)) {
          problems.push(`${name}: "${entry.label}" resolved to unknown section "${entry.section}".`);
          continue;
        }
        const key = [entry.kind, entry.section, entry.page ?? "", entry.sectionSlug ?? "", entry.label].join("\u0000");
        if (!entries.has(key)) entries.set(key, entry);
      }
    }
  }
  // An exemption with nothing left to excuse is removed, so the lists
  // cannot outlive the code they describe.
  for (const name of Object.keys(UNSEARCHED_COMPONENTS)) {
    if (!unsearchedUsed.has(name)) problems.push(`UNSEARCHED_COMPONENTS names ${name}, which no longer holds settings.`);
  }
  for (const name of Object.keys(DATA_NAMED_COMPONENTS)) {
    if (!dataNamedUsed.has(name)) problems.push(`DATA_NAMED_COMPONENTS names ${name}, which no longer names a setting from data.`);
  }

  // A setting a pane also renders outside any card (a store page, a setup
  // flow) is found where it sits in a card.
  const carded = new Set(
    [...entries.values()]
      .filter((entry) => entry.sectionSlug !== undefined)
      .map((entry) => [entry.kind, entry.section, entry.page ?? "", entry.label].join("\u0000")),
  );
  for (const [key, entry] of entries) {
    if (entry.sectionSlug === undefined && carded.has([entry.kind, entry.section, entry.page ?? "", entry.label].join("\u0000"))) {
      entries.delete(key);
    }
  }

  const sorted = [...entries.values()].sort((left, right) =>
    sectionIds.indexOf(left.section) - sectionIds.indexOf(right.section)
    || compareCodeUnits(left.page ?? "", right.page ?? "")
    || compareCodeUnits(left.sectionSlug ?? "", right.sectionSlug ?? "")
    || (left.kind === right.kind ? 0 : left.kind === "section" ? -1 : 1)
    || compareCodeUnits(left.label, right.label));
  return { entries: sorted, problems };
}

/** Code-unit order, so the index reads the same in every locale. */
function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function tidy(text) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > DESCRIPTION_LIMIT ? `${flat.slice(0, DESCRIPTION_LIMIT - 1).trimEnd()}…` : flat;
}

export function renderSettingsSearchIndexModule(entries) {
  const lines = entries.map((entry) => `  ${JSON.stringify(entry)},`);
  return [
    "// Generated by apps/desktop/scripts/settings-search-index.mjs from the",
    "// settings panes' own labels. Do not edit by hand: run",
    "// `pnpm --filter @pwragent/desktop settings-search:index` after changing a",
    "// Settings label. See apps/desktop/docs/settings-search.md.",
    "import type { SettingsSearchIndexEntry } from \"./settings-search\";",
    "",
    "export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchIndexEntry[] = [",
    ...lines,
    "];",
    "",
  ].join("\n");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { entries, problems } = buildSettingsSearchIndex();
  if (problems.length > 0) {
    console.error(`settings-search-index: ${problems.length} problem(s):`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  const text = renderSettingsSearchIndexModule(entries);
  if (process.argv.includes("--check")) {
    const current = fs.existsSync(SETTINGS_SEARCH_INDEX_PATH) ? fs.readFileSync(SETTINGS_SEARCH_INDEX_PATH, "utf8") : "";
    if (current !== text) {
      console.error("settings-search-index: the generated index is stale. Run `pnpm --filter @pwragent/desktop settings-search:index`.");
      process.exit(1);
    }
    console.log(`settings-search-index: ${entries.length} entries, up to date.`);
  } else {
    fs.writeFileSync(SETTINGS_SEARCH_INDEX_PATH, text);
    console.log(`settings-search-index: wrote ${entries.length} entries.`);
  }
}

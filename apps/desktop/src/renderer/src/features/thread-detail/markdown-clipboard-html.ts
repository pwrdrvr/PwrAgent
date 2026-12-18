import {
  createContext,
  createElement,
  useContext,
  type CSSProperties,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import {
  protectComposerHyphenListItems,
  repairNestedLanguageFences,
} from "../../lib/markdown-fences";
import { resolveMarkdownContainerDirection } from "./markdown-direction";
import { remarkBareAutolinkProseBoundary } from "./remark-bare-autolink-prose-boundary";
import {
  CLIPBOARD_TABLE_STYLE,
  clipboardTableCellStyle,
  parseClipboardTableCellAlignment,
  type ClipboardTableCellKind,
} from "./table-clipboard";

// Renders transcript markdown to standalone semantic HTML for the clipboard's
// text/html flavor, so rich-text targets (Google Docs, Gmail, Word) paste
// formatted content while plain-text targets keep the raw markdown. Uses the
// same source repairs and remark plugins as ThreadMarkdown, minus the
// app-specific plugins (PR chips, table profiling, math) whose output only
// makes sense inside the renderer.
//
// Tables carry inline borders, padding, and header shading: paste targets
// drop stylesheets, and a bare `<table>` pastes as a borderless grid.
export function renderMarkdownToClipboardHtml(markdown: string): string {
  return renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      {
        components: CLIPBOARD_TABLE_COMPONENTS,
        // Match ThreadMarkdown: only double tildes mark strikethrough.
        remarkPlugins: [
          remarkBareAutolinkProseBoundary,
          remarkBreaks,
          [remarkGfm, { singleTilde: false }],
        ],
      },
      protectComposerHyphenListItems(repairNestedLanguageFences(markdown)),
    ),
  );
}

type StyledProps = { dir?: "ltr" | "rtl"; style?: CSSProperties };

// A cell states its direction only where it differs from its table's.
const ClipboardTableDirectionContext = createContext<"ltr" | "rtl" | undefined>(undefined);

// React writes a style object back as `name:value;name:value`, so the copied
// markup reads as the shared constants spell it.
function styleAttribute(style: string): CSSProperties {
  const properties: Record<string, string> = {};
  for (const declaration of style.split(";")) {
    const separator = declaration.indexOf(":");
    if (separator > 0) {
      const name = declaration.slice(0, separator).trim()
        .replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
      properties[name] = declaration.slice(separator + 1).trim();
    }
  }
  return properties as CSSProperties;
}

function knownDirection(node: unknown, children: ReactNode): "ltr" | "rtl" | undefined {
  const dir = resolveMarkdownContainerDirection(node, children);
  return dir === "auto" ? undefined : dir;
}

function clipboardTableCell(kind: ClipboardTableCellKind): NonNullable<Components["td"]> {
  return function ClipboardTableCell({ children, node, style }) {
    const tableDir = useContext(ClipboardTableDirectionContext);
    const align = parseClipboardTableCellAlignment(
      style?.textAlign ?? node?.properties?.align,
    );
    const props: StyledProps = {
      style: styleAttribute(clipboardTableCellStyle(kind, align)),
    };
    const dir = knownDirection(node, children);
    if (dir && dir !== tableDir) {
      props.dir = dir;
    }
    return createElement(kind, props, children);
  };
}

const CLIPBOARD_TABLE_COMPONENTS: Components = {
  table({ children, node }) {
    const props: StyledProps = { style: styleAttribute(CLIPBOARD_TABLE_STYLE) };
    const dir = knownDirection(node, children);
    if (dir) {
      props.dir = dir;
    }
    return createElement(
      ClipboardTableDirectionContext.Provider,
      { value: dir },
      createElement("table", props, children),
    );
  },
  td: clipboardTableCell("td"),
  th: clipboardTableCell("th"),
};

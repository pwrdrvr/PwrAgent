import type { Extension } from "mdast-util-from-markdown";
import type { ExtraProps } from "react-markdown";

type Element = NonNullable<ExtraProps["node"]>;
type RawToken = { start: number; end: number; value: string };
const tailByTree = new WeakMap<object, RawToken>();

// Observe the parser's already serialized data token. No second pass over
// source characters, and only the growing edge needs a source witness.
const rawTail: Extension = {
  afterExit(token) {
    if (token.type !== "data") return;
    const parent = this.stack.at(-1);
    if (parent?.type !== "paragraph") return;
    const leaf = parent.children.at(-1);
    if (leaf?.type !== "text" || leaf.position?.start.offset !== token.start.offset
      || leaf.position.end.offset !== token.end.offset) return;
    tailByTree.set(this.stack[0]!, { start: token.start.offset, end: token.end.offset, value: leaf.value });
  },
};

export function remarkTextOrigin(this: { data(): unknown }) {
  const data = this.data() as { fromMarkdownExtensions?: Extension[] };
  (data.fromMarkdownExtensions ??= []).push(rawTail);
  return (tree: object, file: { data: Record<string, unknown> }) => {
    file.data.transcriptRawTail = tailByTree.get(tree);
    tailByTree.delete(tree);
  };
}

export function literalTailLength(node?: Element) {
  return node?.data && "transcriptLiteralLength" in node.data
    && typeof node.data.transcriptLiteralLength === "number" ? node.data.transcriptLiteralLength : undefined;
}

export function rehypeTextOrigin() {
  return (tree: { children: Element["children"] }, file: { data: Record<string, unknown> }) => {
    const token = file.data.transcriptRawTail as RawToken | undefined;
    if (!token) return;
    let node = tree.children.at(-1);
    while (node?.type === "element") {
      const tail = node.children.at(-1);
      if (node.tagName === "p" && node.position?.end.offset === token.end
        && tail?.type === "text" && tail.value === token.value) {
        // Relative to the paragraph end: spliced Markdown blocks rebase
        // source positions. This metadata stays private to the parsed tree.
        Object.assign(node.data ??= {}, { transcriptLiteralLength: token.end - token.start });
        return;
      }
      node = tail;
    }
  };
}

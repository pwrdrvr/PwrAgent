import type { Extension } from "mdast-util-from-markdown";
import type { ExtraProps } from "react-markdown";
import remarkBreaks from "remark-breaks";
import { literalSuffixes } from "./markdown-literal-suffix";

type Element = NonNullable<ExtraProps["node"]>;
type TextValue = { value?: string };
type RawToken = {
  block: { children: { type: string; value?: string }[] };
  leaf: TextValue;
  value: string;
  end: number;
  length: number;
};
const tailByTree = new WeakMap<object, RawToken>();

// Observe the parser's last literal data token, even when mdast appended it
// to a leaf containing a decoded escape, entity, or an earlier line.
const rawTail: Extension = {
  afterExit(token) {
    if (token.type !== "data") return;
    const block = this.stack.at(-1);
    if (block?.type !== "paragraph" && block?.type !== "heading") return;
    const leaf = block.children.at(-1);
    if (leaf?.type !== "text" || leaf.position?.end.offset !== token.end.offset) return;
    tailByTree.set(this.stack[0]!, {
      block, leaf, value: leaf.value, end: token.end.offset, length: token.end.offset - token.start.offset,
    });
  },
};

const splitBreaks = remarkBreaks();
export function remarkBreaksWithTextOrigin(this: { data(): unknown }) {
  const data = this.data() as { fromMarkdownExtensions?: Extension[] };
  (data.fromMarkdownExtensions ??= []).push(rawTail);
  return (tree: Parameters<typeof splitBreaks>[0], file: { data: Record<string, unknown> }) => {
    const token = tailByTree.get(tree);
    tailByTree.delete(tree);
    const live = token && token.block.children.at(-1) === token.leaf && token.leaf.value === token.value;
    splitBreaks(tree);
    // remark-breaks splits on line endings. Its last text child is exactly
    // the remaining suffix, including when the original leaf spans lines.
    const tail = live && token.block.children.at(-1);
    if (tail && tail.type === "text" && tail.value) {
      literalSuffixes.set(tail, { value: tail.value, length: Math.min(tail.value.length, token.length) });
      file.data.transcriptRawTail = token;
    }
  };
}

export function setLiteralTailLength(node: Element, length: number) {
  Object.assign(node.data ??= {}, { transcriptLiteralLength: length });
}

export function literalTailLength(node?: Element) {
  return node?.data && "transcriptLiteralLength" in node.data
    && typeof node.data.transcriptLiteralLength === "number" ? node.data.transcriptLiteralLength : undefined;
}

export function rehypeTextOrigin() {
  return (tree: { children: Element["children"] }, file: { data: Record<string, unknown> }) => {
    const token = file.data.transcriptRawTail as RawToken | undefined;
    delete file.data.transcriptRawTail;
    const leaf = token?.block.children.at(-1);
    const suffix = leaf && literalSuffixes.get(leaf);
    if (!token || !suffix?.length || leaf?.value !== suffix.value) return;
    let node = tree.children.at(-1);
    while (node?.type === "element") {
      const tail = node.children.at(-1);
      if ((node.tagName === "p" || node.tagName === "li" || /^h[1-6]$/.test(node.tagName))
        && node.position?.end.offset === token.end
        && tail?.type === "text" && tail.value === suffix.value) {
        // Store relative length so the incremental renderer can rebase blocks.
        setLiteralTailLength(node, suffix.length);
        return;
      }
      // Block containers include a synthetic newline after their last child.
      node = tail?.type === "text" && tail.value === "\n" ? node.children.at(-2) : tail;
    }
  };
}

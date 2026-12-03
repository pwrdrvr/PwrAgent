import { Fragment, createContext, useContext, useLayoutEffect, useRef, type ReactNode } from "react";
import type { ExtraProps } from "react-markdown";
import { literalTailLength } from "./markdown-text-origin";
import { appendRenderedText } from "./mounted-transcript-search";

export const MarkdownStreamContext = createContext<object | undefined>(undefined);

type Tail = {
  node: Text;
  lineage: object;
  start: number;
  length: number;
  reactText: string;
};

export function MarkdownParagraph({ children, node }: ExtraProps & { children?: ReactNode }) {
  const lineage = useContext(MarkdownStreamContext);
  const ref = useRef<HTMLParagraphElement>(null);
  const committed = useRef<Tail>(undefined);
  const text = Array.isArray(children) ? children.at(-1) : children;
  const length = literalTailLength(node);
  const end = node?.position?.end.offset;
  const start = end !== undefined && length !== undefined ? end - length : undefined;
  const previous = committed.current;
  // The renderer attests the raw token after all Markdown transforms.
  // Its start and the assembler's lineage identify the immutable prefix.
  const certified = lineage && start !== undefined && typeof text === "string";
  const append = certified && previous && previous.lineage === lineage
    && start === previous.start && text.length >= previous.length;
  // React reconciles inline elements and structural changes normally. Keep
  // its last string prop stable for a certified edit so assigning nodeValue
  // cannot collapse all of the browser's live Range boundaries to zero.
  const reactText = append ? previous.reactText : text;
  // Give a mixed paragraph's trailing string its own reconciliation key.
  // When Markdown inserts an inline element, React cannot reuse this
  // imperatively extended node for a preceding, shorter string.
  const content = Array.isArray(children) && typeof text === "string"
    ? [...children.slice(0, -1), <Fragment key="paragraph-tail">{reactText}</Fragment>]
    : append ? reactText : children;
  useLayoutEffect(() => {
    if (!previous && !certified) return;
    const last = ref.current?.lastChild;
    if (last instanceof Text && typeof text === "string") {
      if (append && previous.node === last && last.length === previous.length) {
        if (text.length > previous.length) appendRenderedText(last, text.slice(previous.length));
      } else if (previous || append) {
        // React may reuse the old placeholder, or remount it during reflow.
        if (last.data !== text) last.data = text;
      }
      committed.current = certified ? { node: last, start, lineage, length: text.length, reactText } : undefined;
    } else {
      committed.current = undefined;
    }
  });
  return <p ref={ref} className="transcript-message__paragraph" dir="auto">{content}</p>;
}

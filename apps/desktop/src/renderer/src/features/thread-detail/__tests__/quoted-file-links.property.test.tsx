import "@testing-library/jest-dom/vitest";
import { act, render, waitFor } from "@testing-library/react";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { transcriptFileReference } from "@pwragent/shared/transcript-file-reference";
import type { ResolveTranscriptFilesRequest } from "@pwragent/shared/contracts/settings";
import { ThreadMarkdown } from "../ThreadMarkdown";

/**
 * A model sometimes wraps a whole link in a code span. The promise: once the
 * owner confirms the linked local file exists, the span renders exactly as the
 * same link written without backticks. Otherwise it stays the literal code
 * the model wrote. The file the owner confirms is the file the link names.
 *
 * Oracle: the unquoted link, rendered in the same message.
 */
type LinkCase = {
  label: string;
  codeLabel: boolean;
  destination: string;
  // The local file the destination names; undefined for a web or relative link.
  path?: string;
  exists: boolean;
};

const context = {
  key: "thread-1",
  title: "Quoted links",
  projectPath: "/repo",
  thread: { backend: "acp:antigravity" as const, threadId: "thread-1" },
};

const segment = fc.oneof(
  fc.stringMatching(/^[a-zA-Z0-9-]{1,8}$/),
  // Characters a model must encode, or may leave raw, in a destination.
  fc.tuple(fc.stringMatching(/^[a-z]{1,4}$/), fc.constantFrom(" ", "é", "%", "&", "+", "#", "@"), fc.stringMatching(/^[a-z]{1,4}$/))
    .map(([head, special, tail]) => `${head}${special}${tail}`),
);
const fileName = fc.tuple(segment, fc.constantFrom("rs", "ts", "md", "json")).map(([name, ext]) => `${name}.${ext}`);
const suffix = fc.constantFrom("", "#L5", "#L5-L9", ":12");
const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

const localCase = fc.record({
  directories: fc.array(segment, { minLength: 1, maxLength: 3 }),
  name: fileName,
  suffix,
  form: fc.constantFrom("file-url", "file-localhost", "absolute"),
  raw: fc.boolean(),
  wrap: fc.constantFrom("plain", "angle", "title"),
  codeLabel: fc.boolean(),
  exists: fc.boolean(),
}).map(({ directories, name, suffix, form, raw, wrap, codeLabel, exists }): LinkCase => {
  const path = `/repo/${[...directories, name].join("/")}`;
  // Models write destinations encoded or raw. A raw space is valid only
  // inside `<…>`.
  const spelled = raw && (wrap === "angle" || !path.includes(" ")) ? path : encodePath(path);
  const prefix = form === "file-url" ? "file://" : form === "file-localhost" ? "file://localhost" : "";
  const url = `${prefix}${spelled}${suffix}`;
  const destination = wrap === "angle" ? `<${url}>` : wrap === "title" ? `${url} "Open ${name.replace(/"/g, "")}"` : url;
  return { label: name.replace(/[^a-z0-9.-]/gi, "") || "file", codeLabel, destination, path, exists };
});

const otherCase = fc.record({
  name: fileName,
  form: fc.constantFrom("https", "relative", "mailto"),
  codeLabel: fc.boolean(),
}).map(({ name, form, codeLabel }): LinkCase => ({
  label: "link",
  codeLabel,
  destination: form === "https"
    ? `https://example.com/${encodeURIComponent(name)}`
    : form === "relative" ? `src/${encodeURIComponent(name)}` : "mailto:dev@example.com",
  exists: true,
}));

function quoted(linkCase: LinkCase): string {
  return linkCase.codeLabel
    ? `\`\`[\`${linkCase.label}\`](${linkCase.destination})\`\``
    : `\`[${linkCase.label}](${linkCase.destination})\``;
}

function unquoted(linkCase: LinkCase): string {
  return linkCase.codeLabel
    ? `[\`${linkCase.label}\`](${linkCase.destination})`
    : `[${linkCase.label}](${linkCase.destination})`;
}

// The file a link opens: its decoded `file://` path without a line suffix.
function openedFile(anchor: HTMLAnchorElement): string {
  const href = (anchor.getAttribute("href") ?? "").replace(/^file:\/\/(?:localhost)?/i, "file://");
  let decoded = href;
  try {
    decoded = decodeURIComponent(href);
  } catch {
    // A stray `%` leaves the spelling as written, as the opener does.
  }
  return decoded.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/i, "");
}

function paragraph(container: HTMLElement, marker: string): HTMLElement {
  const found = [...container.querySelectorAll("p")].find((p) => p.textContent?.startsWith(`${marker} `));
  if (!found) throw new Error(`No paragraph ${marker}`);
  return found;
}

async function checkCases(cases: LinkCase[]): Promise<void> {
  const existing = new Set(cases.filter((linkCase) => linkCase.exists && linkCase.path).map((linkCase) => linkCase.path!));
  const confirmed = new Map<string, string>();
  const resolveTranscriptFiles = vi.fn(async (request: ResolveTranscriptFilesRequest) => ({
    // The owner's own parser decides which file a reference names.
    files: request.references.flatMap((reference) => {
      const candidate = transcriptFileReference(reference);
      if (!candidate || !existing.has(candidate.path)) return [];
      confirmed.set(reference, candidate.path);
      return [{ ...candidate, reference, previewable: false }];
    }),
  }));
  const text = cases.map((linkCase, index) => `Q${index} ${quoted(linkCase)}\n\nU${index} ${unquoted(linkCase)}`).join("\n\n");
  const view = render(<ThreadMarkdown fileViewerContext={context} desktopApi={{ resolveTranscriptFiles }} text={text} />);
  try {
    if (cases.some((linkCase) => linkCase.path)) {
      await waitFor(() => expect(resolveTranscriptFiles).toHaveBeenCalled());
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // The owner only ever confirms the file a quoted link names.
    const named = new Set(cases.map((linkCase) => linkCase.path).filter(Boolean));
    for (const path of confirmed.values()) expect(named.has(path), path).toBe(true);

    cases.forEach((linkCase, index) => {
      const quotedParagraph = paragraph(view.container, `Q${index}`);
      const unquotedAnchor = paragraph(view.container, `U${index}`).querySelector("a");
      const quotedAnchor = quotedParagraph.querySelector("a");
      const description = `${quoted(linkCase)} exists=${linkCase.exists}`;
      const literal = quoted(linkCase).replace(/^`+|`+$/g, "");
      // A literal `%` in a file name defeats whole-string decoding of a link
      // destination, which then keeps its encoded spelling. The quoted link
      // may stay code for such a name, but never opens another file, and the
      // unquoted link is no oracle for it.
      const percentName = Boolean(linkCase.path?.includes("%"));
      if (linkCase.path && linkCase.exists && !(percentName && !quotedAnchor)) {
        expect(quotedAnchor, description).not.toBeNull();
        expect(unquotedAnchor, description).not.toBeNull();
        // The quoted link opens the file the owner confirmed.
        expect(openedFile(quotedAnchor!), description).toBe(`file://${linkCase.path}`);
        // The parser percent-encodes an unquoted destination, so compare the
        // file each opens and the tooltip naming it.
        if (!percentName) {
          expect(openedFile(quotedAnchor!), description).toBe(openedFile(unquotedAnchor!));
          expect(quotedAnchor!.getAttribute("data-tooltip"), description).toBe(unquotedAnchor!.getAttribute("data-tooltip"));
        }
        expect(quotedAnchor!.className, description).toBe(unquotedAnchor!.className);
        expect(quotedAnchor!.textContent, description).toBe(unquotedAnchor!.textContent);
        expect(Boolean(quotedAnchor!.querySelector("code")), description).toBe(Boolean(unquotedAnchor!.querySelector("code")));
      } else {
        expect(quotedAnchor, description).toBeNull();
        expect(quotedParagraph.querySelector("code")?.textContent, description).toBe(literal);
      }
    });
  } finally {
    view.unmount();
  }
}

describe("quoted file links", () => {
  it("render as the unquoted link exactly when the owner confirms the named file", async () => {
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(fc.oneof({ weight: 4, arbitrary: localCase }, { weight: 1, arbitrary: otherCase }), {
        minLength: 12,
        maxLength: 18,
        size: "max",
        selector: (linkCase) => linkCase.path ?? linkCase.destination,
      }),
      checkCases,
    ), { numRuns: 3 });
  });
});

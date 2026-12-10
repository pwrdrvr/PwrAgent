import "@testing-library/jest-dom/vitest";
import { act, render, waitFor } from "@testing-library/react";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { transcriptFileReference } from "@pwragent/shared/transcript-file-reference";
import type { ResolveTranscriptFilesRequest } from "@pwragent/shared/contracts/settings";
import { decodeMarkdownDestination } from "../../../lib/directory-references";
import { ThreadMarkdown } from "../ThreadMarkdown";

/**
 * Two promises about links to local files:
 *
 * - A model sometimes wraps a whole link in a code span. Once the owner
 *   confirms the linked file exists, the span renders as the same link written
 *   without backticks; otherwise it stays the literal code the model wrote.
 * - A relative link names a file from the thread's working directory, or from
 *   a viewed document's own folder. It opens that file once the owner confirms
 *   it, and stays text otherwise.
 *
 * Oracles: the path the generator chose, and the unquoted link rendered in the
 * same message.
 */
type LinkCase = {
  label: string;
  codeLabel: boolean;
  destination: string;
  // An absolute local file the destination names.
  path?: string;
  // A relative local file the destination names, without its line suffix.
  relative?: string;
  exists: boolean;
};

const THREAD_DIRECTORY = "/repo";
const context = {
  key: "thread-1",
  title: "File links",
  projectPath: THREAD_DIRECTORY,
  thread: { backend: "acp:antigravity" as const, threadId: "thread-1" },
};

// Characters a model must encode, or may leave raw, in a destination.
const special = (characters: string[]) => fc.tuple(
  fc.stringMatching(/^[a-z]{1,4}$/),
  fc.constantFrom(...characters),
  fc.stringMatching(/^[a-z]{1,4}$/),
).map(([head, character, tail]) => `${head}${character}${tail}`);
const plain = fc.stringMatching(/^[a-zA-Z0-9-]{1,8}$/);
const segment = fc.oneof(plain, special([" ", "é", "%", "&", "+", "#", "@"]));
// A raw `#` or `%` in a relative path would read as a fragment or escape.
const relativeSegment = fc.oneof(plain, special([" ", "é", "&", "+", "@"]));
const extension = fc.constantFrom("rs", "ts", "md", "json");
const suffix = fc.constantFrom("", "#L5", "#L5-L9", ":12");
const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
const toLabel = (name: string) => name.replace(/[^a-z0-9.-]/gi, "") || "file";

function spell(prefix: string, path: string, raw: boolean, wrap: string, name: string, tail: string): string {
  // Models write destinations encoded or raw. A raw space is valid only
  // inside `<…>`.
  const url = `${prefix}${raw && (wrap === "angle" || !path.includes(" ")) ? path : encodePath(path)}${tail}`;
  return wrap === "angle" ? `<${url}>` : wrap === "title" ? `${url} "Open ${name}"` : url;
}

const absoluteCase = fc.record({
  directories: fc.array(segment, { minLength: 1, maxLength: 3 }),
  name: segment,
  extension,
  suffix,
  form: fc.constantFrom("file://", "file://localhost", ""),
  raw: fc.boolean(),
  wrap: fc.constantFrom("plain", "angle", "title"),
  codeLabel: fc.boolean(),
  exists: fc.boolean(),
}).map(({ directories, name, extension, suffix, form, raw, wrap, codeLabel, exists }): LinkCase => {
  const fileName = `${name}.${extension}`;
  const path = `${THREAD_DIRECTORY}/${[...directories, fileName].join("/")}`;
  return { label: toLabel(fileName), codeLabel, destination: spell(form, path, raw, wrap, toLabel(fileName), suffix), path, exists };
});

const relativeCase = fc.record({
  lead: fc.constantFrom("", "./", "../"),
  directories: fc.array(relativeSegment, { maxLength: 2 }),
  name: relativeSegment,
  extension,
  suffix,
  raw: fc.boolean(),
  wrap: fc.constantFrom("plain", "angle", "title"),
  codeLabel: fc.boolean(),
  exists: fc.boolean(),
}).map(({ lead, directories, name, extension, suffix, raw, wrap, codeLabel, exists }): LinkCase => {
  const fileName = `${name}.${extension}`;
  const relative = `${lead}${[...directories, fileName].join("/")}`;
  return { label: toLabel(fileName), codeLabel, destination: spell("", relative, raw, wrap, toLabel(fileName), suffix), relative, exists };
});

const otherCase = fc.record({
  name: plain,
  form: fc.constantFrom("https", "mailto", "fragment"),
  codeLabel: fc.boolean(),
}).map(({ name, form, codeLabel }): LinkCase => ({
  label: "link",
  codeLabel,
  destination: form === "https" ? `https://example.com/${name}.rs` : form === "mailto" ? "mailto:dev@example.com" : `#${name}`,
  exists: true,
}));

// Independent of the renderer: resolve `.` and `..` from a folder.
function joinPosix(base: string, relative: string): string {
  const parts: string[] = [];
  for (const part of `${base}/${relative}`.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

function expectedPath(linkCase: LinkCase, base: string | undefined): string | undefined {
  return linkCase.path ?? (linkCase.relative ? joinPosix(base ?? THREAD_DIRECTORY, linkCase.relative) : undefined);
}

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
// Read with the opener's decoder; the expected path comes from the generator,
// so a wrong decode fails the comparison.
function openedFile(anchor: HTMLAnchorElement): string {
  const href = (anchor.getAttribute("href") ?? "").replace(/^file:\/\/(?:localhost)?/i, "file://");
  return decodeMarkdownDestination(href).replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/i, "");
}

function paragraph(container: HTMLElement, marker: string): HTMLElement {
  const found = [...container.querySelectorAll("p")].find((p) => p.textContent?.startsWith(`${marker} `));
  if (!found) throw new Error(`No paragraph ${marker}`);
  return found;
}

async function checkCases(cases: LinkCase[], base: string | undefined): Promise<void> {
  // Two spellings of one file must agree on whether it exists.
  const existsByPath = new Map<string, boolean>();
  for (const linkCase of cases) {
    const path = expectedPath(linkCase, base);
    if (path && !existsByPath.has(path)) existsByPath.set(path, linkCase.exists);
  }
  const exists = (linkCase: LinkCase) => {
    const path = expectedPath(linkCase, base);
    return Boolean(path && existsByPath.get(path));
  };
  const confirmed: string[] = [];
  const resolveTranscriptFiles = vi.fn(async (request: ResolveTranscriptFilesRequest) => ({
    // The owner parses a reference with its own parser and resolves a
    // relative one from the thread's working directory.
    files: request.references.flatMap((reference) => {
      const candidate = transcriptFileReference(reference);
      if (!candidate) return [];
      const path = candidate.path.startsWith("/") ? candidate.path : joinPosix(THREAD_DIRECTORY, candidate.path);
      if (!existsByPath.get(path)) return [];
      confirmed.push(path);
      return [{ ...candidate, reference, path, previewable: false }];
    }),
  }));
  const text = cases.map((linkCase, index) => `Q${index} ${quoted(linkCase)}\n\nU${index} ${unquoted(linkCase)}`).join("\n\n");
  const view = render(<ThreadMarkdown
    fileViewerContext={context}
    desktopApi={{ resolveTranscriptFiles }}
    relativeLinkBase={base}
    text={text}
  />);
  try {
    if (cases.some((linkCase) => expectedPath(linkCase, base))) {
      await waitFor(() => expect(resolveTranscriptFiles).toHaveBeenCalled());
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // The owner only ever confirms a file some link names.
    const named = new Set(cases.map((linkCase) => expectedPath(linkCase, base)));
    for (const path of confirmed) expect(named.has(path), path).toBe(true);

    cases.forEach((linkCase, index) => {
      const quotedParagraph = paragraph(view.container, `Q${index}`);
      const unquotedAnchor = paragraph(view.container, `U${index}`).querySelector("a");
      const quotedAnchor = quotedParagraph.querySelector("a");
      const path = expectedPath(linkCase, base);
      const description = `${quoted(linkCase)} base=${base} exists=${exists(linkCase)}`;
      if (path && exists(linkCase)) {
        expect(quotedAnchor, description).not.toBeNull();
        expect(unquotedAnchor, description).not.toBeNull();
        // Both open the named file. The parser percent-encodes an unquoted
        // destination, so compare the file each opens and the tooltip.
        expect(openedFile(quotedAnchor!), description).toBe(`file://${path}`);
        expect(openedFile(unquotedAnchor!), description).toBe(`file://${path}`);
        expect(quotedAnchor!.getAttribute("data-tooltip"), description).toBe(unquotedAnchor!.getAttribute("data-tooltip"));
        expect(quotedAnchor!.className, description).toBe(unquotedAnchor!.className);
        expect(quotedAnchor!.textContent, description).toBe(unquotedAnchor!.textContent);
        expect(Boolean(quotedAnchor!.querySelector("code")), description).toBe(Boolean(unquotedAnchor!.querySelector("code")));
      } else {
        expect(quotedAnchor, description).toBeNull();
        expect(quotedParagraph.querySelector("code")?.textContent, description).toBe(quoted(linkCase).replace(/^`+|`+$/g, ""));
        // A relative link to a missing file has nothing to open.
        if (linkCase.relative) expect(unquotedAnchor, description).toBeNull();
      }
    });
  } finally {
    view.unmount();
  }
}

describe("file links", () => {
  it("open the named file exactly when the owner confirms it, quoted or not", async () => {
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(fc.oneof(
        { weight: 3, arbitrary: absoluteCase },
        { weight: 3, arbitrary: relativeCase },
        { weight: 1, arbitrary: otherCase },
      ), {
        minLength: 12,
        maxLength: 18,
        size: "max",
        selector: (linkCase) => linkCase.destination,
      }),
      fc.constantFrom(undefined, "/repo/docs"),
      checkCases,
    ), { numRuns: 3 });
  });
});

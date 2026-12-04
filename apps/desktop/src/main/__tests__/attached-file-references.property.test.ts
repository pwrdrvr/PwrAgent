import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  AppServerLocalFileInputItem,
  AppServerThreadMessagePart,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  extractAcpLocalFileReferences,
  withAcpLocalFileReferenceParts,
} from "@pwragent/shared/attached-file-references";
import { buildMessageContent, prepareCodexUserInput } from "@pwragent/owner-core/codex-app-server/client";
import { formatAcpLocalFileReference } from "../app-server/acp-backend-adapter";

const segment = fc.stringMatching(/^[A-Za-z0-9._-]{1,10}$/);
const retainedPath = fc.array(segment, { minLength: 1, maxLength: 4 })
  .map((segments) => `/profiles/test/state/thread-assets/${segments.join("/")}.pdf`);
const fileName = fc.stringMatching(/^[A-Za-z0-9 ()._-]{1,16}$/)
  .filter((name) => name.trim().length > 0)
  .map((name) => name.trim());
const localFile = fc.record({
  type: fc.constant("localFile" as const),
  path: retainedPath,
  name: fileName,
  mimeType: fc.option(fc.constantFrom("application/pdf", "text/plain", "image/png"), { nil: undefined }),
  sizeBytes: fc.option(fc.nat({ max: 64 * 1024 * 1024 }), { nil: undefined }),
});
const prompt = fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ,.?]{0,40}$/).map((text) => text.trim())
  .filter(Boolean);

function filesOf(parts: readonly AppServerThreadMessagePart[] | undefined) {
  return (parts ?? []).filter((part) => part.type === "file");
}

describe("Codex file references", () => {
  // Rule: Codex echoes back exactly what PwrAgent sent. The operator sees
  // their own words, and each sent file as a file part with its retained
  // path and declared type, never PwrAgent's generated file list.
  it("reads a sent turn's echo back as the operator's text and its files", async () => {
    await fc.assert(fc.asyncProperty(prompt, fc.array(localFile, { minLength: 1, maxLength: 4 }), async (text, files) => {
      const content = await prepareCodexUserInput({
        input: [{ type: "text", text }, ...files as AppServerLocalFileInputItem[]],
      });
      const echoed = buildMessageContent({ type: "userMessage", id: "user-1", content });

      expect(echoed.text).toBe(text);
      expect(echoed.parts?.filter((part) => part.type === "text")).toEqual([{ type: "text", text }]);
      expect(filesOf(echoed.parts)).toEqual(files.map((file) => ({
        type: "file",
        name: file.name,
        path: file.path,
        ...(file.mimeType ? { mimeType: file.mimeType } : {}),
      })));
    }));
  });

  it("reads the shrunk counterexample that showed the preamble and lost the file", async () => {
    const file = { type: "localFile" as const, path: "/profiles/test/state/thread-assets/a.pdf", name: "(" };
    const content = await prepareCodexUserInput({ input: [{ type: "text", text: "a" }, file] });
    expect(buildMessageContent({ type: "userMessage", id: "user-1", content })).toEqual({
      text: "a",
      parts: [{ type: "text", text: "a" }, { type: "file", name: "(", path: file.path }],
    });
  });

  it("keeps a Codex app mention out of the files", () => {
    const echoed = buildMessageContent({
      type: "userMessage",
      id: "user-1",
      content: [
        { type: "text", text: "Ask the calendar" },
        { type: "mention", name: "Calendar", path: "app://calendar" },
      ],
    });
    expect(filesOf(echoed.parts)).toEqual([]);
  });
});

describe("ACP file references", () => {
  // Rule: an ACP agent replays each sent file as PwrAgent's reference block;
  // the transcript shows that file, with its retained path, in its place.
  it("turns each reference block back into its file, leaving the operator's text", () => {
    fc.assert(fc.property(
      prompt,
      localFile,
      fc.option(fc.stringMatching(/^[A-Za-z0-9 ]{1,30}$/), { nil: undefined }),
      fc.option(prompt, { nil: undefined }),
      (before, file, preview, after) => {
        const block = formatAcpLocalFileReference({
          ...file,
          ...(preview ? { textPreview: preview } : {}),
        });
        const extracted = extractAcpLocalFileReferences([before, block, after].filter(Boolean).join("\n"));

        expect(extracted.text).toBe([before, after].filter(Boolean).join("\n"));
        expect(extracted.files).toEqual([{
          type: "file",
          name: file.name,
          path: file.path,
          ...(file.mimeType ? { mimeType: file.mimeType } : {}),
        }]);
      },
    ));
  });

  it("does not add a file the message already records by path", () => {
    const file = { type: "localFile" as const, path: "/profiles/test/state/thread-assets/a/b.pdf", name: "b.pdf" };
    const parts = withAcpLocalFileReferenceParts([
      { type: "text", text: `Read this\n${formatAcpLocalFileReference(file)}` },
      { type: "file", name: "b.pdf", path: file.path, mimeType: "application/pdf" },
    ]);
    expect(parts).toEqual([
      { type: "text", text: "Read this" },
      { type: "file", name: "b.pdf", path: file.path, mimeType: "application/pdf" },
    ]);
  });
});

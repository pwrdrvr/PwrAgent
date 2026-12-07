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
import { messageContentFromUserItem } from "../../renderer/src/lib/useThreadSessionState";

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
  it("preserves audio references and their order in live and replayed user messages", () => {
    const inputs = [
      { type: "audio", fileId: "file-clip" },
      { type: "text", text: "Listen" },
      { type: "localAudio", path: "/owner/clip.wav" },
      { type: "audio", url: "https://example.org/clip.wav" },
    ];
    const expected = [
      { type: "file", name: "Audio attachment", audio: { fileId: "file-clip" } },
      inputs[1],
      { type: "file", name: "clip.wav", path: "/owner/clip.wav", audio: {} },
      { type: "file", name: "Audio attachment", audio: { url: "https://example.org/clip.wav" } },
    ];
    for (const normalize of [buildMessageContent, messageContentFromUserItem]) {
      expect(normalize({ type: "userMessage", content: inputs })).toEqual({ parts: expected, text: "Listen" });
      expect(normalize({ type: "userMessage", content: inputs.slice(0, 1) })).toEqual({
        parts: expected.slice(0, 1), text: "",
      });
    }
  });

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

  it("keeps the type of a file whose name contains the list's separator", async () => {
    // Splitting the generated list at the first ": " read "plan.pdf: <path>" as the path.
    const file = { type: "localFile" as const, path: "/assets/ .pdf", name: "Q3: plan.pdf", mimeType: "application/pdf" };
    const content = await prepareCodexUserInput({ input: [file] });
    expect(filesOf(buildMessageContent({ type: "userMessage", id: "user-1", content }).parts))
      .toEqual([{ type: "file", name: "Q3: plan.pdf", path: file.path, mimeType: "application/pdf" }]);
  });

  // Rule: a live echo and a later read of the same Codex message show the
  // same files, and neither shows PwrAgent's generated list.
  it("shows the same files live and after a read", async () => {
    const awkwardName = fc.oneof(
      fileName,
      fc.constantFrom("Q3: plan.pdf", "a (b).pdf", "x: /y.pdf", "two\nlines.pdf"),
    );
    const item = fc.oneof(
      fc.record({ type: fc.constant("text" as const), text: fc.string({ maxLength: 20 }) }),
      fc.record({
        type: fc.constant("localFile" as const),
        path: retainedPath,
        name: fc.option(awkwardName, { nil: undefined }),
        mimeType: fc.option(fc.constantFrom("application/pdf", "text/plain"), { nil: undefined }),
        textPreview: fc.option(fc.string({ maxLength: 30 }), { nil: undefined }),
      }),
    );
    await fc.assert(fc.asyncProperty(fc.array(item, { maxLength: 4 }), fc.boolean(), async (input, appMention) => {
      const content: unknown[] = await prepareCodexUserInput({ input: input as AppServerLocalFileInputItem[] });
      if (appMention) content.push({ type: "mention", name: "Calendar", path: "app://calendar" });
      const echoed = { type: "userMessage", id: "user-1", content };
      const read = buildMessageContent(echoed);
      const live = messageContentFromUserItem(echoed);
      const sent = input.filter((entry) => entry.type === "localFile");

      expect(filesOf(live.parts)).toEqual(filesOf(read.parts));
      expect(filesOf(read.parts).map((part) => part.type === "file" ? [part.path, part.mimeType] : []))
        .toEqual(sent.map((file) => [file.path, file.mimeType]));
      expect([read.text, live.text].join("\n")).not.toContain("Files attached or referenced from PwrAgent");
    }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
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

  // Rule: however the agent's replay joins the prompt's text blocks (folded
  // with a newline, streamed into one message with no separator, or split
  // before a heading), every sent file comes back as its file part and none
  // of the reference text is left in the message.
  it("recovers every sent file whatever joins the replayed blocks", () => {
    fc.assert(fc.property(
      prompt,
      fc.array(localFile, { minLength: 1, maxLength: 3 }),
      fc.constantFrom("\n", "", "\n\n"),
      (text, files, joiner) => {
        const blocks = [text, ...files.map((file) => formatAcpLocalFileReference(file))];
        const parts = withAcpLocalFileReferenceParts([{ type: "text", text: blocks.join(joiner) }]);

        expect(parts.filter((part) => part.type === "text")).toEqual([{ type: "text", text }]);
        expect(filesOf(parts)).toEqual(files.map((file) => ({
          type: "file",
          name: file.name,
          path: file.path,
          ...(file.mimeType ? { mimeType: file.mimeType } : {}),
        })));
      },
    ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
  });

  it("recovers a file the replay streamed onto the end of the prompt", () => {
    // Line-anchored parsing left "A[Local file reference: ...]" as text.
    const file = { type: "localFile" as const, path: "/profiles/test/state/thread-assets/_.pdf", name: "A" };
    expect(withAcpLocalFileReferenceParts([{ type: "text", text: `A${formatAcpLocalFileReference(file)}` }]))
      .toEqual([{ type: "text", text: "A" }, { type: "file", name: "A", path: file.path }]);
  });

  it("reads a long line of unclosed reference prefixes in linear time", () => {
    // The nested lazy regex backtracked cubically: 40,000 characters took
    // 4.6 s on the renderer thread, so this case cannot finish on it.
    const text = "[Local file reference: a (/".repeat(4_000);
    expect(extractAcpLocalFileReferences(text)).toEqual({ files: [], text });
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

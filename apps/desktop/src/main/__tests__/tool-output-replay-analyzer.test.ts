import type { AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";
import { describe, expect, it } from "vitest";
import { analyzeNormalizedToolReplay } from "../app-server/tool-output-replay-analyzer";

describe("normalized tool-output replay analyzer", () => {
  it("classifies structured MCP output and proposes targeted pagination", () => {
    const analysis = analyzeNormalizedToolReplay({
      analyzedAt: 1_800_000_000_000,
      backend: "codex",
      complete: true,
      pages: [replayWithDetail({
        displayCommand: "mcp__github__search({\"query\":\"is:open\"})",
        output: JSON.stringify({
          items: Array.from({ length: 2_500 }, (_, id) => ({ id })),
        }),
        source: "tool",
      })],
      threadId: "thread-mcp",
    });

    expect(analysis.invocations[0]).toMatchObject({
      category: "mcp",
      itemId: "detail-1",
      noisy: true,
      source: "history",
    });
    expect(analysis.invocations[0]?.suggestedPrompt).toContain(
      "request only targeted fields and use pagination",
    );
    expect(analysis.invocations[0]?.suggestedPrompt).toContain(
      "mcp__github__search",
    );
  });

  it("marks compacted and truncated replay coverage incomplete", () => {
    const compacted = replayWithDetail({
      displayCommand: "sed -n '1,10000p' giant.log",
      label: "Output compacted out of context",
      source: "shell",
    });
    const truncated = replayWithDetail({
      displayCommand: "rg error .",
      output: `${"match\n".repeat(900)}output truncated`,
      source: "shell",
    });
    const analysis = analyzeNormalizedToolReplay({
      analyzedAt: 1_800_000_000_000,
      backend: "codex",
      complete: true,
      pages: [compacted, truncated],
      threadId: "thread-partial",
    });

    expect(analysis.coverage).toMatchObject({
      completeness: "partial",
      missingOutputCount: 1,
      pageCount: 2,
    });
    expect(analysis.coverage.explanation).toContain("lower bound");
    expect(analysis.invocations.map((entry) => entry.outputState)).toEqual([
      "compacted",
      "truncated",
    ]);
  });

  it("uses the configured large-output threshold for replay findings", () => {
    const replay = replayWithDetail({
      displayCommand: "sed -n '1,5000p' build.log",
      output: "x".repeat(12_000),
      source: "shell",
    });

    const defaultAnalysis = analyzeNormalizedToolReplay({
      analyzedAt: 1_800_000_000_000,
      backend: "codex",
      complete: true,
      pages: [replay],
      threadId: "thread-default-threshold",
    });
    const tunedAnalysis = analyzeNormalizedToolReplay({
      analyzedAt: 1_800_000_000_000,
      backend: "codex",
      complete: true,
      largeOutputThresholdChars: 10_000,
      pages: [replay],
      threadId: "thread-tuned-threshold",
    });

    expect(defaultAnalysis.invocations[0]?.noisy).toBe(false);
    expect(tunedAnalysis.invocations[0]).toMatchObject({
      noisy: true,
      noisyReason: "broad-file-read",
    });
  });

  it("attributes inherited normalized replay to a fork with idempotent IDs", () => {
    const inheritedReplay = replayWithDetail({
      displayCommand: "cat inherited-build.log",
      output: "x".repeat(5_000),
      source: "shell",
    });
    const params = {
      analyzedAt: 1_800_000_000_000,
      backend: "codex" as const,
      complete: true,
      pages: [inheritedReplay, inheritedReplay],
      threadId: "fork-thread-id",
    };
    const first = analyzeNormalizedToolReplay(params);
    const second = analyzeNormalizedToolReplay(params);

    expect(first.invocations[0]).toMatchObject({
      threadId: "fork-thread-id",
      turnId: "inherited-turn",
    });
    expect(first.invocations).toHaveLength(1);
    expect(first.coverage.entryCount).toBe(1);
    expect(second.invocations[0]?.invocationId)
      .toBe(first.invocations[0]?.invocationId);
  });

  it("flags duplicate image reads, duplicate file reads, and 5s file-read polling in replay history", () => {
    const baseTime = 1_700_000_000_000;
    const imageUrl = `data:image/png;base64,${"C".repeat(250_000)}`;
    const page: AppServerThreadReplay = {
      entries: [
        // Two identical image reads (oversized + duplicate).
        {
          type: "activity",
          id: "img-1",
          createdAt: baseTime,
          status: "completed",
          summary: "Read chart.png",
          details: [{
            id: "d-img-1",
            kind: "read",
            label: "Read chart.png",
            path: "/repo/chart.png",
            images: [{ type: "image", url: imageUrl, alt: "chart.png" }],
          }],
        },
        {
          type: "activity",
          id: "img-2",
          createdAt: baseTime + 10_000,
          status: "completed",
          summary: "Read chart.png",
          details: [{
            id: "d-img-2",
            kind: "read",
            label: "Read chart.png",
            path: "/repo/chart.png",
            images: [{ type: "image", url: imageUrl, alt: "chart.png" }],
          }],
        },
        // 5s file-read polling on scratchpad/out.txt.
        ...Array.from({ length: 5 }, (_, index) => ({
          type: "activity" as const,
          id: `poll-${index}`,
          createdAt: baseTime + 20_000 + index * 5_000,
          status: "completed" as const,
          summary: "Read out.txt",
          details: [{
            id: `d-poll-${index}`,
            kind: "read" as const,
            label: `lines ${index * 10 + 1}-${index * 10 + 10}`,
            path: "/tmp/scratchpad/out.txt",
            markdown: "still waiting",
          }],
        })),
        // 3 identical file reads without an intervening write.
        ...Array.from({ length: 3 }, (_, index) => ({
          type: "activity" as const,
          id: `dup-${index}`,
          createdAt: baseTime + 100_000 + index * 1_000,
          status: "completed" as const,
          summary: "Read app.ts",
          details: [{
            id: `d-dup-${index}`,
            kind: "read" as const,
            label: "Read app.ts",
            path: "/repo/src/app.ts",
            markdown: "export const ok = true;",
          }],
        })),
      ],
      messages: [],
      pagination: { hasPreviousPage: false, supportsPagination: true },
    };

    const analysis = analyzeNormalizedToolReplay({
      analyzedAt: baseTime + 200_000,
      backend: "claude",
      complete: true,
      pages: [page],
      threadId: "thread-bloat-replay",
    });

    const byItem = new Map(analysis.invocations.map((inv) => [inv.itemId, inv]));
    expect(byItem.get("d-img-1")).toMatchObject({ noisy: true, noisyReason: "duplicate-image-read" });
    expect(byItem.get("d-img-2")).toMatchObject({ noisy: true, noisyReason: "duplicate-image-read" });
    expect(byItem.get("d-poll-4")).toMatchObject({ noisy: true, noisyReason: "repeat-file-read-polling" });
    expect(byItem.get("d-dup-2")).toMatchObject({ noisy: true, noisyReason: "duplicate-file-read" });
  });

  it("keeps suggestedPrompt bounded when deduplicating raw data: image URLs and preserves polling priority after late reads", () => {
    const baseTime = 1_750_000_000_000;
    const dataUrl = `data:image/png;base64,${"A".repeat(220_000)}`;
    const page: AppServerThreadReplay = {
      entries: [
        {
          type: "activity",
          id: "inline-img-1",
          createdAt: baseTime,
          status: "completed",
          summary: "Image",
          details: [{ id: "d-inline-1", kind: "read", label: "Image", images: [{ type: "image", url: dataUrl }] }],
        },
        {
          type: "activity",
          id: "inline-img-2",
          createdAt: baseTime + 1_000,
          status: "completed",
          summary: "Image",
          details: [{ id: "d-inline-2", kind: "read", label: "Image", images: [{ type: "image", url: dataUrl }] }],
        },
        // 5-read polling burst followed by a single read 10 minutes later on the same range.
        ...Array.from({ length: 5 }, (_, index) => ({
          type: "activity" as const,
          id: `burst-${index}`,
          createdAt: baseTime + 10_000 + index * 5_000,
          status: "completed" as const,
          summary: "Read out.txt",
          details: [{
            id: `d-burst-${index}`,
            kind: "read" as const,
            label: "Read out.txt",
            path: "/tmp/out.txt",
            markdown: "running",
          }],
        })),
        {
          type: "activity",
          id: "burst-late",
          createdAt: baseTime + 10 * 60 * 1_000,
          status: "completed",
          summary: "Read out.txt",
          details: [{
            id: "d-burst-late",
            kind: "read",
            label: "Read out.txt",
            path: "/tmp/out.txt",
            markdown: "done",
          }],
        },
      ],
      messages: [],
      pagination: { hasPreviousPage: false, supportsPagination: true },
    };

    const analysis = analyzeNormalizedToolReplay({
      analyzedAt: baseTime + 11 * 60 * 1_000,
      backend: "claude",
      complete: true,
      pages: [page],
      threadId: "thread-data-url-and-priority",
    });

    const byItem = new Map(analysis.invocations.map((inv) => [inv.itemId, inv]));
    expect(byItem.get("d-inline-1")?.noisyReason).toBe("duplicate-image-read");
    expect((byItem.get("d-inline-1")?.suggestedPrompt ?? "").length).toBeLessThan(2_000);
    expect(byItem.get("d-inline-1")?.suggestedPrompt).not.toContain("data:image/png;base64");
    expect(byItem.get("d-burst-0")?.noisyReason).toBe("repeat-file-read-polling");
    expect(byItem.get("d-burst-4")?.noisyReason).toBe("repeat-file-read-polling");
    expect(byItem.get("d-burst-late")?.noisyReason).toBe("duplicate-file-read");
  });

  it("deduplicates overlapping replay pages, hashes pathless data-URL screenshots over alt text, and preserves MCP category for image-returning MCP tools", () => {
    const baseTime = 1_760_000_000_000;
    const shotA = `data:image/png;base64,${"A".repeat(12_000)}`;
    const shotB = `data:image/png;base64,${"B".repeat(12_000)}`;

    // 1. Overlapping pages with the same single image read + 2 file reads must NOT double-count.
    const overlapPage: AppServerThreadReplay = {
      entries: [
        {
          type: "activity",
          id: "single-img",
          createdAt: baseTime,
          status: "completed",
          summary: "Read logo.png",
          details: [{
            id: "d-single-img",
            kind: "read",
            label: "Read logo.png",
            path: "/repo/logo.png",
            images: [{ type: "image", url: shotA, alt: "logo.png" }],
          }],
        },
        {
          type: "activity",
          id: "file-read-1",
          createdAt: baseTime + 1_000,
          status: "completed",
          summary: "Read index.ts",
          details: [{ id: "d-file-1", kind: "read", label: "Read index.ts", path: "/repo/index.ts", markdown: "export {};" }],
        },
        {
          type: "activity",
          id: "file-read-2",
          createdAt: baseTime + 2_000,
          status: "completed",
          summary: "Read index.ts",
          details: [{ id: "d-file-2", kind: "read", label: "Read index.ts", path: "/repo/index.ts", markdown: "export {};" }],
        },
      ],
      messages: [],
      pagination: { hasPreviousPage: false, supportsPagination: true },
    };
    const overlapAnalysis = analyzeNormalizedToolReplay({
      analyzedAt: baseTime + 5_000,
      backend: "claude",
      complete: true,
      pages: [overlapPage, overlapPage],
      threadId: "thread-overlap-dedupe",
    });
    expect(overlapAnalysis.invocations).toHaveLength(3);
    expect(overlapAnalysis.invocations.every((inv) => !inv.noisy)).toBe(true);

    // 2. Pathless MCP image-returning screenshots sharing alt text: distinct captures stay clean,
    // identical capture is flagged duplicate-image-read, and MCP category/command attribution is preserved.
    const mcpPage: AppServerThreadReplay = {
      entries: [
        {
          type: "activity",
          id: "mcp-shot-1",
          createdAt: baseTime,
          status: "completed",
          summary: "browser_take_screenshot",
          details: [{
            id: "d-mcp-shot-1",
            kind: "command",
            label: "browser_take_screenshot",
            command: {
              displayCommand: "mcp__playwright__browser_take_screenshot()",
              exitCode: 0,
              output: "ok",
              source: "tool",
            },
            images: [{ type: "image", url: shotA, alt: "browser_take_screenshot" }],
          }],
        },
        {
          type: "activity",
          id: "mcp-shot-2",
          createdAt: baseTime + 1_000,
          status: "completed",
          summary: "browser_take_screenshot",
          details: [{
            id: "d-mcp-shot-2",
            kind: "command",
            label: "browser_take_screenshot",
            command: {
              displayCommand: "mcp__playwright__browser_take_screenshot()",
              exitCode: 0,
              output: "ok",
              source: "tool",
            },
            images: [{ type: "image", url: shotB, alt: "browser_take_screenshot" }],
          }],
        },
        {
          type: "activity",
          id: "mcp-shot-3",
          createdAt: baseTime + 2_000,
          status: "completed",
          summary: "browser_take_screenshot",
          details: [{
            id: "d-mcp-shot-3",
            kind: "command",
            label: "browser_take_screenshot",
            command: {
              displayCommand: "mcp__playwright__browser_take_screenshot()",
              exitCode: 0,
              output: "ok",
              source: "tool",
            },
            images: [{ type: "image", url: shotA, alt: "browser_take_screenshot" }],
          }],
        },
      ],
      messages: [],
      pagination: { hasPreviousPage: false, supportsPagination: true },
    };
    const mcpAnalysis = analyzeNormalizedToolReplay({
      analyzedAt: baseTime + 10_000,
      backend: "claude",
      complete: true,
      pages: [mcpPage],
      threadId: "thread-mcp-screenshots-replay",
    });
    const byId = new Map(mcpAnalysis.invocations.map((inv) => [inv.itemId, inv]));
    expect(byId.get("d-mcp-shot-1")).toMatchObject({
      category: "mcp",
      toolName: "mcpToolCall",
      noisy: true,
      noisyReason: "duplicate-image-read",
    });
    expect(byId.get("d-mcp-shot-1")?.normalizedCommand).toContain("mcp__playwright__browser_take_screenshot");
    expect(byId.get("d-mcp-shot-2")).toMatchObject({
      category: "mcp",
      toolName: "mcpToolCall",
      noisy: false,
    });
    expect(byId.get("d-mcp-shot-3")).toMatchObject({
      category: "mcp",
      toolName: "mcpToolCall",
      noisy: true,
      noisyReason: "duplicate-image-read",
    });
  });
});

function replayWithDetail(params: {
  displayCommand: string;
  label?: string;
  output?: string;
  source: "agent" | "shell" | "tool";
}): AppServerThreadReplay {
  return {
    entries: [{
      type: "activity",
      id: `activity-${params.displayCommand.slice(0, 8)}`,
      createdAt: 1_700_000_000_000,
      status: "completed",
      summary: "Tool call",
      details: [{
        id: "detail-1",
        kind: "command",
        label: params.label ?? params.displayCommand,
        status: "completed",
        command: {
          displayCommand: params.displayCommand,
          exitCode: 0,
          ...(params.output !== undefined ? { output: params.output } : {}),
          source: params.source,
        },
      }],
      turn: {
        id: "inherited-turn",
        status: "completed",
        completedAt: 1_700_000_000_100,
      },
    }],
    messages: [],
    pagination: {
      hasPreviousPage: false,
      supportsPagination: true,
    },
  };
}

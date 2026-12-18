import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmbeddingService, createEmbeddingSpace } from "@pwragent/owner-core/embeddings";
import { embeddingAgentTool } from "../agent-tools/pwragent-embeddings-tool";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import { AgentToolRouter } from "../agent-tools/agent-tool-router";
import { describeScriptSdk } from "../scripts/script-sdk";

const caller = { backend: "codex", threadId: "test", turnId: "turn", transport: "mcp" } as const;
let root: string;
let inputsFile: string;
let outputFile: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "embedding-files-"));
  inputsFile = join(root, "inputs.jsonl");
  outputFile = join(root, "results.jsonl");
});
afterEach(async () => rm(root, { recursive: true, force: true }));

function fixture(local = true, fullAccess = true) {
  const space = createEmbeddingSpace({
    provider: local ? "local" : "openai", locality: local ? "local" : "external",
    dimensions: 2, model: "test", configVersion: "1", queryPrefix: "q: ", documentPrefix: "",
  }, "example");
  const embed = vi.fn(async (inputs: readonly string[]) => ({
    vectors: inputs.map(text => [text.length, 1]), inputTokens: inputs.length,
  }));
  const service = createEmbeddingService(() => ({ space, embed }));
  const access = vi.fn(async () => ({ allowedRoots: [root], deniedRoots: [join(root, "denied")] }));
  const tool = embeddingAgentTool(service, async () => fullAccess, access)!;
  return { space, tool, embed, access };
}

describe("embeddings_embed file handoff", () => {
  it("keeps script-prepared chunks and vectors out of the reply and preserves order across both batch limits", async () => {
    const { tool, embed, space } = fixture();
    const items = Array.from({ length: 500 }, (_, i) => "synthetic " + "x".repeat(i < 20 ? 3900 : i));
    await writeFile(inputsFile, items.map(text => JSON.stringify(text)).join("\n"));
    const result = await new AgentToolRouter([tool]).handleMcpToolCall({
      ...caller, tool: tool.name, args: { purpose: "query", inputsFile, outputFile },
    });
    expect(result.structuredContent).toMatchObject({ count: items.length, spaceId: space.id, usage: { inputTokens: items.length } });
    expect(JSON.stringify(result)).not.toMatch(/synthetic|vectors/);
    const inputs = embed.mock.calls.flatMap(([texts]) => texts);
    expect(inputs).toEqual(items.map(text => "q: " + text));
    for (const [texts] of embed.mock.calls) {
      expect(texts.length).toBeLessThanOrEqual(16);
      expect(Buffer.byteLength(texts.join(""))).toBeLessThanOrEqual(32_768);
    }
    const rows = (await readFile(outputFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(rows).toEqual(inputs.map((text, index) => ({ index, vector: [text.length, 1], spaceId: space.id })));
  });

  it("accepts JSON arrays and a new JSON destination, never overwriting a previous result", async () => {
    const { tool, embed } = fixture();
    const args = { purpose: "document", inputsFile: join(root, "input.json"), outputFile: join(root, "out.json") };
    await writeFile(args.inputsFile, JSON.stringify(["first", "second"]));
    expect(await tool.dispatch(args, caller)).toMatchObject({ ok: true });
    expect(JSON.parse(await readFile(args.outputFile, "utf8"))).toMatchObject({ vectors: [[5, 1], [6, 1]] });
    expect(await tool.dispatch(args, caller)).toMatchObject({ ok: false });
    expect(embed).toHaveBeenCalledOnce();
  });

  it("only grants file I/O to local Full Access agent turns, independently of inline grants", async () => {
    await writeFile(inputsFile, '"fixture"');
    for (const local of [false, true]) for (const fullAccess of [false, true]) {
      for (const script of [false, true]) for (const turn of [false, true]) {
        if (local && fullAccess && !script && turn) continue;
        const { tool, embed, access } = fixture(local, fullAccess);
        const context = { ...caller, turnId: turn ? "turn" : undefined, source: script ? "script" as const : undefined };
        const result = await tool.dispatch({ purpose: "document", inputsFile, outputFile }, context);
        expect(result.ok).toBe(false);
        expect(access).not.toHaveBeenCalled();
        expect(embed).not.toHaveBeenCalled();
      }
    }
  });

  it("rejects invalid destinations, oversized batches and late invalid rows before embedding", async () => {
    const { tool, embed } = fixture();
    const args = { purpose: "query", inputsFile, outputFile };
    await writeFile(inputsFile, '"test"');
    for (const invalid of [{ inputs: ["test"] }, { outputFile: undefined }, { outputFile: inputsFile },
      { outputFile: join(root, "denied", "output.json") }, { inputsFile: "relative" },
      { expectedSpaceId: "stale" }]) {
      expect(await tool.dispatch({ ...args, ...invalid }, caller)).toMatchObject({ ok: false });
    }
    for (const text of ['"ok"\n'.repeat(501), '"ok"\n'.repeat(20) + '"   "', JSON.stringify("ü".repeat(2048)), '["text"]']) {
      await writeFile(inputsFile, text);
      expect(await tool.dispatch(args, caller)).toMatchObject({ ok: false });
    }
    expect(embed).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual(["inputs.jsonl"]);
  });

  it("discards partial output after cancellation or a provider failure", async () => {
    await writeFile(inputsFile, '"item"\n'.repeat(40));
    for (const cancel of [true, false]) {
      const { tool, embed } = fixture();
      const controller = new AbortController();
      embed.mockImplementationOnce(async inputs => ({ vectors: inputs.map(() => [1, 2]), inputTokens: 1 }))
        .mockImplementationOnce(async () => {
          if (cancel) controller.abort();
          throw new Error("private input");
        });
      const result = await tool.dispatch({ purpose: "document", inputsFile, outputFile }, { ...caller, signal: controller.signal });
      expect(result).toMatchObject({ ok: false, code: cancel ? "cancelled" : "unavailable" });
      expect(embed).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(result)).not.toContain("private input");
      expect(await readdir(root)).toEqual(["inputs.jsonl"]);
    }
  });

  it("rejects overlapping file jobs, preserves a concurrent writer and releases the slot for retry", async () => {
    const { tool, embed } = fixture();
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    embed.mockImplementationOnce(async () => {
      started.resolve();
      await resume.promise;
      return { vectors: [[1, 2]], inputTokens: 1 };
    });
    await writeFile(inputsFile, '"item"');
    const args = { purpose: "document", inputsFile, outputFile };
    const first = tool.dispatch(args, caller);
    await started.promise;
    try {
      expect(await tool.dispatch(args, caller)).toMatchObject({ ok: false, code: "busy" });
      await writeFile(outputFile, "other writer");
    } finally {
      resume.resolve();
    }
    expect(await first).toMatchObject({ ok: false });
    expect(await readFile(outputFile, "utf8")).toBe("other writer");
    expect(await tool.dispatch({ ...args, outputFile: join(root, "retry.jsonl") }, caller)).toMatchObject({ ok: true });
  });

  it("keeps file paths out of sandboxed scripts and preserves their inline calls", async () => {
    const { tool, access } = fixture();
    const sdk = describeScriptSdk(new AgentToolRouter([tool]).buildMcpTools(), [tool.name]);
    expect(sdk).toMatchObject({ inputSchema: { required: ["purpose", "inputs"] } });
    expect(JSON.stringify(sdk)).not.toMatch(/inputsFile|outputFile/);
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => [{ id: "embeddings", router: new AgentToolRouter([tool]) }],
      authorizeToolCall: async () => null, resolveCallContext: () => caller,
    });
    try {
      const signal = new AbortController().signal;
      await expect(server.callFromScript(caller, tool.name, { purpose: "document", inputsFile, outputFile }, signal))
        .rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
      await expect(server.callFromScript(caller, tool.name, { purpose: "document", inputs: ["abc"] }, signal))
        .resolves.toMatchObject({ vectors: [[3, 1]] });
      expect(access).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });
});

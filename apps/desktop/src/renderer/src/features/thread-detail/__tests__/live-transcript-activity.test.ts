import { describe, expect, it } from "vitest";
import type { AppServerThreadActivityDetail } from "@pwragent/shared/contracts/normalized-app-server";
import { formatCommandLabel } from "@pwragent/shared/command-action-labels";
import {
  appendCommandOutputDelta,
  buildFileChangePatchDetails,
  buildFileChangePatchEntry,
  buildLiveToolDetails,
  buildTaskMonitorUsageActivityEntry,
  buildTokenUsageActivityEntry,
  buildTurnUsageActivityEntryFromLine,
  mergeActivityDetails,
  mergeCoalescedActivityDetails,
  mergeCommandDetail,
  reconcileActivityOutputFiles,
  summarizeLiveActivity,
} from "../live-transcript-activity";

describe("buildLiveToolDetails", () => {
  it("renders native imageView only with images retained by main and merges repeated completions", () => {
    const item = { type: "imageView", id: "native-view", path: "/tmp/native.png" };
    const image = { type: "image" as const, url: "pwragent-image://file/retained", sourceUrl: "file:///tmp/native.png", alt: "native.png" };
    expect(buildLiveToolDetails(item)[0]).not.toHaveProperty("images");
    expect(buildLiveToolDetails(item, undefined, "item/started")[0].status).toBe("in_progress");
    const completed = buildLiveToolDetails(item, [image], "item/completed");
    expect(completed[0]).toMatchObject({ id: item.id, label: "View image: /tmp/native.png", images: [image], status: "completed" });
    expect(mergeActivityDetails(completed, completed)).toEqual(completed);
    expect(buildLiveToolDetails(item, [], "item/completed")[0]).toMatchObject({ status: "completed" });
    expect(buildLiveToolDetails(item, [], "item/completed")[0]).not.toHaveProperty("images");
  });

  it("surfaces Codex function call activity while reviews run", () => {
    const details = buildLiveToolDetails({
      type: "functionCall",
      call_id: "call-1",
      name: "exec_command",
      status: "completed",
      arguments: {
        cmd: "git diff main",
      },
      output: "diff --git a/app.ts b/app.ts",
    });

    expect(details).toEqual([
      {
        id: "call-1",
        kind: "command",
        label: "git diff main",
        status: "completed",
        command: expect.objectContaining({
          displayCommand: "git diff main",
          rawCommand: "git diff main",
        }),
      },
    ]);
  });

  it("surfaces review read/search function calls as live activity", () => {
    const details = buildLiveToolDetails({
      type: "functionCall",
      call_id: "call-search",
      name: "search_query",
      status: "inProgress",
      arguments: {
        query: "review/start app server",
      },
    });

    expect(details).toEqual([
      {
        id: "call-search",
        kind: "read",
        label: "search query: review/start app server",
        status: "in_progress",
      },
    ]);
  });

  it("labels Codex command searches with the query instead of the root path", () => {
    const details = buildLiveToolDetails({
      type: "commandExecution",
      id: "command-search",
      status: "completed",
      command: "rg -n -i 'grok' .",
      commandActions: [
        {
          type: "search",
          command: "rg -n -i 'grok' .",
          query: "grok",
          path: ".",
        },
      ],
    });

    expect(details).toEqual([
      {
        id: "command-search",
        kind: "read",
        label: 'Searched "grok"',
        status: "completed",
        command: expect.objectContaining({
          displayCommand: "rg -n -i 'grok' .",
          rawCommand: "rg -n -i 'grok' .",
        }),
      },
    ]);
    expect(summarizeLiveActivity(details)).toBe('Searched "grok"');
  });

  it("keeps a described command on one direct activity row", () => {
    const description = "Inspect Grok 4.5 model cache entry";
    const command = "python3 - <<'PY'\nprint('Grok 4.5')\nPY";
    const details = buildLiveToolDetails({
      type: "commandExecution",
      id: "run-terminal-1",
      status: "completed",
      command,
      commandActions: [
        {
          type: "unknown",
          name: description,
        },
      ],
      data: {
        output: "Grok 4.5",
      },
    });

    expect(details).toEqual([
      {
        id: "run-terminal-1",
        kind: "command",
        label: description,
        status: "completed",
        command: expect.objectContaining({
          displayCommand: command,
          rawCommand: command,
          output: "Grok 4.5",
        }),
      },
    ]);
    expect(summarizeLiveActivity(details)).toBe(description);
  });

  it("keeps completion status on the web search rather than its result links", () => {
    const details = buildLiveToolDetails({
      type: "webSearch",
      id: "web-search-1",
      toolName: "search_web",
      status: "completed",
      arguments: {
        query: "Grok 4.5 pricing",
      },
      sources: [
        {
          title: "Grok 4.5",
          url: "https://x.ai/news/grok-4-5",
        },
      ],
    });

    expect(details).toEqual([
      {
        id: "web-search-1",
        kind: "read",
        label: "Searched Web: Grok 4.5 pricing",
        status: "completed",
      },
      {
        id: "web-search-1-source-1",
        kind: "read",
        label: "Grok 4.5",
        url: "https://x.ai/news/grok-4-5",
      },
    ]);
  });

  it("uses a quiet search label when Codex only identifies the root path", () => {
    const details = buildLiveToolDetails({
      type: "commandExecution",
      id: "command-search-root",
      status: "completed",
      command: "rg --files .",
      commandActions: [
        {
          type: "search",
          command: "rg --files .",
          query: null,
          path: ".",
        },
      ],
    });

    expect(details[0]?.label).toBe("Searched");
  });

  it("surfaces collaboration agent activity from live tool items", () => {
    const details = buildLiveToolDetails({
      type: "collabAgentToolCall",
      id: "collab-spawn-1",
      tool: "spawnAgent",
      status: "inProgress",
      senderThreadId: "parent-thread",
      receiverThreadIds: ["019e5630-b147-7980-9f33-3cd7997c235a"],
      prompt: "You are the correctness reviewer.",
      model: "gpt-5.4-mini",
      reasoningEffort: "medium",
      agentsStates: {
        "019e5630-b147-7980-9f33-3cd7997c235a": {
          status: "running",
          message: "Inspecting the diff.\nStill running reviewer output.",
        },
      },
    });

    expect(details).toEqual([
      {
        id: "collab-spawn-1",
        kind: "command",
        label: "Spawning agent 997c235a",
        status: "in_progress",
        command: expect.objectContaining({
          displayCommand: "spawnAgent 997c235a",
          output: expect.stringContaining("Prompt: You are the correctness reviewer."),
          subAgent: expect.objectContaining({
            backend: "codex",
            origin: "codex-native",
            operation: "spawn",
            model: "gpt-5.4-mini",
            reasoningEffort: "medium",
            agents: [
              expect.objectContaining({
                threadId: "019e5630-b147-7980-9f33-3cd7997c235a",
                status: "running",
              }),
            ],
          }),
        }),
      },
    ]);
    expect(details[0]?.command?.output).toContain("Still running reviewer output.");
  });

  it("streams Codex subAgentActivity reports as the rows replay builds", () => {
    const started = {
      type: "subAgentActivity", id: "started-review", kind: "started",
      agentThreadId: "worker-review", agentPath: "/root/review_savers",
    };
    const completed = { ...started, id: "completed-review", kind: "completed" };

    // Codex sends each report as item/started and again as item/completed.
    let details = mergeActivityDetails([], buildLiveToolDetails(started));
    details = mergeActivityDetails(details, buildLiveToolDetails(started));
    details = mergeActivityDetails(details, buildLiveToolDetails(completed));
    details = mergeActivityDetails(details, buildLiveToolDetails(completed));

    expect(details).toEqual([
      {
        id: "started-review",
        kind: "command",
        label: "Started review_savers",
        status: "completed",
        command: {
          displayCommand: "subAgentActivity started /root/review_savers",
          rawCommand: "subAgentActivity",
          output: "Agent: worker-review\nPath: /root/review_savers\nEvent: started",
          subAgent: {
            backend: "codex",
            origin: "codex-native",
            operation: "spawn",
            agents: [{ threadId: "worker-review", name: "review_savers", status: "running" }],
          },
        },
      },
      expect.objectContaining({
        id: "completed-review",
        label: "review_savers finished",
        command: expect.objectContaining({
          subAgent: expect.objectContaining({
            operation: "complete",
            agents: [{ threadId: "worker-review", name: "review_savers", status: "completed" }],
          }),
        }),
      }),
    ]);
    // Replay's words, not "Used 2 tools", so the header holds on read-back.
    expect(summarizeLiveActivity(details)).toBe("Started 1 agent · 1 finished");
  });

  it("streams a row per worker when parallel workers share a UUIDv7 prefix", () => {
    const workers = [
      { id: "019dde61-c9d6-70d2-9023-28669e27a63b", path: "/root/review_savers" },
      { id: "019dde61-ca10-7aa1-8a2b-4f1e2d3c4b5a", path: "" },
      { id: "019dde61-ca44-7bb3-9c3d-5a6b7c8d9e0f", path: "" },
    ];
    const items = [
      ...workers.map((worker, index) => ({
        type: "subAgentActivity", id: `started-${index}`, kind: "started",
        agentThreadId: worker.id, agentPath: worker.path,
      })),
      ...workers.map((worker, index) => ({
        type: "subAgentActivity", id: `completed-${index}`, kind: "completed",
        agentThreadId: worker.id, agentPath: worker.path,
      })),
    ];

    const details = items.reduce(
      (current, item) => mergeActivityDetails(current, buildLiveToolDetails(item)),
      [] as ReturnType<typeof buildLiveToolDetails>,
    );

    expect(details.map((detail) => detail.label)).toEqual([
      "Started review_savers",
      "Started agent 2d3c4b5a",
      "Started agent 7c8d9e0f",
      "review_savers finished",
      "Agent 2d3c4b5a finished",
      "Agent 7c8d9e0f finished",
    ]);
    expect(summarizeLiveActivity(details)).toBe("Started 3 agents · 3 finished");
  });

  it("counts input to a worker in the live summary, as replay does", () => {
    const details = [
      ...buildLiveToolDetails({
        type: "subAgentActivity", id: "started-review", kind: "started",
        agentThreadId: "worker-review", agentPath: "/root/review_savers",
      }),
      ...buildLiveToolDetails({
        type: "subAgentActivity", id: "input-review", kind: "interacted",
        agentThreadId: "worker-review", agentPath: "/root/review_savers",
      }),
    ];

    expect(details.map((detail) => detail.label)).toEqual([
      "Started review_savers",
      "Sent input to review_savers",
    ]);
    // Input is message delivery, so it is not counted as a tool.
    expect(summarizeLiveActivity(details)).toBe("Started 1 agent · Sent input to 1 agent");
    // A group of input alone still has words; the replay summarizer gives the
    // same ones.
    expect(summarizeLiveActivity(details.slice(1))).toBe("Sent input to 1 agent");
  });

  it("surfaces dynamic tool result images without adding their base64 to the label", () => {
    const details = buildLiveToolDetails({
      type: "dynamicToolCall",
      id: "pdf-render-1",
      tool: "render_messaging_pdf_pages",
      status: "completed",
      contentItems: [
        {
          type: "inputText",
          text: JSON.stringify({ pages: [{ pageNumber: 3 }] }),
        },
        {
          type: "inputImage",
          imageUrl: "data:image/png;base64,AQID",
        },
      ],
    });

    expect(details).toEqual([
      expect.objectContaining({
        id: "pdf-render-1",
        label: "render messaging pdf pages",
        command: expect.objectContaining({ output: expect.stringContaining("pageNumber") }),
        images: [
          {
            type: "image",
            url: "data:image/png;base64,AQID",
            alt: "render_messaging_pdf_pages result",
          },
        ],
      }),
    ]);
    expect(details[0]?.label).not.toContain("AQID");
  });

  it("uses MCP titles and builds expandable invocation details", () => {
    const details = buildLiveToolDetails({
      type: "mcpToolCall",
      id: "tool-node-repl",
      server: "node_repl",
      tool: "js",
      arguments: {
        title: "Inspect PwrGit profile",
        code: "await sky.get_app_state();",
      },
      status: "completed",
      durationMs: 1_170,
      result: {
        content: [
          { type: "text", text: "Visible application state" },
          { type: "image", mimeType: "image/png", data: "AQID" },
        ],
        structuredContent: {},
      },
    });

    expect(details).toEqual([
      expect.objectContaining({
        id: "tool-node-repl",
        label: "Inspect PwrGit profile (1.2s)",
        images: [
          {
            type: "image",
            url: "data:image/png;base64,AQID",
            alt: "node_repl/js result",
          },
        ],
        command: expect.objectContaining({
          source: "tool",
          rawCommand: "node_repl/js",
          durationMs: 1_170,
          displayCommand: expect.stringContaining("await sky.get_app_state();"),
          output: expect.stringContaining("Visible application state"),
        }),
      }),
    ]);
    expect(details[0]?.label).not.toContain("Visible application state");
    expect(details[0]?.label).not.toContain("AQID");
  });

  it("makes an untitled dynamic tool call expandable, and leaves an empty one alone", () => {
    const [read] = buildLiveToolDetails({
      type: "dynamicToolCall",
      id: "tool-read",
      namespace: "pwragent",
      tool: "read_thread",
      arguments: { threadId: "sample-thread" },
      status: "completed",
      success: true,
      contentItems: [{ type: "inputText", text: "{\"read\":{\"title\":\"Sample thread\"}}" }],
    });
    expect(read?.command).toEqual({
      displayCommand: "pwragent/read_thread\n{\n  \"threadId\": \"sample-thread\"\n}",
      rawCommand: "pwragent/read_thread",
      source: "tool",
      output: "{\"read\":{\"title\":\"Sample thread\"}}",
    });
    const [empty] = buildLiveToolDetails({
      type: "dynamicToolCall", id: "tool-empty", tool: "list_instances", arguments: {}, status: "completed", contentItems: [],
    });
    expect(empty).not.toHaveProperty("command");
  });

  // live-agent-messages.spec asserts this header while the search runs.
  it("summarizes a running search call as exploration though it is expandable", () => {
    const details = buildLiveToolDetails({
      type: "dynamicToolCall",
      id: "tool-search",
      toolName: "search_web",
      status: "in_progress",
      arguments: { query: "Sample protocol notes" },
    });
    expect(details[0]?.command).toBeDefined();
    expect(summarizeLiveActivity(details)).toBe("Explored 1 search");
  });

  it("uses dynamic tool titles while preserving expandable tool identity", () => {
    const details = buildLiveToolDetails({
      type: "dynamicToolCall",
      id: "tool-handoff",
      namespace: "pwragent",
      tool: "handoff_task",
      arguments: {
        title: "Design Git remotes and branches UI",
        task: "Inspect the existing implementation",
      },
      status: "completed",
      success: true,
      durationMs: 50,
      contentItems: [
        { type: "inputText", text: "Created delegated thread" },
      ],
    });

    expect(details).toEqual([
      expect.objectContaining({
        id: "tool-handoff",
        label: "Design Git remotes and branches UI (50ms)",
        command: expect.objectContaining({
          source: "tool",
          rawCommand: "pwragent/handoff_task",
          displayCommand: expect.stringMatching(
            /pwragent\/handoff_task[\s\S]*Inspect the existing implementation/,
          ),
          output: "Created delegated thread",
        }),
      }),
    ]);
  });
});

describe("appendCommandOutputDelta", () => {
  it("preserves accumulated live command output across the former character limit", () => {
    const entry = appendCommandOutputDelta(
      {
        type: "activity",
        id: "activity-1",
        summary: "Ran command",
        status: "in_progress",
        details: [
          {
            id: "cmd-1",
            kind: "command",
            label: "cat protocol-capture.json",
            command: {
              displayCommand: "cat protocol-capture.json",
              output: "start\n",
            },
          },
        ],
      },
      {
        itemId: "cmd-1",
        delta: `{"backend":"codex","captureId":"large"}${"x".repeat(80_000)}tail`,
      },
    );

    const output = entry.details[0]?.command?.output ?? "";
    expect(output === `start\n{"backend":"codex","captureId":"large"}${"x".repeat(80_000)}tail`).toBe(true);
  });
});

describe("mergeCommandDetail", () => {
  it("keeps a structured invocation when a sparse completion uses a generic command", () => {
    expect(
      mergeCommandDetail(
        {
          displayCommand:
            'grep(pattern="grok", glob="*.{ts,tsx,md,json}", head_limit=20)',
          source: "tool",
        },
        {
          displayCommand: "tool",
          source: "tool",
          output: "found 9 matches",
        },
      ),
    ).toEqual({
      displayCommand:
        'grep(pattern="grok", glob="*.{ts,tsx,md,json}", head_limit=20)',
      source: "tool",
      output: "found 9 matches",
    });
  });

  it("promotes a tool invocation to shell when a raw command arrives", () => {
    expect(
      mergeCommandDetail(
        {
          displayCommand: 'grep(pattern="grok")',
          source: "tool",
        },
        {
          displayCommand: "rg -n grok .",
          rawCommand: "rg -n grok .",
        },
      ),
    ).toEqual({
      displayCommand: "rg -n grok .",
      rawCommand: "rg -n grok .",
      source: "shell",
    });
  });

  it("keeps completed MCP invocations classified as tools", () => {
    expect(
      mergeCommandDetail(
        {
          displayCommand: "node_repl/js\n{\n  \"title\": \"Inspect profile\"\n}",
          rawCommand: "node_repl/js",
          source: "tool",
        },
        {
          displayCommand: "node_repl/js\n{\n  \"title\": \"Inspect profile\"\n}",
          rawCommand: "node_repl/js",
          source: "tool",
          output: "Visible application state",
          durationMs: 1_170,
        },
      ),
    ).toEqual({
      displayCommand: "node_repl/js\n{\n  \"title\": \"Inspect profile\"\n}",
      rawCommand: "node_repl/js",
      source: "tool",
      output: "Visible application state",
      durationMs: 1_170,
    });
  });
});

describe("mergeActivityDetails", () => {
  it("keeps a read action label when an ACP completion omits its path", () => {
    const started = buildLiveToolDetails({
      id: "read-file-1",
      type: "commandExecution",
      toolName: "read",
      status: "in_progress",
      command: "README.md",
      commandSource: "tool",
      commandActions: [
        {
          type: "read",
          path: "/repo/README.md",
          name: "README.md",
        },
      ],
    });
    const completed = buildLiveToolDetails({
      id: "read-file-1",
      type: "commandExecution",
      toolName: "read",
      status: "completed",
      command: "README.md",
      commandSource: "tool",
      commandActions: [
        {
          type: "read",
          name: "README.md",
        },
      ],
      data: {
        output: "Read lines 1-80 of 200 from README.md",
      },
    });

    const merged = mergeActivityDetails(started, completed);

    expect(merged).toEqual([
      expect.objectContaining({
        id: "read-file-1",
        kind: "read",
        label: "Read README.md",
        status: "completed",
        command: expect.objectContaining({
          displayCommand: "README.md",
          output: "Read lines 1-80 of 200 from README.md",
        }),
      }),
    ]);
    expect(summarizeLiveActivity(merged)).toBe("Read README.md");
  });

  it("keeps a web fetch label and read kind across a sparse completion", () => {
    expect(
      mergeActivityDetails(
        [
          {
            id: "web-fetch-1",
            kind: "read",
            label: "Fetched https://docs.x.ai/developers/models",
            command: {
              displayCommand:
                'web_fetch(url="https://docs.x.ai/developers/models")',
              source: "tool",
            },
            status: "in_progress",
          },
        ],
        [
          {
            id: "web-fetch-1",
            kind: "command",
            label: "tool",
            command: {
              displayCommand: "tool",
              source: "tool",
              output: "# Models",
            },
            status: "completed",
          },
        ],
      ),
    ).toEqual([
      {
        id: "web-fetch-1",
        kind: "read",
        label: "Fetched https://docs.x.ai/developers/models",
        command: {
          displayCommand:
            'web_fetch(url="https://docs.x.ai/developers/models")',
          source: "tool",
          output: "# Models",
        },
        status: "completed",
      },
    ]);
  });
});

describe("buildTokenUsageActivityEntry", () => {
  it("summarizes cached, uncached, output, reasoning, and list-price cost", () => {
    const entry = buildTokenUsageActivityEntry({
      id: "usage-1",
      model: "gpt-5.5",
      tokenUsage: {
        last_token_usage: {
          input_tokens: 21_981,
          cached_input_tokens: 2_432,
          output_tokens: 174,
          reasoning_output_tokens: 25,
        },
      },
      turn: { id: "turn-1", status: "in_progress" },
    });

    expect(entry).toMatchObject({
      type: "activity",
      id: "usage-1",
      summary: expect.stringContaining("Latest request usage: 19,549 uncached in"),
      status: "completed",
      turn: { id: "turn-1" },
    });
    expect(entry?.summary).toContain("2,432 cached");
    expect(entry?.summary).toContain("174 out (25 reasoning)");
    expect(entry?.summary).toContain("$0.11 list price");
    expect(entry?.details.map((detail) => detail.label)).toEqual([
      "Input: 21,981 tokens (19,549 uncached, 2,432 cached)",
      "Output: 174 tokens, including 25 reasoning",
      "Uncached input cost: 19,549 tokens at $5.00/M = $0.098",
      "Cached input cost: 2,432 tokens at $0.50/M (0.1x uncached) = $0.002",
      "Output cost: 199 tokens at $30.00/M = $0.006",
      "Cost: $0.11 list price for GPT-5.5 Standard",
    ]);
  });

  it("uses an exact request-component total for a mixed-band Astra turn", () => {
    const entry = buildTurnUsageActivityEntryFromLine({
      line: {
        backend: "codex",
        cacheWriteInputCostMicros: 375_000,
        cacheWriteInputTokens: 20_000,
        cachedInputCostMicros: 300_000,
        cachedInputTokens: 200_000,
        createdAt: Date.UTC(2026, 8, 5),
        currency: "USD",
        inputTokens: 500_000,
        model: "gpt-6-astra",
        outputCostMicros: 1_250_000,
        outputTokens: 20_000,
        priceStatus: "priced",
        pricingBasis: "request-components",
        provider: "openai",
        reasoningOutputTokens: 0,
        scope: "turn",
        serviceTier: "standard",
        source: "live",
        status: "finalized",
        threadId: "thread-1",
        totalCostMicros: 6_625_000,
        totalTokens: 520_000,
        turnId: "turn-1",
        uncachedInputCostMicros: 4_700_000,
        uncachedInputTokens: 300_000,
        usageLineId: "codex:thread-1:turn-1:turn",
      },
      turn: { id: "turn-1", status: "completed" },
    });

    expect(entry?.summary).toContain("20,000 cache writes");
    expect(entry?.summary).toContain("$6.63 list price");
    expect(entry?.details.map((detail) => detail.label)).not.toContainEqual(
      expect.stringContaining("Cost unavailable"),
    );
    expect(entry?.details.at(-1)?.label).toBe("Cost: $6.63 list price");
    expect(entry?.details.map((detail) => detail.label)).toEqual(expect.arrayContaining([
      "Uncached input cost: $4.70 list price",
      "Cache write cost: $0.38 list price",
      "Cached input cost: $0.30 list price",
      "Output cost: $1.25 list price",
    ]));
    expect(entry?.details.map((detail) => detail.label).join("\n"))
      .not.toMatch(/ at \$|<=272K/);
  });

  it("prices the Grok ACP build model alias without double-billing reasoning", () => {
    const entry = buildTokenUsageActivityEntry({
      id: "usage-grok-45",
      model: "grok-4.5-build",
      tokenUsage: {
        last_token_usage: {
          input_tokens: 21_208,
          cached_input_tokens: 11_136,
          output_tokens: 45,
          reasoning_output_tokens: 28,
          total_tokens: 21_253,
        },
      },
    });

    expect(entry?.summary).toContain("10,072 uncached in");
    expect(entry?.summary).toContain("11,136 cached");
    expect(entry?.summary).toContain("45 out (28 reasoning)");
    expect(entry?.summary).toContain("$0.024 list price");
    expect(entry?.details.map((detail) => detail.label)).toEqual([
      "Input: 21,208 tokens (10,072 uncached, 11,136 cached)",
      "Output: 45 tokens, including 28 reasoning",
      "Uncached input cost: 10,072 tokens at $2.00/M = $0.021",
      "Cached input cost: 11,136 tokens at $0.30/M (0.15x uncached) = $0.004",
      "Output cost: 45 tokens at $6.00/M = <$0.001",
      "Cost: $0.024 list price for Grok 4.5 Standard",
    ]);
  });

  it("uses Fast priority rates and labels the model variant", () => {
    const entry = buildTokenUsageActivityEntry({
      fastMode: true,
      id: "usage-fast",
      model: "gpt-5.5",
      tokenUsage: {
        total: {
          inputTokens: 27_697,
          cachedInputTokens: 10_112,
          outputTokens: 95,
        },
      },
    });

    expect(entry?.summary).toContain("17,585 uncached in");
    expect(entry?.summary).toContain("10,112 cached");
    expect(entry?.summary).toContain("$0.24 list price");
    expect(entry?.details.map((detail) => detail.label)).toContain(
      "Uncached input cost: 17,585 tokens at $12.50/M 2.5x Standard = $0.22",
    );
    expect(entry?.details.map((detail) => detail.label)).toContain(
      "Cached input cost: 10,112 tokens at $1.25/M (0.1x uncached, 2.5x Standard) = $0.013",
    );
    expect(entry?.details.map((detail) => detail.label)).toContain(
      "Output cost: 95 tokens at $75.00/M 2.5x Standard = $0.008",
    );
    expect(entry?.details.at(-1)?.label).toBe(
      "Cost: $0.24 list price for GPT-5.5 Fast (Priority)",
    );
  });

  it("uses GPT-5.4 Fast priority rates with a 2x standard multiplier", () => {
    const entry = buildTokenUsageActivityEntry({
      fastMode: true,
      id: "usage-fast-54",
      model: "gpt-5.4",
      tokenUsage: {
        total: {
          inputTokens: 1_000,
          cachedInputTokens: 200,
          outputTokens: 100,
        },
      },
    });

    expect(entry?.details.map((detail) => detail.label)).toContain(
      "Uncached input cost: 800 tokens at $5.00/M 2.0x Standard = $0.004",
    );
    expect(entry?.details.map((detail) => detail.label)).toContain(
      "Cached input cost: 200 tokens at $0.50/M (0.1x uncached, 2.0x Standard) = <$0.001",
    );
    expect(entry?.details.map((detail) => detail.label)).toContain(
      "Output cost: 100 tokens at $30.00/M 2.0x Standard = $0.003",
    );
    expect(entry?.details.at(-1)?.label).toBe(
      "Cost: $0.008 list price for GPT-5.4 Fast (Priority)",
    );
  });

  it("rounds list-price costs below ten cents to tenths of a penny", () => {
    const entry = buildTokenUsageActivityEntry({
      id: "usage-small-cost",
      model: "gpt-5.4-mini",
      tokenUsage: {
        total: {
          inputTokens: 1_000,
          cachedInputTokens: 0,
          outputTokens: 1_000,
        },
      },
    });

    expect(entry?.summary).toContain("Usage: 1,000 uncached in");
    expect(entry?.summary).toContain("$0.006 list price");
    expect(entry?.details.map((detail) => detail.label)).toContain(
      "Uncached input cost: 1,000 tokens at $0.75/M = <$0.001",
    );
    expect(entry?.details.map((detail) => detail.label)).toContain(
      "Cached input cost: 0 tokens at $0.075/M (0.1x uncached) = $0.000",
    );
    expect(entry?.details.map((detail) => detail.label)).toContain(
      "Output cost: 1,000 tokens at $4.50/M = $0.005",
    );
    expect(entry?.details.at(-1)?.label).toBe(
      "Cost: $0.006 list price for GPT-5.4 mini Standard",
    );
  });

  it("uses standard Codex rates above 128K aggregate input tokens", () => {
    const entry = buildTokenUsageActivityEntry({
      id: "usage-large-aggregate",
      model: "gpt-5.5",
      tokenUsage: {
        total: {
          inputTokens: 130_000,
          cachedInputTokens: 20_000,
          outputTokens: 1_000,
        },
      },
    });

    expect(entry?.details.map((detail) => detail.label)).toContain(
      "Uncached input cost: 110,000 tokens at $5.00/M = $0.55",
    );
    expect(entry?.details.map((detail) => detail.label)).toContain(
      "Cached input cost: 20,000 tokens at $0.50/M (0.1x uncached) = $0.010",
    );
    expect(entry?.details.map((detail) => detail.label)).toContain(
      "Output cost: 1,000 tokens at $30.00/M = $0.030",
    );
    expect(entry?.details.at(-1)?.label).toBe(
      "Cost: $0.59 list price for GPT-5.5 Standard",
    );
  });

  it("uses Fast priority Codex rates above 128K aggregate input tokens", () => {
    const entry = buildTokenUsageActivityEntry({
      fastMode: true,
      id: "usage-fast-large-aggregate",
      model: "gpt-5.5",
      tokenUsage: {
        total: {
          inputTokens: 130_000,
          cachedInputTokens: 20_000,
          outputTokens: 1_000,
        },
      },
    });

    expect(entry?.summary).toBe("Usage: 110,000 uncached in · 20,000 cached · 1,000 out · $1.48 list price");
    expect(entry?.details.map((detail) => detail.label)).toContain(
      "Uncached input cost: 110,000 tokens at $12.50/M 2.5x Standard = $1.38",
    );
    expect(entry?.details.map((detail) => detail.label)).toContain(
      "Cached input cost: 20,000 tokens at $1.25/M (0.1x uncached, 2.5x Standard) = $0.025",
    );
    expect(entry?.details.map((detail) => detail.label)).toContain(
      "Output cost: 1,000 tokens at $75.00/M 2.5x Standard = $0.075",
    );
    expect(entry?.details.at(-1)?.label).toBe(
      "Cost: $1.48 list price for GPT-5.5 Fast (Priority)",
    );
  });

  it("does not estimate unsupported service tiers as Standard", () => {
    const entry = buildTokenUsageActivityEntry({
      id: "usage-flex-tier",
      model: "gpt-5.5",
      serviceTier: "flex",
      tokenUsage: {
        total: {
          inputTokens: 1_000,
          cachedInputTokens: 200,
          outputTokens: 100,
        },
      },
    });

    expect(entry?.summary).toBe("Usage: 800 uncached in · 200 cached · 100 out");
    expect(entry?.details.at(-1)?.label).toBe(
      "Cost unavailable: no local pricing entry for gpt-5.5 service tier flex",
    );
  });

  it("reports unavailable cost without dropping token accounting", () => {
    const entry = buildTokenUsageActivityEntry({
      id: "usage-unknown",
      model: "custom-model",
      tokenUsage: {
        total: {
          inputTokens: 100,
          cachedInputTokens: 20,
          outputTokens: 30,
        },
      },
    });

    expect(entry?.summary).toBe("Usage: 80 uncached in · 20 cached · 30 out");
    expect(entry?.details.at(-1)?.label).toBe(
      "Cost unavailable: no local pricing entry for custom-model",
    );
  });

  it("does not estimate cost for Codex Spark without a local API price", () => {
    const entry = buildTokenUsageActivityEntry({
      id: "usage-spark",
      model: "gpt-5.3-codex-spark",
      tokenUsage: {
        total: {
          inputTokens: 100,
          cachedInputTokens: 20,
          outputTokens: 30,
        },
      },
    });

    expect(entry?.summary).toBe("Usage: 80 uncached in · 20 cached · 30 out");
    expect(entry?.details.at(-1)?.label).toBe(
      "Cost unavailable: no local pricing entry for gpt-5.3-codex-spark",
    );
  });
});

describe("buildTaskMonitorUsageActivityEntry", () => {
  it("renders structured monitor usage metadata as a top-level activity", () => {
    const entry = buildTaskMonitorUsageActivityEntry({
      id: "monitor-usage-1",
      item: {
        id: "monitor-progress-1",
        type: "agentMessage",
        text: "Still running.",
        data: {
          source: "pwragent_task_monitor",
          monitorId: "monitor-1",
          monitorUsage: {
            phase: "progress",
            model: "gpt-5.4-mini",
            tokenUsage: {
              inputTokens: 1_000,
              cachedInputTokens: 200,
              outputTokens: 50,
              reasoningOutputTokens: 10,
            },
          },
        },
      },
      turn: { id: "monitor:monitor-1", status: "completed" },
    });

    expect(entry).toMatchObject({
      type: "activity",
      id: "monitor-usage-1",
      summary: "Monitor usage so far: 800 uncached in · 200 cached · 50 out (10 reasoning) · <$0.001 list price",
      status: "completed",
      turn: { id: "monitor:monitor-1" },
    });
    expect(entry?.details.at(-1)?.label).toBe(
      "Cost: <$0.001 list price for GPT-5.4 mini Standard",
    );
  });
});

describe("Windows command rendering", () => {
  it("strips the PowerShell interpreter wrapper from the command label", () => {
    const details = buildLiveToolDetails({
      type: "commandExecution",
      id: "cmd-1",
      command:
        '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "git status"',
      status: "completed",
    });

    expect(details[0]?.label).toBe("git status");
    expect(details[0]?.command?.displayCommand).toBe("git status");
    // The full interpreter invocation is preserved for the details view.
    expect(details[0]?.command?.rawCommand).toContain("powershell.exe");
  });

  it.each([
    ["a POSIX login-shell", "/bin/zsh -lc 'git status'"],
    ["a POSIX non-login shell", '/bin/bash -c "git status"'],
  ])("strips %s wrapper from the command label", (_shell, command) => {
    const details = buildLiveToolDetails({
      type: "commandExecution",
      id: "cmd-2",
      command,
      status: "completed",
    });

    expect(details[0]?.label).toBe("git status");
    expect(details[0]?.command?.displayCommand).toBe("git status");
    expect(details[0]?.command?.rawCommand).toBe(command);
  });

  it.each(['sh -c ""', '/bin/bash -c ""', "/bin/zsh -lc '  \n  '"])(
    "keeps completion details for a blank script in %j",
    (command) => {
      const [detail] = buildLiveToolDetails({
        type: "commandExecution",
        id: "blank-script",
        command,
        status: "failed",
        output: "shell startup warning",
        exitCode: 1,
        durationMs: 120,
      });

      expect(detail?.command).toMatchObject({
        displayCommand: command,
        rawCommand: command,
        output: "shell startup warning",
        exitCode: 1,
        durationMs: 120,
      });
    },
  );

  it("strips a quoted Git-bash wrapper whose path contains spaces", () => {
    const details = buildLiveToolDetails({
      type: "commandExecution",
      id: "cmd-3",
      command:
        '"C:\\Program Files\\Git\\bin\\bash.exe" -lc "git status"',
      status: "completed",
    });

    expect(details[0]?.label).toBe("git status");
    expect(details[0]?.command?.displayCommand).toBe("git status");
    // The full interpreter invocation is preserved for the details view.
    expect(details[0]?.command?.rawCommand).toContain("bash.exe");
  });

  it("does not collapse a Windows drive-letter path label to 'C'", () => {
    const summary = summarizeLiveActivity([
      {
        id: "cmd-1",
        kind: "command",
        label:
          "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -Command git status",
        status: "completed",
      },
    ]);

    expect(summary).not.toBe("C");
    expect(summary).toContain("powershell.exe");
  });
});

it("renders Auto review decisions with their rationale and stable identity", () => {
  const details = buildLiveToolDetails({
    id: "auto-review-1", type: "autoApprovalReview", text: "Auto review: Denied",
    data: { status: "failed", detail: "The action exceeds the authorized scope." },
  });
  expect(details).toEqual([{
    id: "auto-review-1", kind: "command", label: "Auto review: Denied",
    status: "failed", markdown: "The action exceeds the authorized scope.",
  }]);
});

it("extracts and preserves Codex Browser Use metadata across live MCP tool updates", () => {
  const started = buildLiveToolDetails({
    type: "mcpToolCall",
    id: "browser-live-1",
    server: "node_repl",
    tool: "js",
    status: "inProgress",
    arguments: { title: "Check pricing page" },
  }, undefined, "item/started");

  const completed = buildLiveToolDetails({
    type: "mcpToolCall",
    id: "browser-live-1",
    server: "node_repl",
    tool: "js",
    status: "completed",
    arguments: { title: "Check pricing page" },
    result: {
      content: [{ type: "text", text: "ok" }],
      _meta: {
        "codex/browserUse": true,
        "codex/toolSurface": {
          kind: "browserUse",
          backend: "chrome",
          browserFamily: "chrome",
          browserId: "chrome-1",
        },
        browser_use: { url: "https://example.com/pricing" },
      },
    },
  }, undefined, "item/completed");

  const merged = mergeActivityDetails(started, completed);
  expect(merged).toEqual([
    expect.objectContaining({
      id: "browser-live-1",
      label: "Check pricing page",
      status: "completed",
      browserUse: {
        backend: "chrome",
        browserFamily: "chrome",
        browserId: "chrome-1",
        url: "https://example.com/pricing",
      },
    }),
  ]);
  expect(summarizeLiveActivity(merged)).toBe("Check pricing page");

  // A late update without browserUse does not erase previously extracted metadata.
  const afterLateUpdate = mergeActivityDetails(merged, [
    { id: "browser-live-1", kind: "command", label: "Check pricing page", status: "completed" },
  ]);
  expect(afterLateUpdate[0]?.browserUse).toEqual(merged[0]?.browserUse);

  // Auxiliary codex_app/update_running_summary and sibling cua_repl/js calls
  // inside a verified browser batch do not prepend a noisy "Used N tools · " prefix,
  // while a batch without browserUse evidence still counts them normally.
  const runningSummary = buildLiveToolDetails({
    type: "mcpToolCall",
    id: "summary-live-1",
    server: "codex_app",
    tool: "update_running_summary",
    status: "completed",
  }, undefined, "item/completed");
  const failedProbe = buildLiveToolDetails({
    type: "mcpToolCall",
    id: "probe-live-1",
    server: "cua_repl",
    tool: "js",
    status: "failed",
    arguments: { title: "Opening Example Domain" },
  }, undefined, "item/completed");
  expect(summarizeLiveActivity([...runningSummary, ...failedProbe])).toBe("Used 2 tools");
  expect(summarizeLiveActivity([...runningSummary, ...failedProbe, ...completed])).toBe("Check pricing page");
});

it("builds live details for Codex imageGeneration, sleep, Guardian review, and fileChange patch updates", () => {
  const imageDetails = buildLiveToolDetails({
    type: "imageGeneration",
    id: "img-live-1",
    status: "completed",
    revisedPrompt: "Minimal copper terminal icon",
    savedPath: "/tmp/icon.png",
    transparentBackground: true,
    result: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
  }, undefined, "item/completed");
  expect(imageDetails).toHaveLength(1);
  expect(imageDetails[0]).toMatchObject({
    id: "img-live-1",
    label: "Generated image",
    status: "completed",
    path: "/tmp/icon.png",
    imageGeneration: {
      status: "completed",
      revisedPrompt: "Minimal copper terminal icon",
      savedPath: "/tmp/icon.png",
      transparentBackground: true,
    },
  });
  expect(imageDetails[0]?.images?.[0]?.url).toMatch(/^data:image\/png;base64,/);

  const sleepDetails = buildLiveToolDetails({
    type: "sleep",
    id: "sleep-live-1",
    durationMs: 2_500,
  }, undefined, "item/started");
  expect(sleepDetails).toEqual([
    {
      id: "sleep-live-1",
      kind: "command",
      label: "Sleeping for 2.5s",
      status: "in_progress",
      sleep: { requestedDurationMs: 2_500 },
    },
  ]);

  const guardianDetails = buildLiveToolDetails({
    type: "autoApprovalReview",
    id: "auto-review-rev-1",
    text: "Auto review: Denied",
    data: {
      detail: "rm -rf /tmp/foo",
      status: "failed",
      guardianReview: {
        reviewId: "rev-1",
        threadId: "thread-1",
        status: "denied",
        actionSummary: "rm -rf /tmp/foo",
        approvalEvent: { id: "rev-1", status: "denied" },
      },
    },
  }, undefined, "item/completed");
  expect(guardianDetails[0]?.guardianReview).toMatchObject({
    reviewId: "rev-1",
    status: "denied",
    actionSummary: "rm -rf /tmp/foo",
  });

  const patchDetails = buildFileChangePatchDetails(
    [
      {
        path: "src/app.ts",
        kind: { type: "update" },
        diff: "@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;",
      },
    ],
    "live-file-change-1",
  );
  expect(patchDetails).toHaveLength(1);
  expect(patchDetails[0]).toMatchObject({
    kind: "write",
    label: "Modified app.ts",
    path: "src/app.ts",
    fileDiff: {
      kind: "update",
      additions: 2,
      removals: 1,
    },
  });

  const patchEntry = buildFileChangePatchEntry({
    id: "live-file-change-1",
    changes: [{ path: "src/new.ts", kind: "add", diff: "+export const ok = true;\n" }],
  });
  expect(patchEntry?.summary).toContain("Changed 1 file");
  expect(patchEntry?.summary).toContain("+1, -0");

  // Patch detail IDs are keyed by normalized file path (not array index) and deduplicate repeated paths.
  const firstOrder = buildFileChangePatchDetails(
    [
      { path: "src/a.ts", kind: "update", diff: "+a\n" },
      { path: "src/b.ts", kind: "update", diff: "+b\n" },
      { path: "src\\b.ts", kind: "update", diff: "+b1\n+b2\n" },
    ],
    "live-file-change-2",
  );
  const reordered = buildFileChangePatchDetails(
    [{ path: "src/b.ts", kind: "update", diff: "+b1\n+b2\n" }],
    "live-file-change-2",
  );
  expect(firstOrder).toHaveLength(2);
  expect(firstOrder[1]?.id).toBe("live-file-change-2-patch-src/b.ts");
  expect(firstOrder[1]?.fileDiff?.additions).toBe(2);
  expect(reordered[0]?.id).toBe(firstOrder[1]?.id);
});

it("merges multi-file patch details in linear time without quadratic id scans", () => {
  const count = 160;
  let idReads = 0;
  const current = Array.from({ length: count }, (_, index) => {
    const id = `file-${index}`;
    const detail = {
      kind: "write" as const,
      label: `Modified f-${index}.ts`,
      path: `src/f-${index}.ts`,
      status: "in_progress" as const,
    };
    Object.defineProperty(detail, "id", {
      enumerable: true,
      get() {
        idReads += 1;
        return id;
      },
    });
    return detail as AppServerThreadActivityDetail;
  });
  const incoming = Array.from({ length: count }, (_, index) => ({
    id: `file-${count - 1 - index}`,
    kind: "write" as const,
    label: `Modified f-${count - 1 - index}.ts`,
    path: `src/f-${count - 1 - index}.ts`,
    status: "completed" as const,
  }));

  const merged = mergeActivityDetails(current, incoming);
  expect(merged).toHaveLength(count);
  expect(merged.every((detail) => detail.status === "completed")).toBe(true);
  // Pre-fix nested findIndex performed ~count*(count+1)/2 (~12,880) id reads;
  // indexed merge reads each existing id once while building the lookup table.
  expect(idReads).toBeLessThanOrEqual(count * 3);
});

it("summarizes live shell commands as Ran N commands instead of Used N tools, matching replay", () => {
  const cmd1 = buildLiveToolDetails({
    type: "commandExecution",
    id: "cmd-1",
    command: "git status",
    status: "completed",
  });
  const cmd2 = buildLiveToolDetails({
    type: "commandExecution",
    id: "cmd-2",
    command: "git status",
    status: "completed",
  });
  const cmd3 = buildLiveToolDetails({
    type: "commandExecution",
    id: "cmd-3",
    command: "pnpm test",
    status: "failed",
    exitCode: 1,
  });
  const read1 = buildLiveToolDetails({
    type: "commandExecution",
    id: "read-1",
    command: "/bin/zsh -c \"sed -n '1,40p' src/app.ts\"",
    commandActions: [{ type: "read", path: "src/app.ts" }],
    status: "completed",
  });
  const mcp1 = buildLiveToolDetails({
    type: "mcpToolCall",
    id: "mcp-1",
    server: "pwragent",
    tool: "resource_checkout_status",
    status: "completed",
  });

  // Two identical shell commands still count both runs, never collapsing to one label or "Used 2 tools".
  expect(summarizeLiveActivity([...cmd1, ...cmd2])).toBe("Ran 2 commands");
  expect(summarizeLiveActivity([...cmd1, ...cmd2, ...cmd3])).toBe("Ran 3 commands");
  expect(summarizeLiveActivity([...read1, ...cmd1, ...cmd3, ...mcp1])).toBe(
    "Explored 1 file · Ran 2 commands · Used 1 tool",
  );
});

it("preserves command output, exitCode, durationMs, and outputFiles when coalescing into replayed commandActions details", () => {
  const replayedDetails: AppServerThreadActivityDetail[] = [
    {
      id: "exec-cmd-1",
      kind: "command",
      label: "rg 'FAIL' .local/run.log",
      status: "in_progress",
      command: {
        displayCommand: "rg 'FAIL' .local/run.log",
        rawCommand: "/bin/zsh -c \"rg 'FAIL' .local/run.log\"",
      },
    },
    {
      id: "exec-read-1",
      kind: "read",
      label: "Read app.ts",
      path: "src/app.ts",
      status: "in_progress",
    },
  ];
  const liveDetails: AppServerThreadActivityDetail[] = [
    {
      id: "exec-cmd",
      kind: "command",
      label: "rg 'FAIL' .local/run.log",
      status: "failed",
      command: {
        displayCommand: "rg 'FAIL' .local/run.log",
        rawCommand: "/bin/zsh -c \"rg 'FAIL' .local/run.log\"",
        output: "FAIL src/app.test.ts",
        exitCode: 1,
        durationMs: 420,
      },
      outputFiles: [{ kind: "projectDocument", documentId: "doc-1", name: "out.txt" }],
    },
    {
      id: "exec-read",
      kind: "read",
      label: "Read app.ts",
      path: "src/app.ts",
      status: "completed",
      command: {
        displayCommand: "sed -n '1,40p' src/app.ts",
        output: "export const ok = true;",
      },
    },
  ];

  const merged = mergeCoalescedActivityDetails(replayedDetails, liveDetails);
  expect(merged).toHaveLength(2);
  expect(merged[0]).toMatchObject({
    id: "exec-cmd-1",
    status: "failed",
    command: {
      displayCommand: "rg 'FAIL' .local/run.log",
      output: "FAIL src/app.test.ts",
      exitCode: 1,
      durationMs: 420,
    },
    outputFiles: [{ kind: "projectDocument", documentId: "doc-1", name: "out.txt" }],
  });
  expect(merged[1]).toMatchObject({
    id: "exec-read-1",
    status: "completed",
  });
  expect(merged[1]?.command).toBeUndefined();
});

it("mergeActivityDetails does not regress a terminal detail back to in_progress on a redelivered item/started", () => {
  const completed: AppServerThreadActivityDetail[] = [
    {
      id: "cmd-1",
      kind: "command",
      label: "Used MCP pwragent/check",
      status: "completed",
      command: {
        displayCommand: "pwragent/check()",
        rawCommand: "pwragent/check",
        source: "tool",
        output: "all green",
        exitCode: 0,
        durationMs: 120,
      },
      outputFiles: [{ kind: "projectDocument", documentId: "doc-1", name: "report.md" }],
    },
  ];
  const staleStart: AppServerThreadActivityDetail[] = [
    {
      id: "cmd-1",
      kind: "command",
      label: "Using MCP pwragent/check",
      status: "in_progress",
      command: {
        displayCommand: "pwragent/check()",
        rawCommand: "pwragent/check",
        source: "tool",
      },
    },
  ];

  const merged = mergeActivityDetails(completed, staleStart);
  expect(merged).toHaveLength(1);
  expect(merged[0]?.status).toBe("completed");
  expect(merged[0]?.label).toBe("Used MCP pwragent/check");
  expect(merged[0]?.command?.output).toBe("all green");
  expect(merged[0]?.command?.exitCode).toBe(0);
  expect(merged[0]?.command?.durationMs).toBe(120);
  expect(merged[0]?.outputFiles).toEqual([
    { kind: "projectDocument", documentId: "doc-1", name: "report.md" },
  ]);
});

it("reconciles every file in a reopened activity with one pass over its call IDs", () => {
  let idReads = 0;
  const updates = Array.from({ length: 64 }, (_, i) => buildLiveToolDetails({
    type: "mcpToolCall", id: String(i), server: "reports", status: "completed",
    result: { content: [{ type: "resource_link", uri: `reports:${i}`, name: String(i) }] },
  })[0]!);
  const details = updates.map((detail) => ({ ...detail, get id() { idReads++; return detail.id; } }));
  const row = { type: "activity" as const, id: "activity-0", summary: "Reports", details };
  expect(reconcileActivityOutputFiles(row, updates, new Set())).toBe(row);
  expect(idReads).toBeLessThanOrEqual(details.length);
});

const reportLink = { type: "resource_link", name: "report.pdf", uri: "https://example.org/report.pdf" };
function mcpReport(id: string, status: string, content: unknown[] = []) {
  return buildLiveToolDetails({
    id, status, type: "mcpToolCall", server: "reports", tool: "export",
    result: { content },
  })[0]!;
}

it.each([true, false])("keeps a native completion on its exact ID beside a suffixed sibling (exact call replayed: %s)", (replayed) => {
  const sibling = mcpReport("call-1", "inProgress");
  const replay = replayed ? [mcpReport("call", "inProgress"), sibling] : [sibling];
  const update = mcpReport("call", "completed", [reportLink]);
  const merged = mergeCoalescedActivityDetails(replay, [update]);
  expect(merged.find((detail) => detail.id === "call-1")).toBe(sibling);
  expect(merged.filter((detail) => detail.id === "call")).toMatchObject([{ status: "completed", outputFiles: update.outputFiles }]);
  const row = { type: "activity" as const, id: "activity", summary: "Reports", details: replay };
  expect(reconcileActivityOutputFiles(row, [update], new Set()).details.find((d) => d.id === "call-1")).toBe(sibling);
});

it("keeps both previews and updates command output when a repeated PDF has a new PwrSnap preview", () => {
  const capture = (id: string) => ({ type: "resource_link", mimeType: "image/png", uri: `pwrsnap://captures/${id}`, name: id });
  const first = mcpReport("call", "completed", [reportLink, capture("first")]);
  const later = mcpReport("call", "completed", [reportLink, capture("second")]);
  const row = { type: "activity" as const, id: "activity", summary: "Reports", details: [first] };
  const revised = reconcileActivityOutputFiles(row, [later], new Set());
  for (const details of [revised.details, mergeCoalescedActivityDetails(row.details, [later])]) {
    expect(details[0]?.images).toEqual([...first.images!, ...later.images!]);
    expect(details[0]?.outputFiles).toBe(first.outputFiles);
    expect(details[0]?.command?.output).toBe(later.command?.output);
  }
  expect(reconcileActivityOutputFiles(revised, [later], new Set())).toBe(revised);
});

it.each([32, 64, 128])("indexes each returned URI once across %i incremental completions", (count) => {
  let reads = 0;
  let details: AppServerThreadActivityDetail[] = [];
  for (let i = 0; i < count; i++) {
    const file = { kind: "resource" as const, server: "reports", name: String(i), get uri() { reads++; return `reports:${i}`; } };
    details = mergeActivityDetails(details, [{ id: "call", kind: "command", label: "Report", status: "completed", outputFiles: [file] }]);
  }
  expect(details[0]?.outputFiles).toHaveLength(count);
  expect(reads).toBeLessThanOrEqual(count);
});

it("keeps file indexes isolated when a late completion branches from an earlier snapshot", () => {
  const first = mcpReport("call", "completed", [reportLink]);
  const extra = (name: string) => mcpReport("call", "completed", [{ ...reportLink, name, uri: `reports:${name}` }]);
  const base = mergeActivityDetails([first], [extra("common")]);
  const left = mergeActivityDetails(base, [extra("left")]);
  const right = mergeActivityDetails(base, [extra("right")]);
  expect(right[0]?.outputFiles?.map((file) => file.name)).toEqual(["report.pdf", "common", "right"]);
  expect(mergeActivityDetails(left, [extra("right"), extra("left")])[0]?.outputFiles?.map((file) => file.name))
    .toEqual(["report.pdf", "common", "left", "right"]);
  expect(base[0]?.outputFiles?.map((file) => file.name)).toEqual(["report.pdf", "common"]);
});

describe("summarizeLiveActivity for cd-prefixed commands", () => {
  it("summarizes a long cd-prefixed command the same live and after replay", () => {
    // Replay keeps the whole command in rawCommand but cuts displayCommand to
    // 72 characters, while its label skips the leading cd.
    const command = "cd /Users/alex/projects/acme-web/apps/storefront/src && grep -rn \"TODO: remove\" components";
    const live = buildLiveToolDetails({ id: "command-1", type: "commandExecution", command, status: "completed" });
    const replay: AppServerThreadActivityDetail = {
      id: "command-1", kind: "command", label: formatCommandLabel(command), status: "completed",
      command: { displayCommand: `${command.slice(0, 69)}...`, rawCommand: command },
    };
    expect(summarizeLiveActivity([replay])).toBe(summarizeLiveActivity(live));
  });
});

describe("buildLiveToolDetails for automatic Token Miser wrappers", () => {
  const originalCommand = "node --test noisy.test.mjs";
  const wrappedCommand = [
    "__tm_w=0",
    "if ( : >> '/tmp/tm.out' && : >> '/tmp/tm.done' ) 2>/dev/null; then",
    "  __tm_w=1",
    "fi",
    `( if [ "$__tm_w" -eq 1 ]; then exec >| '/tmp/tm.out' 2>&1; fi`,
    originalCommand,
    ")",
    "__tm_rc=$?",
    `if [ "$__tm_w" -eq 1 ]; then`,
    `  __tm_sz=$(command wc -c < '/tmp/tm.out' 2>/dev/null | command tr -d '[:space:]')`,
    `  if [ -n "$__tm_sz" ] && [ "$__tm_sz" -gt 5000 ]; then`,
    `    printf '%s\\n' "$__tm_rc" >| '/tmp/tm.done'`,
    "    __tm_i=0",
    `    while [ ! -s '/tmp/tm.ready' ] && [ "$__tm_i" -lt 1440 ]; do`,
    "      command sleep 0.025 2>/dev/null || command sleep 1",
    "      __tm_i=$((__tm_i + 1))",
    "    done",
    `    if [ -s '/tmp/tm.resp' ]; then`,
    "      command cat '/tmp/tm.resp'",
    "    else",
    "      command cat '/tmp/tm.out'",
    "    fi",
    "  else",
    "    command cat '/tmp/tm.out'",
    "  fi",
    "fi",
    '(exit "$__tm_rc")',
  ].join("\n");

  it("unwraps rawCommand, displayCommand, and commandActions fallback names without leaking wrapper text", () => {
    const shellDetails = buildLiveToolDetails({
      id: "cmd-shell",
      type: "commandExecution",
      command: wrappedCommand,
      commandSource: "shell",
      commandActions: [{ type: "unknown", name: wrappedCommand }],
      status: "completed",
    });
    expect(shellDetails[0]?.label).toBe(originalCommand);
    expect(shellDetails[0]?.command?.displayCommand).toBe(originalCommand);
    expect(shellDetails[0]?.command?.rawCommand).toBe(originalCommand);

    const toolDetails = buildLiveToolDetails({
      id: "cmd-tool",
      type: "commandExecution",
      command: wrappedCommand,
      commandSource: "tool",
      status: "completed",
    });
    expect(toolDetails[0]?.label).toBe(originalCommand);
    expect(toolDetails[0]?.command?.displayCommand).toBe(originalCommand);
  });
});

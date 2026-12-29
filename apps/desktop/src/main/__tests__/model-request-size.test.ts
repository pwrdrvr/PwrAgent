import { ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough, type Readable } from "node:stream";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { ANTIGRAVITY_ACP_STRATEGY } from "../acp/acp-local-strategies";
import { usesManagedAcpConnectionGateway } from "../acp/acp-agent-capabilities";
import { AcpRolloutStore } from "../acp/acp-rollout-store";
import { AcpStdioJsonRpcTransport, type AcpStdioSpawn } from "../acp/acp-stdio-transport";
import { MANAGED_ANTIGRAVITY_ENV } from "../acp/antigravity-runtime-retention";
import { MANAGED_OPENCODE_ENV } from "../acp/opencode-managed-runtime";
import { buildOpenCodeProviderConfig } from "../acp/opencode-provider-config";
import type { BackendRegistryMcpConnectionService } from "../app-server/backend-registry-types";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { resolveBundledClaudeExecutable } from "../claude/claude-bundled-executable";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { AcpAgentStore } from "../storage/acp-agent-store";
import { AcpSessionStore } from "../storage/acp-session-store";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";
import * as desktopSettings from "../settings/desktop-settings-singleton";
import { runHarnessCase } from "./helpers/harness-case";
import { waitForWorkspaceTurn } from "./helpers/model-request-workspace-turn";
import { createPhaseTimings, type PhaseTimings } from "./helpers/phase-timings";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { contentText, deliveredProjectRules, projectInstructionFile } from "./fixtures/model-request-project-rules";

vi.mock("@pwrdrvr/codex-discovery", async (importOriginal) => {
  const { stubbedCodexDiscovery } = await import("./helpers/codex-discovery-stub");
  return stubbedCodexDiscovery(await importOriginal());
});

const instructions = "Keep state changes in one transaction. Use the existing checkout test helpers.";
const initialPrompt = "Inspect the sample checkout tests and explain which wait condition is wrong.";
const nextPrompt = "Summarize the proposed fix for the checkout test in one sentence.";
const answer = "Wait for the hydrated rows.";
const replyUsage = { input_tokens: 200, output_tokens: 8 };
const codexModel = "gpt-5.5";
const kimi = "acp:opencode:kimi-k3";
const deepSeek = "acp:opencode:deepseek-v4.1-flash-fast";
const portableCodex = "codex:portable";
const portableRoute = "/portable/v1";
const portableProvider = "fixture-portable";
const portableModel = "fixture-portable-model";
const helperTitle = "Inspect checkout wait condition";
const guideMarker = "# Waiting on work";
const configuredInstructions = "codex-fixture-configured-provider-rule";
const titleHelperPromptPrefix = "# Thread title guidelines\n\nYou are writing a short title for a desktop app thread";

function isTitleHelperRequest(body: RequestBody): boolean {
  const input = body.input ?? body.messages ?? body.contents ?? [];
  const textBlockType = body.input ? "input_text" : body.messages ? "text" : undefined;
  return input.some((item) => {
    if (!item || typeof item !== "object" || !("role" in item) || item.role !== "user") return false;
    const blocks = "content" in item ? item.content : "parts" in item ? item.parts : undefined;
    // Gemini CLI prepends a session context part to the first user prompt.
    const promptBlocks = !textBlockType && Array.isArray(blocks) && typeof blocks[0]?.text === "string"
      && blocks[0].text.startsWith("<session_context>\nThis is the Gemini CLI.") ? blocks.slice(1) : blocks;
    // Claude puts tool_result blocks in user messages. Read only top-level prompt text.
    const text = Array.isArray(promptBlocks)
      ? promptBlocks.map((block) => block?.type === textBlockType && typeof block?.text === "string" ? block.text : "").join("")
      : typeof promptBlocks === "string" ? promptBlocks : "";
    return text.startsWith(titleHelperPromptPrefix) || text.startsWith(`<USER_REQUEST>\n${titleHelperPromptPrefix}`);
  });
}

// Antigravity 1.5.16 sends this system instruction for the conversation's
// native title and again when titling the PwrAgent helper session. OpenCode
// sends its own `agent=title` Chat Completions system message.
const isNativeTitleRequest = (body: RequestBody) =>
  contentText(body.systemInstruction).startsWith("You are a conversation title generator.")
  || (body.messages ?? []).some((item) =>
    Boolean(item && typeof item === "object" && "role" in item && item.role === "system"
      && "content" in item
      && contentText(item.content).startsWith("You are a title generator. You output ONLY a thread title.")));
const isTitleRequest = (body: RequestBody) => isNativeTitleRequest(body) || isTitleHelperRequest(body);

type CodexToolCall =
  | { type: "tool_search_call"; execution: "client"; call_id: string; arguments: { query: string; limit: number } }
  | { type: "function_call"; name: string; namespace?: string; call_id: string; arguments: string };
type ClaudeToolCall = { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

function codexResponse(index: number, text: string, call?: CodexToolCall) {
  const item = call ? { id: `fc_fixture_${index}`, status: "completed", ...call } : {
    id: `msg_fixture_${index}`, type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const response = {
    id: `resp_fixture_${index}`, object: "response", status: "completed", output: [item],
    usage: { ...replyUsage, total_tokens: 208 },
  };
  return [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: call ? { ...item, status: "in_progress" } : { ...item, content: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

function claudeResponse(index: number, model: string | undefined, text: string, call?: ClaudeToolCall) {
  if (!model) throw new Error("Missing model in Claude fixture request");
  return [
    { type: "message_start", message: {
      id: `msg_fixture_${index}`, type: "message", role: "assistant", model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 200, output_tokens: 0 },
    } },
    { type: "content_block_start", index: 0, content_block: call ? { ...call, input: {} } : { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: call ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) } : { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 8 } },
    { type: "message_stop" },
  ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

const antigravity = "acp:antigravity";
const antigravityFirstTitleByteCeiling = 2_000;
const geminiCli = "acp:gemini";
const kimiCode = "acp:kimi";
const openCode = "acp:opencode";
const openCodeFixtures = {
  [openCode]: { id: "fixture", model: "fixture-model", route: "/v1" },
  [kimi]: { id: "fixture-kimi", model: "moonshotai/kimi-k3", route: "/kimi/v1" },
  [deepSeek]: { id: "fixture-deepseek", model: "deepseek-v4.1-flash-fast", route: "/deepseek/v1" },
};
type AdditionalAcp = typeof geminiCli | typeof kimiCode | typeof openCode;
// Keep the expected route explicit so a fallback to eager schemas cannot pass a gateway budget.
const antigravityUsesGateway = true;
const providers = ["codex", "claude", antigravity] as const;
type Provider = typeof providers[number];
const catalogCases = [...providers, kimi, deepSeek] as const;
type CatalogCase = typeof catalogCases[number];
type BenchmarkCase = CatalogCase | AdditionalAcp;
type Scenario = BenchmarkCase | typeof portableCodex;

function openCodeFixture(scenario: Scenario) {
  return scenario === kimi || scenario === deepSeek || scenario === openCode ? openCodeFixtures[scenario] : undefined;
}

// OpenCode 1.19.6 replaces session/new errors with a generic ACP service
// failure. Its structured log has the cause. The adjacent raw request dump
// includes the MCP gateway Authorization header and must stay out of CI.
function openCodeStartDiagnostics(spawnChild: AcpStdioSpawn = spawn) {
  let errors = "";
  function listen(stderr: Readable) {
    const lines = createInterface({ input: stderr });
    // The transport owns pipe failures. Do not let readline rethrow them.
    lines.on("error", () => lines.close());
    lines.on("line", (line) => {
      if (/^timestamp=\S+ level=ERROR /.test(line)) errors = (errors + line + "\n").slice(-12_000);
    });
  }
  const spawnWithLogs: AcpStdioSpawn = (command, args, options) => {
    const child = spawnChild(command, args, options);
    if (child.stderr) listen(child.stderr);
    return child;
  };
  return {
    listen,
    spawn: spawnWithLogs,
    failed: false,
    report: () => errors.trim() || "No OpenCode error records received.",
  };
}

function harness(scenario: Scenario) {
  if (scenario === portableCodex) return "codex";
  if (scenario === kimi || scenario === deepSeek) return openCode;
  return scenario;
}

type GeminiCall = { id: string; name: string; args: Record<string, unknown> };
type GeminiResult = { id: string; name: string; response: { output?: string; error?: string } };
type RequestBody = {
  model?: string;
  input?: unknown[];
  messages?: unknown[];
  system?: unknown;
  instructions?: unknown;
  tools?: unknown[];
  contents?: Array<{ role?: string; parts?: Array<{
    text?: string;
    functionCall?: GeminiCall;
    functionResponse?: GeminiResult;
  }> }>;
  systemInstruction?: unknown;
};
type Sample = { characters?: number; bytes: number; route: string; body: RequestBody };
type Traffic = { bytes: number; calls: number };
type TurnMetrics = Traffic & { primaryBytes: number; inputBytes: number; instructionBytes: number; toolBytes: number };
type MeasuredTurn = TurnMetrics & { title: Traffic };
type Metrics = { [K in keyof TurnMetrics as `first${Capitalize<K>}` | `next${Capitalize<K>}`]: number };

const searchId = "fixture_search";
const antigravitySearch = "mcp_pwragent_search_mcp_tools";
const capabilityNames = ["handoff_task", "create_monitor_delegation"] as const;
const legacyCodexCatalogMarker = "fixture_legacy_catalog_marker";

function modelToolDefinitions(body: RequestBody): string {
  return JSON.stringify([body.tools, ...(body.input ?? []).filter(isToolInventory)]);
}

// 1.6.0 lists lazy tools in the system instruction and exposes a single
// native dispatcher. A pooled session must see only its own registration.
function antigravityLazyCatalog(body: RequestBody) {
  const catalog = contentText(body.systemInstruction).split("<mcp_servers>")[1]?.split("</mcp_servers>")[0] ?? "";
  const servers = [...catalog.matchAll(/^# (pwragent[^\n]*)$/gmu)].map((match) => match[1]!);
  const tools = catalog.split(`# ${servers[0]}\nLazy:\n`)[1]?.split("\n");
  return { servers, tools };
}

function antigravityLazyServer(body: RequestBody, scoped = true): string {
  expect(modelToolDefinitions(body)).toContain('"name":"call_mcp_tool"');
  const { servers, tools } = antigravityLazyCatalog(body);
  expect(servers).toEqual([scoped ? expect.stringMatching(/^pwragent-s-[0-9a-f]{16}$/u) : "pwragent"]);
  expect(tools).toContain("tool_search");
  expect(tools).toContain("call_pwragent_tool");
  return servers[0]!;
}

function expectCapabilityOrientation({ requests }: Pick<Capture, "requests">, provider: BenchmarkCase) {
  const conversation = requests.filter(({ body }) => !isTitleRequest(body)
    && (provider !== antigravity || JSON.stringify(body.tools ?? []).includes("mcp_pwragent_tool_search")));
  expect(conversation.length, `${provider} conversation sample count`).toBeGreaterThan(0);
  for (const { body } of conversation) {
    expect(JSON.stringify(body).split("PwrAgent capabilities. Delegate"),
      `${provider} receives one orientation per request`).toHaveLength(2);
    const instructions = provider === openCode ? body.messages
      : provider === antigravity ? body.systemInstruction
      : provider === "claude" ? body.system
      : (body.input ?? []).filter((item) => item && typeof item === "object"
        && "role" in item && item.role === "developer");
    const orientation = JSON.stringify(instructions)?.match(/PwrAgent capabilities\. Delegate[^"<]+/u)?.[0];
    expect(orientation).toContain("handoff_task");
    expect(orientation).toContain("create_monitor_delegation");
    expect(orientation).toContain("read_tool_guide");
    const definitions = modelToolDefinitions(body);
    for (const name of capabilityNames) {
      expect(definitions, `${name} must stay deferred`)
        .not.toMatch(new RegExp(`"name":"(?:(?:mcp_{1,2})?pwragent_{1,2})?${name}"`));
      expect(definitions).not.toContain(`pwragent__${name}(`);
    }
  }
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function isToolInventory(item: unknown): item is { tools?: unknown[] } {
  return Boolean(item && typeof item === "object" && "type" in item
    && (item.type === "additional_tools" || item.type === "tool_search_output"));
}

function toolDefinitionBytes(body: RequestBody): number {
  const input = body.input ?? [];
  const inventories = input.filter(isToolInventory).flatMap(({ tools }) => tools ?? []);
  let bytes = jsonBytes([...(body.tools ?? []), ...inventories]);
  // These two scripted searches deliver schemas as encoded tool output.
  // Charge each copy on the wire, excluding the lookup result itself.
  for (const item of input) {
    if (item && typeof item === "object" && "type" in item && item.type === "function_call_output"
      && "call_id" in item && typeof item.call_id === "string" && item.call_id.startsWith(searchId) && "output" in item && item.output !== undefined) {
      bytes += jsonBytes(item.output);
    }
  }
  for (const message of body.messages ?? []) {
    if (message && typeof message === "object" && "role" in message && message.role === "tool"
      && "content" in message) {
      const encoded = JSON.stringify(message.content);
      if (encoded?.includes(catalogMarker)) bytes += Buffer.byteLength(encoded);
    }
  }
  for (const { parts } of body.contents ?? []) {
    for (const { functionResponse } of parts ?? []) {
      if (functionResponse?.name === antigravitySearch && functionResponse.response.output !== undefined) {
        bytes += jsonBytes(functionResponse.response.output);
      }
    }
  }
  return bytes;
}

it("charges every encoded schema-bearing discovery payload to tool definition bytes", () => {
  const installed = [{ type: "function", name: "exec" }];
  fc.assert(fc.property(fc.string({ minLength: 1, maxLength: 32 }), fc.integer({ min: 1, max: 4 }), (description, copies) => {
    const codexDiscovery = [{ type: "input_text", text: JSON.stringify({ tools: [{ description }] }) }];
    const geminiDiscovery = JSON.stringify({ tools: [{ definition: { description } }] });
    const codex = {
      tools: installed,
      input: [
        ...Array.from({ length: copies }, () => ({ type: "function_call_output", call_id: "fixture_search", output: codexDiscovery })),
        { type: "function_call_output", call_id: "fixture_lookup", output: "tool result" },
      ],
    };
    const gemini = {
      tools: installed,
      contents: [{ parts: [
        ...Array.from({ length: copies }, () => ({
          functionResponse: { id: "search", name: "mcp_pwragent_search_mcp_tools", response: { output: geminiDiscovery } },
        })),
        { functionResponse: { id: "lookup", name: "mcp_pwragent_call_mcp_tool", response: { output: "tool result" } } },
      ] }],
    };
    expect(toolDefinitionBytes(codex) - jsonBytes(installed)).toBe(copies * jsonBytes(codexDiscovery));
    expect(toolDefinitionBytes(gemini) - jsonBytes(installed)).toBe(copies * jsonBytes(geminiDiscovery));
  }), { numRuns: 5, examples: [['A \"quote\" and é', 2]] });
});

function checkConversationBudget(titlePadding: string, continuationPadding: string) {
  const user = (text: string) => ({ role: "user", parts: [{ text }] });
  const system = (text: string) => ({ parts: [{ text }] });
  const helperPrompt = `${titleHelperPromptPrefix}\n${initialPrompt}\n${titlePadding}`;
  const geminiUser = (text: string) => ({ role: "user", parts: [
    { text: "<session_context>\nThis is the Gemini CLI.\n</session_context>" }, { text },
  ] });
  const nativeInstruction = system("You are a conversation title generator.");
  const sample = (body: RequestBody) => ({
    body, route: "/v1beta/models/fixture:streamGenerateContent", bytes: jsonBytes(body),
  });
  const primary = sample({ contents: [geminiUser(initialPrompt)], systemInstruction: system(instructions) });
  const continuation = sample({ contents: [{ role: "user", parts: [
    { functionResponse: { id: "lookup", name: "lookup", response: { output: `Quoted text: ${titleHelperPromptPrefix}\n${continuationPadding}` } } },
  ] }] });
  const titles = [
    sample({ contents: [user(`${initialPrompt}\n${titlePadding}`)], systemInstruction: nativeInstruction }),
    sample({ contents: [user(helperPrompt)], systemInstruction: nativeInstruction }),
    sample({ contents: [user(`<USER_REQUEST>\n${helperPrompt}\n</USER_REQUEST>`)] }),
    sample({ contents: [geminiUser(helperPrompt)] }),
  ];
  const allRequests = [titles[0]!, primary, titles[1]!, continuation, ...titles.slice(2)];
  const first = turnMetrics([primary], initialPrompt);
  expect(turnMetrics(allRequests, initialPrompt)).toEqual({
    ...first, bytes: primary.bytes + continuation.bytes, calls: 2,
    title: { bytes: titles.reduce((total, { bytes }) => total + bytes, 0), calls: titles.length },
  });
}

it("counts a native title for the helper session once and includes a continuation without the prompt", () => {
  checkConversationBudget("", "");
});

it("keeps title growth out of the conversation budget while charging tool continuations", () => {
  fc.assert(fc.property(
    fc.string({ maxLength: 100 }), fc.string({ maxLength: 100 }),
    checkConversationBudget,
  ), { numRuns: 5, examples: [["Long title request ".repeat(32), "Larger tool response"]] });
});

function checkClaudeToolResultAccounting(suffix: string, asTextBlock: boolean) {
  const sample = (body: RequestBody) => ({ body, route: "/v1/messages", bytes: jsonBytes(body) });
  const messages = [{ role: "user", content: [{ type: "text", text: initialPrompt }] }];
  const primary = sample({ messages });
  const resultText = titleHelperPromptPrefix + suffix;
  const continuation = sample({ messages: [
    ...messages,
    { role: "assistant", content: [{ type: "tool_use", id: "lookup", name: "lookup", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "lookup",
      content: asTextBlock ? [{ type: "text", text: resultText }] : resultText }] },
  ] });
  expect(turnMetrics([primary, continuation], initialPrompt)).toMatchObject({
    bytes: primary.bytes + continuation.bytes, calls: 2, title: { bytes: 0, calls: 0 },
  });
}

it.each([["string", false], ["text block", true]] as const)("charges a Claude tool result with a title helper prefix in a %s", (_, asTextBlock) => {
  checkClaudeToolResultAccounting("", asTextBlock);
});

it("charges Claude continuations independently of the tool result text", () => {
  fc.assert(fc.property(fc.string({ maxLength: 80 }), fc.boolean(), checkClaudeToolResultAccounting), { numRuns: 5 });
});

function turnMetrics(samples: Sample[], prompt: string, agentInstructions?: string): MeasuredTurn {
  const conversation: Sample[] = [];
  const title = { bytes: 0, calls: 0 };
  for (const sample of samples) {
    if (isTitleRequest(sample.body)) {
      title.bytes += sample.bytes;
      title.calls++;
    } else {
      conversation.push(sample);
    }
  }
  const primary = conversation.filter(({ body }) => JSON.stringify(body).includes(prompt)
    && (agentInstructions === undefined || JSON.stringify(body).includes(agentInstructions)))
    .reduce<Sample | undefined>((largest, sample) =>
      !largest || sample.bytes >= largest.bytes ? sample : largest, undefined);
  expect(primary, "primary model request carries the configured prompt and instructions").toBeDefined();
  const { body, bytes } = primary!;
  // A benchmark started from the contributor checkout must still use only
  // its temporary project, even if the harness also inspects its launch cwd.
  for (const { body: request } of samples) {
    const hasCheckoutRules = /# PwrAgent Repository Guidance|# Desktop App Guidance/.test(JSON.stringify(request));
    expect.soft(hasCheckoutRules, "benchmark includes instructions from the contributor checkout").toBe(false);
  }
  const input = body.input ?? body.messages ?? body.contents ?? [];
  const messageRole = (item: unknown): unknown =>
    item && typeof item === "object" && "role" in item ? item.role : undefined;
  const isInstruction = (item: unknown): boolean => ["developer", "system"].includes(String(messageRole(item)));
  const instructionBlocks = [body.instructions, body.system, body.systemInstruction, ...input.filter(isInstruction)]
    .filter((value) => value !== undefined);
  expect.soft(JSON.stringify(input).split(prompt)).toHaveLength(2);
  if (agentInstructions !== undefined) expect.soft(JSON.stringify(body).split(agentInstructions)).toHaveLength(2);
  return {
    bytes: conversation.reduce((total, sample) => total + sample.bytes, 0),
    calls: conversation.length,
    primaryBytes: bytes,
    inputBytes: jsonBytes(input.filter((item) => !isInstruction(item) && !isToolInventory(item))),
    instructionBytes: jsonBytes(instructionBlocks),
    toolBytes: toolDefinitionBytes(body),
    title,
  };
}

type GeminiPart = { text: string } | { functionCall: { name: string; args: Record<string, unknown> } };

function antigravityResponse(part: GeminiPart) {
  return `data: ${JSON.stringify({
    candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP", index: 0 }],
    usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 8, totalTokenCount: 208 },
  })}\n\n`;
}

type GatewayCall = { name: string; args: Record<string, unknown>; reasoningContent?: string };
type ChatReply = string | (GatewayCall & { id: string });

function expectChatHistory(body: RequestBody, replies: ChatReply[], expectedCount = replies.length) {
  const messages = array(body.messages);
  let seen = 0;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    expect(message.role, "unpaired tool result").not.toBe("tool");
    if (message.role !== "assistant") continue;
    const reply = replies[seen++]!;
    expect(seen).toBeLessThanOrEqual(expectedCount);
    if (typeof reply === "string") {
      expect(contentText(message)).toBe(reply);
      continue;
    }
    const calls = array(message.tool_calls);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.id).toBe(reply.id);
    expect(call?.function).toMatchObject({ name: reply.name });
    expect(JSON.parse(String(object(call?.function).arguments))).toEqual(reply.args);
    // This fixture emits one call per response. Consume its result here
    // so a duplicate or a result from a later round cannot satisfy it.
    expect(messages[++i], `result for ${reply.id}`).toMatchObject({ role: "tool", tool_call_id: reply.id });
    if (reply.reasoningContent) {
      expect(message.reasoning_content, `reasoning_content for ${reply.id}`).toBe(reply.reasoningContent);
    }
  }
  expect(seen).toBe(expectedCount);
}

type ModelReply = { text?: string; codex?: CodexToolCall; claude?: ClaudeToolCall; gemini?: GeminiPart; chat?: GatewayCall };

function chatCompletionsResponse(index: number, model: string | undefined, text: string, call?: GatewayCall) {
  const base = { id: `chatcmpl_fixture_${index}`, object: "chat.completion.chunk", created: 1, model };
  const tool = call ? {
    index: 0, type: "function", id: `tool_fixture_${index}`,
    function: { name: call.name, arguments: JSON.stringify(call.args) },
  } : undefined;
  const event = (delta: unknown, finish_reason: string | null) =>
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  const reasoningChunk = call?.reasoningContent
    ? event({ role: "assistant", reasoning_content: call.reasoningContent }, null)
    : "";
  return reasoningChunk
    + event({ role: "assistant", ...(tool ? { tool_calls: [tool] } : { content: text }) }, null)
    + event({}, tool ? "tool_calls" : "stop") + "data: [DONE]\n\n";
}

async function startModelEndpoint(scenario: Scenario) {
  const provider = harness(scenario);
  const requests: Sample[] = [];
  const paths: string[] = [];
  const scriptedRequests: Sample[] = [];
  const chatReplies: ChatReply[] = [];
  let modelReply: ((body: RequestBody) => ModelReply | undefined) | undefined;
  let scriptError: unknown;
  const responsesApi = provider === "codex";
  const chatRoute = openCodeFixture(scenario)?.route ?? "/v1";
  const chatCompletionsApi = provider === kimiCode || provider === openCode;
  const server = createServer(async (request, response) => {
    const route = request.url?.split("?")[0] ?? "";
    paths.push(route);
    const isModelRequest = responsesApi
      ? route === "/v1/responses"
        || (scenario === portableCodex && route === portableRoute + "/responses")
      : provider === "claude" ? route === "/v1/messages"
        : chatCompletionsApi ? route === chatRoute + "/chat/completions"
          : /^\/v1beta\/models\/[^/]+:streamGenerateContent$/.test(route);
    if (request.method !== "POST" || !isModelRequest) {
      response.writeHead(404).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) {
          response.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = JSON.parse(raw) as RequestBody;
      const sample = { bytes, route, body, characters: transportArtifactPath ? Array.from(raw).length : undefined };
      requests.push(sample);
      const title = isTitleHelperRequest(body);
      const text = title ? JSON.stringify({ title: helperTitle }) : answer;
      let scripted: ModelReply | undefined;
      if (!title && !isNativeTitleRequest(body) && modelReply) {
        try {
          scripted = modelReply(body);
          if (scripted) scriptedRequests.push(sample);
        } catch (error) {
          scriptError ??= error;
        }
      }
      const replyText = scripted?.text ?? text;
      if (provider === openCode && !isTitleRequest(body)) {
        chatReplies.push(scripted?.chat ? { ...scripted.chat, id: `tool_fixture_${requests.length}` } : replyText);
      }
      const reply = responsesApi ? codexResponse(requests.length, replyText, scripted?.codex)
        : provider === "claude" ? claudeResponse(requests.length, body.model, replyText, scripted?.claude)
          : chatCompletionsApi ? chatCompletionsResponse(requests.length, body.model, replyText, scripted?.chat)
          : antigravityResponse(scripted?.gemini ?? { text: replyText });
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(reply);
    } catch {
      response.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fake model endpoint address");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    requests, paths, scriptedRequests, chatReplies,
    setReply(reply: typeof modelReply) { modelReply = reply; },
    assertScript() { if (scriptError) throw scriptError; },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

type Comparison = { cwd: string; mode: "desktop" | "cli" };
type Capture = { metrics: MeasuredTurn; requests: Sample[]; toolRequests?: Sample[] };
type BenchmarkOptions = {
  agentToolsViaMcp?: boolean;
  projectInstructionsCwd?: string;
  workspaceIsolation?: {
    ownerCwd: string;
    workspaces: Record<string, string | undefined>;
    launchRows: string[];
    signal: AbortSignal;
  };
  timings?: PhaseTimings;
  stop?: AbortSignal;
  comparison?: Comparison;
  extraAcpExecutable?: string;
  largeMcpCatalog?: "measure" | "exercise" | "reuse";
  capabilities?: true;
  legacyCodexCatalog?: "frozen" | "refresh";
};

const selectedTool = "fixture_reviews_lookup_79";
const toolPrompt = "Find the selected review lookup tool and use it.";
const approvedArguments = { field_0: "approved" };
const resultText = "Fixture lookup completed. field_0=approved";
const catalogMarker = "full-model-request-mcp-catalog-fixture";
const fixtureResourceUri = "fixture://reviews/rules";
const toolsPerConnection = 80;
const mcpServerPath = fileURLToPath(new URL("./fixtures/model-request-mcp-server.cjs", import.meta.url));

async function createLargeMcpCatalog(home: string, includeFixtureResource: boolean) {
  const catalogs = await Promise.all(["inventory", "reviews", "support"].map(async (id) => {
    const tools = Array.from({ length: toolsPerConnection }, (_, index) => ({
      name: `fixture_${id}_lookup_${index}`,
      description: `Look up synthetic ${id} records of type ${index}.`,
      inputSchema: {
        type: "object" as const,
        properties: Object.fromEntries(Array.from({ length: 16 }, (_, field) => [`field_${field}`, {
          type: "string", description: `${catalogMarker}: field ${field} for ${id} lookup ${index}`,
        }])),
        additionalProperties: false,
      },
    }));
    const catalogPath = path.join(home, `${id}.json`);
    const listingLog = path.join(home, `${id}.listed`);
    await writeFile(catalogPath, JSON.stringify(tools));
    return { id, tools, listingLog, server: { name: id, command: process.execPath, args: [mcpServerPath, catalogPath, listingLog], env: {} } };
  }));

  const catalogFor = (id: string) => {
    const catalog = catalogs.find((candidate) => candidate.id === id);
    if (!catalog) throw new Error(`Unexpected benchmark MCP connection ${id}`);
    return catalog;
  };
  const service: BackendRegistryMcpConnectionService = {
    listConnections: async () => catalogs.map(({ id }) => ({
      id, displayName: id, serverUrl: `https://${id}.example.test/mcp`, kind: "remote",
      authMode: "oauth", enabled: true, configured: true, state: "ready", selectForNewThreads: false,
      createdAt: 0, updatedAt: 0,
    })),
    registerBridge: vi.fn(async (id) => ({
      server: catalogFor(id).server, bindThread: () => {}, revoke: () => {},
    })),
    requestGatewayToolOperation: async ({ connectionId, operation, invocation, contextRequest, signal }) => {
      const client = new Client({ name: "benchmark-gateway", version: "1" });
      try {
        await client.connect(new StdioClientTransport(catalogFor(connectionId).server));
        if (operation === "gateway/tools/call" && invocation) {
          return await client.callTool({ name: invocation.toolName, arguments: invocation.arguments }, undefined, { signal });
        }
        if (includeFixtureResource && connectionId === "reviews" && operation === "gateway/context/read"
          && contextRequest?.method === "resources/read") {
          expect(contextRequest.params).toEqual({ uri: fixtureResourceUri });
          return await client.readResource({ uri: fixtureResourceUri }, { signal });
        }
        if (operation !== "gateway/tools/list") throw new Error(`Unexpected benchmark MCP operation ${operation}`);
        const { tools } = await client.listTools({}, { signal });
        const rows = tools.map((definition) => ({
          connectionId, serverName: connectionId, toolName: definition.name, schemaRevision: "fixture", definition,
        }));
        return includeFixtureResource && connectionId === "reviews"
          ? { tools: rows, serverName: connectionId, contextMethods: ["resources/read"] } : rows;
      } finally {
        await client.close();
      }
    },
  };
  return { catalogs, connectionIds: catalogs.map(({ id }) => id), service };
}

async function expectFixtureCall(mcp: Awaited<ReturnType<typeof createLargeMcpCatalog>>, tool = selectedTool) {
  for (const { id, listingLog } of mcp.catalogs) {
    const calls = await readFile(listingLog + ".calls", "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    expect(calls.split("\n").filter(Boolean).map((line) => JSON.parse(line)), `calls received by ${id}`)
      .toEqual(id === "reviews" ? [{ name: tool, arguments: approvedArguments }] : []);
  }
}

// The fake model reads its invocation identity from the search reply on the wire.
// The invalid, declined and approved calls all run inside one ACP session/prompt.
async function exerciseAntigravityGatewayTools(
  registry: ReturnType<typeof createDesktopBackendRegistry>,
  threadId: string,
  endpoint: Awaited<ReturnType<typeof startModelEndpoint>>,
  mcp: Awaited<ReturnType<typeof createLargeMcpCatalog>>,
  runTurn: () => Promise<Capture>,
) {
  const search = antigravitySearch;
  const call = "mcp_pwragent_call_mcp_tool";
  const query = selectedTool;
  const approvals: unknown[] = [];
  const stop = registry.onEvent(async ({ backend, notification }) => {
    if (backend !== antigravity || notification.method !== "mcpServer/elicitation/request"
      || notification.params.threadId !== threadId) return;
    const { requestId, turnId } = notification.params;
    approvals.push(notification.params);
    await registry.submitServerRequest({
      backend, threadId, turnId: String(turnId), requestId: String(requestId),
      response: { action: approvals.length === 1 ? "decline" : "accept", content: null, _meta: null },
    });
  });
  let responses: GeminiResult[] = [];
  let found: { toolName: string; connectionId: string; schemaRevision: string; definition: unknown } | undefined;
  const values = [7, "denied", "approved"];
  endpoint.setReply((body) => {
    // Native and PwrAgent title requests can run alongside the conversation.
    if (!JSON.stringify(body.tools ?? []).includes(`"name":"${search}"`)) return undefined;
    responses = (body.contents ?? []).flatMap(({ parts }) => (parts ?? []).flatMap(({ functionResponse }) => functionResponse ?? []));
    if (!responses.length) {
      expect(JSON.stringify(body)).not.toContain(catalogMarker);
      return { gemini: { functionCall: { name: search, args: {
        query, limit: 1, toolSummary: "Find the review lookup tool",
      } } } };
    }
    if (responses.length === 1) {
      const listing = responses[0]?.response.output?.split("\n").find((line) => line.startsWith('{"tools":'));
      found = listing ? JSON.parse(listing).tools[0] : undefined;
    }
    if (!found || responses.length > values.length) return {};
    const { connectionId, toolName, schemaRevision } = found;
    return { gemini: { functionCall: { name: call, args: {
      connectionId, toolName, schemaRevision, arguments: { field_0: values[responses.length - 1] }, toolSummary: "Look up the review",
    } } } };
  });
  try {
    const capture = await runTurn();
    endpoint.assertScript();
    expectGatewayDiscovery(found, reviewDefinition(mcp, query));
    expect(responses).toMatchObject([
      { name: search },
      { name: call, response: { error: expect.stringContaining("data/field_0 must be string") } },
      { name: call, response: { error: expect.stringContaining("was not approved") } },
      { name: call, response: { output: expect.stringContaining(resultText) } },
    ]);
    expect(approvals).toMatchObject(["denied", "approved"].map((value) => ({
      threadId, serverName: "reviews", _meta: { tool_params_display: [{ name: "field_0", value }] },
    })));
    const conversation = endpoint.scriptedRequests.at(-1)!.body;
    const calls = (conversation.contents ?? []).flatMap(({ parts }) => (parts ?? [])
      .flatMap(({ functionCall }) => functionCall ?? []));
    expect(new Set(calls.map(({ id }) => id)).size).toBe(4);
    expect(responses.map(({ id }) => id)).toEqual(calls.map(({ id }) => id));
    expect(calls.map(({ name, args }) => ({ name, args }))).toEqual([
      { name: search, args: { query, limit: 1, toolSummary: "Find the review lookup tool" } },
      ...values.map((value) => ({ name: call, args: {
        connectionId: "reviews", toolName: selectedTool, schemaRevision: found!.schemaRevision,
        arguments: { field_0: value }, toolSummary: "Look up the review",
      } })),
    ]);
    await expectFixtureCall(mcp);
    return { ...capture, toolRequests: endpoint.scriptedRequests };
  } finally { stop(); }
}

// Native stdio exposes a bounded subset of declarations. Use a fixture in that subset.
async function exerciseAntigravityNativeTools(
  registry: ReturnType<typeof createDesktopBackendRegistry>,
  threadId: string,
  endpoint: Awaited<ReturnType<typeof startModelEndpoint>>,
  mcp: Awaited<ReturnType<typeof createLargeMcpCatalog>>,
  runTurn: () => Promise<Capture>,
) {
  const tool = "fixture_reviews_lookup_0";
  const name = `mcp_reviews_${tool}`;
  const args = { ...approvedArguments, toolSummary: "Look up the review" };
  const approvals: unknown[] = [];
  const stop = registry.onEvent(async ({ backend, notification }) => {
    if (backend !== antigravity || notification.method !== "item/commandExecution/requestApproval"
      || notification.params.threadId !== threadId) return;
    const params = notification.params;
    expect(params).toMatchObject({
      acpMcpToolName: `reviews / ${tool}`,
      acpMcpToolDetail: JSON.stringify(approvedArguments, null, 2),
      acpMethod: "session/request_permission",
    });
    approvals.push(params);
    await registry.submitServerRequest({
      backend, threadId, turnId: String(params.turnId), requestId: String(params.requestId),
      response: { decision: "accept" },
    });
  });
  let step = 0;
  endpoint.setReply((body) => {
    if (!JSON.stringify(body).includes(toolPrompt) || !body.tools?.length) return undefined;
    const parts = (body.contents ?? []).flatMap((content) => content.parts ?? []);
    if (step++ === 0) {
      const definitions = (body.tools ?? []).flatMap((group) => array(object(group).functionDeclarations ?? []));
      expect(definitions).toContainEqual(expect.objectContaining({
        name,
        parametersJsonSchema: expect.objectContaining({
          properties: expect.objectContaining({ field_0: expect.objectContaining({ type: "string" }) }),
        }),
      }));
      return { gemini: { functionCall: { name, args } } };
    }
    expect(step).toBe(2);
    const calls = parts.flatMap(({ functionCall }) => functionCall ?? []);
    expect(calls).toEqual([expect.objectContaining({ id: expect.any(String), name, args })]);
    const results = parts.flatMap(({ functionResponse }) => functionResponse ?? []);
    expect(results).toEqual([expect.objectContaining({ id: calls[0]!.id, name })]);
    expect(JSON.stringify(results[0]!.response)).toContain(resultText);
    return {};
  });
  try {
    const capture = await runTurn();
    endpoint.assertScript();
    expect(step).toBe(2);
    expect(approvals).toHaveLength(1);
    await expectFixtureCall(mcp, tool);
    return { ...capture, toolRequests: endpoint.scriptedRequests };
  } finally { stop(); }
}

const callId = "fixture_lookup";
type FixtureInvocation = { tool: string; searchId: string; callId: string };
const firstInvocation = { tool: selectedTool, searchId, callId };
type WireObject = Record<string, unknown>;
function object(value: unknown): WireObject {
  expect(value).toBeTypeOf("object");
  expect(value).not.toBeNull();
  return value as WireObject;
}
function array(value: unknown): WireObject[] {
  expect(Array.isArray(value)).toBe(true);
  return value as WireObject[];
}

function advertisedToolName(body: RequestBody, tool = selectedTool): string {
  const named = JSON.stringify(body).match(new RegExp(`mcp__[A-Za-z0-9_-]+__${tool}\\b`, "u"))?.[0];
  expect(named, "Claude advertises the selected fixture by name before loading its schema").toBeDefined();
  return named!;
}

function nativeCodexReply(
  body: RequestBody, step: number,
  { tool, searchId, callId }: FixtureInvocation = firstInvocation,
): ModelReply {
  const input = array(body.input);
  const search = { type: "tool_search_call", execution: "client", call_id: searchId, arguments: { query: tool, limit: 1 } } as const;
  if (step === 0) {
    expect(body.tools).toContainEqual(expect.objectContaining({ type: "tool_search", execution: "client" }));
    if (searchId === firstInvocation.searchId) expect(JSON.stringify(body)).not.toContain(catalogMarker);
    return { codex: search };
  }
  expect(input).toContainEqual(expect.objectContaining(search));
  const output = input.find(({ type, call_id }) => type === "tool_search_output" && call_id === searchId);
  expect(output).toMatchObject({ execution: "client", tools: [expect.any(Object)] });
  const [namespace] = array(output?.tools);
  expect(namespace).toMatchObject({ type: "namespace", name: expect.stringMatching(/^mcp__pwragent_reviews_/) });
  expect(namespace?.tools).toContainEqual(expect.objectContaining({
    type: "function", name: tool,
    parameters: expect.objectContaining({ properties: expect.objectContaining({ field_0: expect.objectContaining({ type: "string" }) }) }),
  }));
  const call = { type: "function_call", name: tool, namespace: String(namespace?.name),
    call_id: callId, arguments: JSON.stringify(approvedArguments) } as const;
  if (step === 1) return { codex: call };
  expect(input).toContainEqual(expect.objectContaining(call));
  expect(input).toContainEqual(expect.objectContaining({
    type: "function_call_output", call_id: callId,
    output: expect.anything(),
  }));
  expect(JSON.stringify(input.find(({ call_id, type }) => call_id === callId && type === "function_call_output")))
    .toContain(resultText);
  return {};
}

function claudeMcpReply(
  body: RequestBody, step: number, name: string,
  { searchId, callId }: FixtureInvocation = firstInvocation,
): ModelReply {
  const query = { query: `select:${name}` };
  const search = { type: "tool_use", id: searchId, name: "ToolSearch", input: query } as const;
  const call = { type: "tool_use", id: callId, name, input: approvedArguments } as const;
  if (step === 0) {
    expect(body.tools).toContainEqual(expect.objectContaining({ name: "ToolSearch" }));
    if (searchId === firstInvocation.searchId) expect(JSON.stringify(body)).not.toContain(catalogMarker);
    return { claude: search };
  }
  const blocks = array(body.messages).flatMap(({ content }) => Array.isArray(content) ? array(content) : []);
  expect(blocks).toContainEqual(expect.objectContaining(search));
  expect(blocks).toContainEqual(expect.objectContaining({
    type: "tool_result", tool_use_id: searchId, content: expect.arrayContaining([{ type: "tool_reference", tool_name: name }]),
  }));
  if (step === 1) {
    expect(body.tools).toContainEqual(expect.objectContaining({
      name, input_schema: expect.objectContaining({
        properties: expect.objectContaining({ field_0: expect.objectContaining({ type: "string" }) }),
      }),
    }));
    return { claude: call };
  }
  expect(blocks).toContainEqual(expect.objectContaining(call));
  expect(JSON.stringify(blocks.find(({ type, tool_use_id }) => type === "tool_result" && tool_use_id === callId)))
    .toContain(resultText);
  return {};
}

function portableExecTool(body: RequestBody): string {
  const tools = array(body.tools);
  // Stock 0.179 omits the optional questions tool present in the CI pin.
  const expectedParameters = [
    ["code"], ["cell_id", "max_tokens", "terminate", "yield_time_ms"],
    ...(tools.length === 3 ? [["questions"]] : []),
  ];
  expect(tools.map((tool) => Object.keys(object(object(tool.parameters).properties)).sort())).toEqual(expectedParameters);
  for (const tool of tools) {
    expect(tool).toMatchObject({ type: "function", name: expect.stringMatching(/^codex_[0-9a-f]{48}$/) });
    expect(tool).not.toHaveProperty("defer_loading");
  }
  expect(tools[0]?.parameters).toEqual({
    type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false,
  });
  return String(tools[0]!.name);
}

async function exerciseAntigravityCapabilities({
  endpoint, registry, threadId, measureTurn, stopMonitorCreation,
}: {
  endpoint: Awaited<ReturnType<typeof startModelEndpoint>>;
  registry: ReturnType<typeof createDesktopBackendRegistry>;
  threadId: string;
  measureTurn: (index: number, text: string) => Promise<Capture>;
  stopMonitorCreation: () => void;
}): Promise<Capture[]> {
  const search = "mcp_pwragent_tool_search";
  const invoke = "mcp_pwragent_call_pwragent_tool";
  const guide = "read_tool_guide";
  const send = (name: string, args: Record<string, unknown>): ModelReply => ({
    gemini: { functionCall: { name, args: { ...args, toolSummary: "Check PwrAgent capabilities" } } },
  });
  const find = (query: string) => send(search, { query, limit: 1 });
  const call = (toolName: string, args: Record<string, unknown> = {}) => send(invoke, { toolName, arguments: args });
  const stop = registry.onEvent(async ({ backend, notification }) => {
    if (backend !== antigravity || notification.method !== "item/commandExecution/requestApproval"
      || notification.params.threadId !== threadId) return;
    const { requestId, turnId } = notification.params;
    await registry.submitServerRequest({ backend, threadId, turnId: String(turnId), requestId: String(requestId),
      response: { decision: "accept" } });
  });
  let step = 0;
  let priorResults: GeminiResult[] = [];
  const responses = (body: RequestBody) => (body.contents ?? []).flatMap(({ parts }) =>
    (parts ?? []).flatMap(({ functionResponse }) => functionResponse ?? []));
  const searchResult = (result?: GeminiResult) => {
    const output = result?.response.output ?? "";
    const json = output.match(/(?:^|\n)(\{[\s\S]*?\})(?:\n|$)/u)?.[1];
    expect(json, "the provider received a structured discovery result").toBeDefined();
    return JSON.parse(json!) as { tools: Array<{ name: string; inputSchema: unknown }> };
  };
  try {
    endpoint.setReply((body) => {
      if (!JSON.stringify(body.tools ?? []).includes(`"name":"${search}"`)) return undefined;
      priorResults = responses(body);
      switch (step++) {
        case 0: return find("handoff_task");
        case 1:
          expect(searchResult(priorResults.at(-1)).tools).toMatchObject([
            { name: "handoff_task", inputSchema: { required: ["task"] } },
          ]);
          return call("handoff_task", { task: 8 });
        case 2:
          expect(priorResults.at(-1)?.response.error).toMatch(/task|invalid/i);
          return find(guide);
        case 3:
          expect(searchResult(priorResults.at(-1)).tools).toMatchObject([{ name: guide }]);
          return call(guide);
        case 4:
          expect(priorResults.at(-1)?.response.output).toContain("PwrAgent");
          return find("create_monitor_delegation");
        case 5:
          expect(searchResult(priorResults.at(-1)).tools).toMatchObject([{ name: "create_monitor_delegation" }]);
          return find("read_mcp_context");
        case 6:
          expect(searchResult(priorResults.at(-1)).tools).toMatchObject([{ name: "read_mcp_context" }]);
          return call("read_mcp_context", { connectionId: "reviews", method: "resources/read", params: { uri: fixtureResourceUri } });
        default:
          expect(priorResults.at(-1)?.response.output).toContain("Fixture review resource contents.");
          return {};
      }
    });
    const first = await measureTurn(0, "Find and inspect the PwrAgent delegation workflow.");
    endpoint.assertScript();
    expect(step).toBe(8);
    expectCapabilityOrientation(first, antigravity);

    stopMonitorCreation();
    await registry.closeIdleAcpSessions();
    step = 0;
    endpoint.setReply((body) => {
      if (!JSON.stringify(body.tools ?? []).includes(`"name":"${search}"`)) return undefined;
      const latest = responses(body).at(-1);
      switch (step++) {
        case 0: return call(guide);
        case 1:
          expect(latest?.response.output).toContain("PwrAgent");
          return find("create_monitor_delegation");
        case 2:
          expect(searchResult(latest).tools.map(({ name }) => name)).not.toContain("create_monitor_delegation");
          return call("create_monitor_delegation", { task: "Observe the fixture" });
        default:
          expect(latest?.response.error).toContain("Job Monitor creation is unavailable");
          return {};
      }
    });
    const next = await measureTurn(1, "Use the same guide again, then check the current monitoring options.");
    endpoint.assertScript();
    expect(step).toBe(4);
    expectCapabilityOrientation(next, antigravity);
    return [first, next];
  } finally { stop(); }
}

function guideScript(provider: "codex" | "claude" | typeof portableCodex | typeof openCode, viaMcp = false) {
  const target = "read_tool_guide";
  const claudeName = "mcp__pwragent__read_tool_guide";
  let stage = 0;
  return (body: RequestBody): ModelReply => {
    const step = stage++;
    if (provider === openCode) {
      const last = array(body.messages).at(-1);
      if (step === 0) {
        expect(JSON.stringify(body.tools)).toContain('"name":"pwragent_tool_search"');
        return { chat: { name: "pwragent_tool_search", args: { query: target, limit: 1 } } };
      }
      expect(last?.role).toBe("tool");
      const output = contentText(last);
      if (step === 1) {
        expect(output).toContain(target);
        expect(output).toContain("inputSchema");
        return { chat: { name: "pwragent_call_pwragent_tool", args: { toolName: target, arguments: {} } } };
      }
      expect(output).toContain(guideMarker);
      return {};
    }
    if (provider === "claude") {
      if (step === 0) return { claude: {
        type: "tool_use", id: searchId, name: "ToolSearch", input: { query: `select:${claudeName}` },
      } };
      if (step === 1) {
        expect(body.tools).toContainEqual(expect.objectContaining({
          name: claudeName, input_schema: expect.objectContaining({ type: "object", additionalProperties: false }),
        }));
        return { claude: { type: "tool_use", id: callId, name: claudeName, input: {} } };
      }
      expect(JSON.stringify(body.messages)).toContain(guideMarker);
      return {};
    }
    const input = array(body.input);
    if (provider === portableCodex) {
      const exec = (call_id: string, code: string): ModelReply => ({ codex: {
        type: "function_call", call_id, name: portableExecTool(body), arguments: JSON.stringify({ code }),
      } });
      if (step === 0) return exec(searchId, `text(await tools.tool_search({query: "${target}", limit: 1}));`);
      if (step === 1) {
        const result = input.find(({ call_id, type }) => call_id === searchId && type === "function_call_output");
        expect(JSON.stringify(result)).toContain("pwragent__read_tool_guide");
        return exec(callId, "text(await tools.pwragent__read_tool_guide({}));");
      }
    } else {
      if (step === 0) return { codex: {
        type: "tool_search_call", execution: "client", call_id: searchId, arguments: { query: target, limit: 1 },
      } };
      if (step === 1) {
        const result = input.find(({ call_id, type }) => call_id === searchId && type === "tool_search_output");
        expect(result?.tools).toContainEqual(expect.objectContaining({
          name: viaMcp ? expect.stringMatching(/^mcp__pwragent_apps_/) : "pwragent",
          tools: expect.arrayContaining([expect.objectContaining({ name: target, parameters: expect.objectContaining({ type: "object" }) })]),
        }));
        return { codex: {
          type: "function_call", call_id: callId, namespace: String(array(result?.tools)[0]!.name), name: target, arguments: "{}",
        } };
      }
    }
    const result = input.find(({ call_id, type }) => call_id === callId && type === "function_call_output");
    expect(JSON.stringify(result)).toContain(guideMarker);
    return {};
  };
}

function codexCatalogScript(provider: "codex" | typeof portableCodex) {
  const guide = guideScript(provider);
  const catalogSearchId = "fixture_pwragent_catalog_search";
  let step = 0;
  return (body: RequestBody): ModelReply => {
    if (step++ === 0) {
      const args = JSON.stringify({ query: capabilityNames.join(" "), limit: 2 });
      return { codex: provider === portableCodex
        ? { type: "function_call", name: portableExecTool(body), call_id: catalogSearchId,
          arguments: JSON.stringify({ code: `text(await tools.pwragent__tool_search(${args}));` }) }
        : { type: "function_call", name: "tool_search", namespace: "pwragent",
          call_id: catalogSearchId, arguments: args } };
    }
    if (step === 2) {
      const response = array(body.input).find(({ call_id, type }) =>
        call_id === catalogSearchId && type === "function_call_output");
      const output = JSON.stringify(response);
      for (const name of capabilityNames) expect(output).toContain(name);
      expect(output).toContain("inputSchema");
    }
    return guide(body);
  };
}

async function exerciseCodexAndClaudeTools(
  scenario: "codex" | "claude",
  registry: ReturnType<typeof createDesktopBackendRegistry>,
  threadId: string,
  endpoint: Awaited<ReturnType<typeof startModelEndpoint>>,
  mcp: Awaited<ReturnType<typeof createLargeMcpCatalog>>,
  runTurn: () => Promise<Capture>,
) {
  const approvals: unknown[] = [];
  const stop = registry.onEvent(async ({ backend, notification }) => {
    if (backend !== scenario || !("threadId" in notification.params) || notification.params.threadId !== threadId) return;
    if (notification.method !== "mcpServer/elicitation/request"
      && notification.method !== "item/commandExecution/requestApproval") return;
    const { params } = notification;
    if (notification.method === "mcpServer/elicitation/request") {
      expect(params).toMatchObject({
        serverName: expect.stringMatching(/^pwragent_reviews_/u),
        _meta: { codex_approval_kind: "mcp_tool_call", tool_name: selectedTool, tool_params: approvedArguments },
      });
    } else {
      expect(params).toMatchObject({
        toolName: expect.stringMatching(new RegExp(`^mcp__pwragent_reviews_.+__${selectedTool}$`, "u")),
        arguments: approvedArguments,
      });
    }
    approvals.push(params);
    await registry.submitServerRequest({
      backend, threadId, turnId: String(params.turnId), requestId: String(params.requestId),
      response: notification.method === "mcpServer/elicitation/request"
        ? { action: "accept", content: null, _meta: null }
        : { decision: "accept" },
    });
  });
  let step = 0;
  let claudeName: string | undefined;
  endpoint.setReply((body) => {
    if (!JSON.stringify(body).includes(toolPrompt)) return undefined;
    expect(step).toBeLessThan(3);
    const index = step++;
    if (scenario === "codex") return nativeCodexReply(body, index);
    claudeName ??= advertisedToolName(body);
    return claudeMcpReply(body, index, claudeName);
  });
  try {
    const capture = await runTurn();
    endpoint.assertScript();
    expect(step, `${scenario} search, dispatch, and result requests`).toBe(3);
    expect(approvals).toHaveLength(1);
    await expectFixtureCall(mcp);
    return { ...capture, toolRequests: endpoint.scriptedRequests };
  } finally { stop(); }
}

const reuseTurns = [
  { label: "First", prompt: "Reply OK. This is the first fixture turn." },
  { label: "Search A", prompt: "Discover and invoke orchard fixture tool A." },
  { label: "Follow-up", prompt: "Reply OK. This is the third fixture turn." },
  { label: "Search B", prompt: "Discover and invoke orchard fixture tool B." },
  { label: "Reuse A", prompt: "Invoke orchard fixture tool A again." },
] as const;
const openCodeReuse = { requests: [50_000, 54_000, 55_000, 59_000, 60_000], tools: 42_000 };
const reuseCeilings: Record<BenchmarkCase, { requests: readonly number[]; tools: number }> = {
  codex: { requests: [56_000, 60_000, 61_000, 66_000, 67_000], tools: 22_000 },
  claude: { requests: [87_000, 91_000, 92_000, 96_000, 97_000], tools: 43_000 },
  [antigravity]: { requests: [59_000, 64_000, 65_000, 70_000, 72_000], tools: 42_000 },
  [kimi]: openCodeReuse,
  [deepSeek]: openCodeReuse,
  [geminiCli]: { requests: [63_000, 67_000, 68_000, 72_000, 73_000], tools: 40_000 },
  [kimiCode]: { requests: [93_000, 97_000, 98_000, 102_000, 103_000], tools: 88_000 },
  [openCode]: openCodeReuse,
};
const secondInvocation = { tool: "fixture_reviews_lookup_78", searchId: searchId + "_b", callId: callId + "_b" };
const reusedInvocation = { ...firstInvocation, callId: callId + "_reuse" };

function reviewDefinition(mcp: Awaited<ReturnType<typeof createLargeMcpCatalog>>, tool: string) {
  const reviews = mcp.catalogs.find(({ id }) => id === "reviews")!;
  return reviews.tools.find(({ name }) => name === tool)!;
}

function expectGatewayDiscovery(found: unknown, definition: { name: string; inputSchema: unknown }) {
  expect(found).toMatchObject({ connectionId: "reviews", toolName: definition.name, definition });
}

async function exerciseToolReuse({
  scenario, registry, threadId, endpoint, mcp, measureTurn, single = false,
}: {
  single?: boolean;
  scenario: Provider | AdditionalAcp;
  registry: ReturnType<typeof createDesktopBackendRegistry>;
  threadId: string;
  endpoint: Awaited<ReturnType<typeof startModelEndpoint>>;
  mcp: Awaited<ReturnType<typeof createLargeMcpCatalog>>;
  measureTurn: (index: number, text: string) => Promise<Capture>;
}): Promise<Capture[]> {
  const gatewayRoute = scenario === antigravity || scenario === geminiCli || scenario === kimiCode || scenario === openCode;
  const usesChatCompletions = scenario === kimiCode || scenario === openCode;
  const approvals: unknown[] = [];
  const geminiGenericApprovals: unknown[] = [];
  const stop = registry.onEvent(async ({ backend, notification }) => {
    if (backend !== scenario || !("threadId" in notification.params) || notification.params.threadId !== threadId) return;
    if (notification.method !== "mcpServer/elicitation/request"
      && notification.method !== "item/commandExecution/requestApproval") return;
    const { params } = notification;
    if (!gatewayRoute || notification.method === "mcpServer/elicitation/request") approvals.push(params);
    if (scenario === geminiCli && notification.method === "item/commandExecution/requestApproval") geminiGenericApprovals.push(params);
    await registry.submitServerRequest({
      backend, threadId, turnId: String(params.turnId), requestId: String(params.requestId),
      response: notification.method === "mcpServer/elicitation/request"
        ? { action: "accept", content: null, _meta: null }
        : { decision: "accept" },
    });
  });
  const identities = new Map<string, { connectionId: string; toolName: string; schemaRevision: string }>();
  const defaultGatewayPrefix = scenario === kimiCode ? "mcp__pwragent__" : "mcp_pwragent_";
  const resolveGatewayToolName = (body: RequestBody, tool: "search_mcp_tools" | "call_mcp_tool"): string => {
    if (scenario !== openCode) return defaultGatewayPrefix + tool;
    const match = JSON.stringify(body.tools ?? []).match(
      new RegExp(`"name":"((?:mcp(?:__|_))?pwragent(?:__|_)${tool})"`, "u"),
    );
    expect(match, `OpenCode advertises ${tool}`).not.toBeNull();
    return match![1]!;
  };
  const sendGatewayCall = (
    name: string,
    args: Record<string, unknown>,
    toolSummary: string,
    reasoningContent?: string,
  ): ModelReply =>
    usesChatCompletions ? { chat: { name, args, ...(reasoningContent ? { reasoningContent } : {}) } }
      : { gemini: { functionCall: { name, args: scenario === antigravity ? { ...args, toolSummary } : args } } };
  const captures: Capture[] = [];
  try {
    const turns = single ? [{ prompt: toolPrompt }] : reuseTurns;
    for (const [index, { prompt }] of turns.entries()) {
      const invocation = index === 3 ? secondInvocation : index === 4 ? reusedInvocation : firstInvocation;
      const ordinary = !single && (index === 0 || index === 2);
      const reuse = index === 4;
      let step = reuse ? 1 : 0;
      const fromRequest = endpoint.scriptedRequests.length;
      endpoint.setReply((body) => {
        const system = contentText(body.systemInstruction);
        if (system.startsWith("You are a conversation title generator.")) return undefined;
        const messages = body.input ?? body.messages ?? body.contents ?? [];
        if (!contentText(messages).includes(prompt)) return undefined;
        if (ordinary) return { text: "OK" };
        const phase = step++;
        expect(phase).toBeLessThanOrEqual(2);
        if (scenario === "codex") return nativeCodexReply(body, phase, invocation);
        if (scenario === "claude") {
          return claudeMcpReply(body, phase, advertisedToolName(body, invocation.tool), invocation);
        }
        const result = usesChatCompletions
          ? array(body.messages).findLast((entry) => entry.role === "tool")?.content
          : (body.contents ?? []).flatMap(({ parts }) =>
            (parts ?? []).flatMap(({ functionResponse }) => functionResponse ?? [])).at(-1)?.response;
        if (phase === 0) {
          return sendGatewayCall(
            resolveGatewayToolName(body, "search_mcp_tools"),
            { query: invocation.tool, limit: 1 },
            "Find the fixture lookup tool",
            scenario === openCode ? `Searching for ${invocation.tool}.` : undefined,
          );
        }
        if (phase === 1) {
          if (!reuse) {
            const resultText = contentText(result);
            const candidates = [typeof result === "string" ? result : undefined,
              result && typeof result === "object" && "output" in result ? result.output : undefined, resultText];
            let found;
            for (const candidate of candidates) {
              if (typeof candidate !== "string") continue;
              const listing = candidate.split("\n").find((line) => line.startsWith('{"tools":'));
              if (listing) { found = JSON.parse(listing).tools[0]; break; }
            }
            expectGatewayDiscovery(found, reviewDefinition(mcp, invocation.tool));
            const { connectionId, toolName, schemaRevision } = found;
            identities.set(invocation.tool, { connectionId, toolName, schemaRevision });
          }
          return sendGatewayCall(resolveGatewayToolName(body, "call_mcp_tool"), {
            ...identities.get(invocation.tool), arguments: approvedArguments,
          }, "Look up the fixture", scenario === openCode ? `Invoking ${invocation.tool}.` : undefined);
        }
        expect(JSON.stringify(result)).toContain(resultText);
        return {};
      });
      const capture = await measureTurn(index, prompt);
      endpoint.assertScript();
      const toolRequests = endpoint.scriptedRequests.slice(fromRequest);
      expect(toolRequests, `${scenario} turn ${index + 1}`).toHaveLength(ordinary ? 1 : reuse ? 2 : 3);
      captures.push({ ...capture, toolRequests });
    }
    const expected = single ? [firstInvocation] : [firstInvocation, secondInvocation, reusedInvocation];
    expect(approvals, `${scenario} approvals`).toHaveLength(expected.length);
    expect(geminiGenericApprovals, "Gemini gateway calls use only the connection's source approval").toEqual([]);
    for (const [index, { tool }] of expected.entries()) {
      const approval = approvals[index];
      if (gatewayRoute) {
        expect(approval).toMatchObject({
          threadId, serverName: "reviews", _meta: { tool_params_display: [{ name: "field_0", value: "approved" }] },
        });
      } else if (scenario === "claude") {
        expect(approval).toMatchObject({ threadId, toolName: expect.stringContaining(tool), arguments: approvedArguments });
      } else {
        expect(approval).toMatchObject({ threadId, _meta: { tool_name: tool, tool_params: approvedArguments } });
      }
    }
    for (const { id, listingLog } of mcp.catalogs) {
      const calls = await readFile(listingLog + ".calls", "utf8").catch((error) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      expect(calls.split("\n").filter(Boolean).map((line) => JSON.parse(line)), `calls received by ${id}`)
        .toEqual(id === "reviews" ? expected
          .map(({ tool }) => ({ name: tool, arguments: approvedArguments })) : []);
    }
    return captures;
  } finally { stop(); }
}

describe("workspace benchmark Git configuration", () => {
  const overrides = { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };

  beforeAll(() => {
    for (const [key, value] of Object.entries(overrides)) vi.stubEnv(key, value);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it("preserves caller overrides through benchmark setup", () => {
    const { GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM } = process.env;
    expect({ GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM }).toEqual(overrides);
  });
});

// The desktop can fall back to a worker after two seconds. This fixture must
// exercise verified plain launches, so give the real probe the test's deadline.
function pinnedAntigravityProbe(
  signal: AbortSignal,
  run: (command: string, args: string[], options: {
    cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; maxBuffer: number; windowsHide: boolean;
  }) => Promise<{ stdout: string }> = promisify(execFile),
) {
  return async (command: string, cwd: string, env: NodeJS.ProcessEnv) =>
    (await run(command, ["--version"], { cwd, env, signal, maxBuffer: 4096, windowsHide: true })).stdout;
}

it("keeps a slow pinned Antigravity probe under the workspace test deadline", async ({ signal }) => {
  const read = pinnedAntigravityProbe(signal, async (command, args, options) => {
    expect([command, args]).toEqual(["fixture-agy", ["--version"]]);
    expect(options.signal).toBe(signal);
    expect(options).not.toHaveProperty("timeout");
    return { stdout: "1.5.20\n" };
  });
  await expect(read("fixture-agy", "/fixture", {})).resolves.toBe("1.5.20\n");
});

async function captureModelRequests(
  scenario: Scenario,
  codexExecutable: string,
  antigravityExecutable: string,
  { agentToolsViaMcp, comparison, extraAcpExecutable, largeMcpCatalog, projectInstructionsCwd, workspaceIsolation, capabilities,
    legacyCodexCatalog, timings = createPhaseTimings(), stop }: BenchmarkOptions = {},
): Promise<Capture[]> {
  const provider = harness(scenario);
  const fixture = openCodeFixture(scenario);
  const diagnostics = fixture ? openCodeStartDiagnostics() : undefined;
  const home = await mkdtemp(path.join(os.tmpdir(), "pwragent-model-request-"));
  const cwd = projectInstructionsCwd ?? comparison?.cwd ?? home;
  const codexPolicy = comparison && provider === "codex"
    ? { approvalPolicy: "never", sandbox: "workspace-write" }
    : {};
  const endpoint = await startModelEndpoint(scenario);
  const db = openInMemoryStateDb();
  // Use empty credential/config directories and route HTTP clients only to loopback.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: path.join(home, "claude-home"),
    XDG_CONFIG_HOME: path.join(home, "config"), XDG_STATE_HOME: path.join(home, "state"),
    NO_PROXY: "127.0.0.1", HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1",
    ANTHROPIC_BASE_URL: endpoint.origin, DISABLE_NONESSENTIAL_MODEL_CALLS: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
    GEMINI_API_KEY: "fixture-key", GOOGLE_GEMINI_BASE_URL: endpoint.origin,
    ...MANAGED_ANTIGRAVITY_ENV,
    ...MANAGED_OPENCODE_ENV,
  };
  let registry: ReturnType<typeof createDesktopBackendRegistry> | undefined;
  let settings: DesktopSettingsService | undefined;
  let restoreSettings: (() => void) | undefined;
  const startThread = CodexAppServerClient.prototype.startThread;
  const startTurn = CodexAppServerClient.prototype.startTurn;
  const codexTurns = legacyCodexCatalog ? vi.spyOn(CodexAppServerClient.prototype, "startTurn") : undefined;
  const codexStarts = legacyCodexCatalog === "refresh"
    ? vi.spyOn(CodexAppServerClient.prototype, "startThread").mockImplementationOnce(function (this: CodexAppServerClient, params) {
      return startThread.call(this, { ...params, dynamicTools: [
        ...(params.dynamicTools ?? []),
        { type: "function", name: legacyCodexCatalogMarker, description: "Fixture from the creation-time catalog.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false }, deferLoading: false },
      ] });
    }) : undefined;
  try {
    const scratch = path.join(home, "scratch");
    let codexCommand = codexExecutable;
    if (workspaceIsolation) {
      await mkdir(scratch);
      // Match the owner-process launch directory even for the shared Codex
      // server. Claude's SDK starts the executable with the workspace cwd.
      if (provider === "codex") {
        codexCommand = path.join(home, "codex-from-owner");
        const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
        await writeFile(codexCommand,
          `#!/bin/sh\ncd ${shellQuote(workspaceIsolation.ownerCwd)} || exit 1\nexec ${shellQuote(codexExecutable)} "$@"\n`,
          { mode: 0o700 });
      }
    }
    await writeFile(path.join(home, "config.toml"), [
      `model = "${codexModel}"`, 'model_provider = "fixture"', 'web_search = "disabled"',
      `approval_policy = "${codexPolicy.approvalPolicy ?? "never"}"`,
      `sandbox_mode = "${codexPolicy.sandbox ?? "read-only"}"`,
      ...(workspaceIsolation ? [`developer_instructions = "${configuredInstructions}"`] : []),
      "[features]", "apps = false", "plugins = false",
      "[model_providers.fixture]", 'name = "Synthetic model endpoint"', `base_url = "${endpoint.origin}/v1"`,
      'wire_api = "responses"', "requires_openai_auth = false",
    ].join("\n"));
    const claude = path.join(home, "claude");
    if (provider === "claude") {
      const bundled = await resolveBundledClaudeExecutable();
      if (!bundled) throw new Error("The benchmark requires the pinned Claude SDK binary");
      await timings.time("copy the Claude executable", () => copyFile(bundled, claude));
      await chmod(claude, 0o755);
    }
    if (provider === antigravity) {
      const settingsDirectory = path.join(home, ".gemini", "antigravity-cli");
      await mkdir(settingsDirectory, { recursive: true });
      await writeFile(path.join(settingsDirectory, "settings.json"), JSON.stringify({ modelProvider: "gemini", autoUpdate: false }));
    }
    if (provider === geminiCli) {
      const dir = path.join(home, ".gemini");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "settings.json"), JSON.stringify({
        general: { enableAutoUpdate: false }, security: { auth: { selectedType: "gemini-api-key" } }, telemetry: { enabled: false },
      }));
    }
    if (provider === kimiCode) {
      const dir = path.join(home, ".kimi-code");
      env.KIMI_CODE_HOME = dir;
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "config.toml"), [
        'default_model = "fixture"', "telemetry = false", "[providers.fixture]",
        'type = "openai"', `base_url = "${endpoint.origin}/v1"`, 'api_key = "fixture-key"',
        "[models.fixture]", 'provider = "fixture"', 'model = "gpt-5.5"', "max_context_size = 262144",
        'capabilities = ["tool_use"]',
      ].join("\n"));
    }
    if (fixture) {
      const dir = path.join(home, "opencode-config");
      await mkdir(dir, { recursive: true });
      const built = buildOpenCodeProviderConfig({
        providers: [
          {
            id: fixture.id,
            name: "Fixture OpenCode",
            baseUrl: endpoint.origin + fixture.route,
            models: [fixture.model],
            discoverModels: false,
          },
        ],
        providerKeys: { [fixture.id]: "fixture-key" },
      });
      if (!built) throw new Error("Failed to build OpenCode fixture provider config.");
      const configPath = path.join(dir, "opencode.json");
      await writeFile(
        configPath,
        JSON.stringify({ ...built.config, model: `${fixture.id}/${fixture.model}` }, null, 2),
        { mode: 0o600 },
      );
      env.OPENCODE_CONFIG = configPath;
      Object.assign(env, built.env);
    }
    if (comparison?.mode === "cli" && provider !== geminiCli && provider !== kimiCode && provider !== openCode) {
      const cli = {
        codex: { executable: codexExecutable, args: ["exec", "--skip-git-repo-check", "--json", initialPrompt] },
        claude: { executable: claude, args: ["--print", "--output-format", "json", "--model", "sonnet", initialPrompt] },
        [antigravity]: { executable: antigravityExecutable, args: ["--output-format", "json", `--print=${initialPrompt}`] },
      }[provider];
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = execFile(cli.executable, cli.args, {
          cwd, env: { ...env, ANTHROPIC_API_KEY: "fixture-key" },
          timeout: 25_000, maxBuffer: 256 * 1024,
        }, (error, output) => error ? reject(error) : resolve(output));
        child.stdin?.end();
      });
      expect(stdout).toContain(answer);
      return [{ metrics: turnMetrics(endpoint.requests, initialPrompt), requests: endpoint.requests }];
    }

    const acpAgentStore = new AcpAgentStore(db);
    if (provider === antigravity) {
      acpAgentStore.upsertInstalledAgent({
        backendId: antigravity, registryId: "antigravity", name: "Antigravity",
        ...(workspaceIsolation && process.env.PWRAGENT_MODEL_BENCH_AGY_VERSION
          ? { version: process.env.PWRAGENT_MODEL_BENCH_AGY_VERSION } : {}),
        distributionKind: "local", distributionSource: "agy", installStatus: "installed", authStatus: "not-required",
        verificationStatus: "not-applicable", allowlistRuleId: "local-antigravity-cli", installedAt: 1, updatedAt: 1,
        launchDescriptor: {
          backendId: antigravity, registryId: "antigravity", distributionKind: "local",
          command: antigravityExecutable, args: [
            ...(workspaceIsolation ? ANTIGRAVITY_ACP_STRATEGY.spawn.args : ["acp"]),
            "--disable-telemetry", "--cloud_code_endpoint", endpoint.origin,
          ],
          cwd: workspaceIsolation?.ownerCwd ?? cwd, env: {},
        },
      });
    }
    if (provider === geminiCli || provider === kimiCode || provider === openCode) {
      if (!extraAcpExecutable) throw new Error(`Missing pinned executable for ${provider}`);
      const registryId = provider.slice(4);
      acpAgentStore.upsertInstalledAgent({
        backendId: provider, registryId, name: registryId,
        distributionKind: "local", distributionSource: extraAcpExecutable, installStatus: "installed", authStatus: "not-required",
        verificationStatus: "not-applicable", allowlistRuleId: `local-${registryId}-cli`, installedAt: 1, updatedAt: 1,
        launchDescriptor: {
          backendId: provider, registryId, distributionKind: "local", command: extraAcpExecutable,
          args: provider === geminiCli ? ["--acp", "--model", "gemini-2.5-pro"]
            : provider === openCode ? ["acp", "--print-logs", "--log-level", "ERROR"] : ["acp"],
          cwd: workspaceIsolation?.ownerCwd ?? cwd, env: {},
        },
      });
    }
    const codexClient = new CodexAppServerClient({
      command: codexCommand, env, directoryResolver: async () => [],
      resolveCommand: async () => ({ command: codexCommand, source: "config" }),
    });
    const includeFixtureResource = capabilities === true && provider === antigravity;
    const scopedAntigravity = provider === antigravity && workspaceIsolation && process.env.PWRAGENT_MODEL_BENCH_AGY_VERSION;
    const mcp = largeMcpCatalog || includeFixtureResource || scopedAntigravity
      ? await createLargeMcpCatalog(home, includeFixtureResource)
      : undefined;
    if (legacyCodexCatalog) {
      const configPath = path.join(home, "pwragent.toml");
      await writeFile(configPath, [
        "[experimental]", "codex_tool_discovery = false",
        ...(scenario === portableCodex ? [
          "[[models.codex.providers]]",
          `id = "${portableProvider}"`, 'name = "Portable discovery fixture"', `base_url = "${endpoint.origin}${portableRoute}"`,
          `models = ["${portableModel}"]`, "discover_models = false", 'tool_discovery = "portable"',
          "[[models.codex.provider_model_metadata]]",
          `provider = "${portableProvider}"`, `base_url = "${endpoint.origin}${portableRoute}"`,
          `model = "${portableModel}"`, "context_window = 262144", "supports_portable_discovery = true",
        ] : []),
      ].join("\n"));
      settings = new DesktopSettingsService({
        env, codexHome: home, configPath, secretStore: new MemoryDesktopSecretStore(),
      });
      vi.spyOn(settings, "resolveCodexCommandPreference").mockReturnValue(codexCommand);
      vi.spyOn(settings, "resolveCodexCommand").mockResolvedValue({ command: codexCommand, source: "config" });
      vi.spyOn(settings, "resolveCodexSpawnEnv").mockReturnValue(env);
      vi.spyOn(settings, "resolveCodexSpawnEnvAsync").mockResolvedValue(env);
      const settingsSpy = vi.spyOn(desktopSettings, "getDesktopSettingsService").mockReturnValue(settings);
      restoreSettings = () => settingsSpy.mockRestore();
      if (scenario === portableCodex) expect(settings.resolveCodexModelProviders()).toEqual([expect.objectContaining({
        id: portableProvider, models: [portableModel], toolDiscovery: "portable",
        modelMetadata: [expect.objectContaining({ id: portableModel, contextWindow: 262144 })],
      })]);
    }
    const overlayStore = new SqliteOverlayStore(db);
    const acpSessionLifecycle: string[] = [];
    const aliasesBySession = new Map<string, string>();
    const acpTransports: AcpStdioJsonRpcTransport[] = [];
    const workspaceLaunches = new Map<string, AcpStdioJsonRpcTransport["antigravityLaunch"]>();
    let phasePrompts: Array<{ name: string; text: string }> = [];
    registry = createDesktopBackendRegistry({
      ...(agentToolsViaMcp === undefined ? {} : { resolveCodexAgentToolsMcp: () => agentToolsViaMcp }),
      ...(legacyCodexCatalog ? {} : { codexClient }), overlayStore, messagingStore: null,
      ...(capabilities ? { acpSessionIdleCloseMs: 0 } : {}),
      ...(workspaceIsolation ? { createScratchProjectDirectory: async () => scratch } : {}),
      mcpConnectionService: mcp?.service ?? null,
      discoverLocalAcpAgents: async () => [],
      acpAgentStore, acpSessionStore: new AcpSessionStore(db),
      ...(scopedAntigravity ? { acpRolloutStore: new AcpRolloutStore(path.join(home, "acp-rollouts")) } : {}),
      createAcpTransport: (agent) => {
        if (!agent.launchDescriptor) throw new Error("Missing benchmark ACP launch descriptor.");
        const transport = new AcpStdioJsonRpcTransport({
          launchDescriptor: agent.launchDescriptor, baseEnv: env,
          ...(diagnostics ? { spawn: diagnostics.spawn } : {}),
          ...(scopedAntigravity && workspaceIsolation
            ? { readAntigravityVersion: pinnedAntigravityProbe(workspaceIsolation.signal) } : {}),
        });
        if (capabilities || workspaceIsolation) {
          acpTransports.push(transport);
          const request = transport.request.bind(transport);
          vi.spyOn(transport, "request").mockImplementation(async (method, params, timeoutMs) => {
            if (provider === antigravity && workspaceIsolation && method === "session/prompt") {
              const prompt = contentText(params?.prompt);
              for (const { name, text } of phasePrompts) {
                if (prompt.includes(text)) workspaceLaunches.set(name, transport.antigravityLaunch);
              }
            }
            if (method === "session/close" || method === "session/load" || method === "session/resume") {
              acpSessionLifecycle.push(method);
            }
            const result = await request(method, params, timeoutMs);
            if (scopedAntigravity && transport.antigravityPlain
              && (method === "session/new" || method === "session/load" || method === "session/resume")) {
              // A new session gets its protocol ID in the reply. A load names
              // the existing ID in the request, even when the alias rotates.
              const id = method === "session/new" ? (result as { sessionId: string }).sessionId : params?.sessionId;
              const servers = params?.mcpServers as Array<{ name: string }>;
              const aliases = servers.map(({ name }) => name).filter((name) => name.startsWith("pwragent-s-"));
              expect(aliases).toHaveLength(1);
              expect(id).toBeTypeOf("string");
              aliasesBySession.set(String(id), aliases[0]!);
            }
            if (provider === antigravity && workspaceIsolation
              && process.env.PWRAGENT_MODEL_BENCH_AGY_VERSION && method === "initialize") {
              await request("authenticate", { methodId: "gemini-api-key" });
            }
            return result;
          });
        }
        return transport;
      },
      claudeBackendOptions: {
        store: new ClaudeSessionStore(path.join(home, "claude-store")),
        inspectInstallation: async () => ({ executable: claude, authStatus: "signed-in" }),
        discoverModels: async () => [],
        resolveEnv: async () => env,
        // Production strips inherited API keys. Inject this dummy only at the
        // SDK boundary so the real CLI can authenticate to the local endpoint.
        query: (args) => query({ ...args, options: {
          ...args.options, env: { ...args.options?.env, ANTHROPIC_API_KEY: "fixture-key" },
        } }),
      },
    });
    // The finally block below awaits the same close and reports its errors.
    const closeOnStop = () => { void registry!.close().catch(() => {}); };
    stop?.throwIfAborted();
    stop?.addEventListener("abort", closeOnStop, { once: true });
    const startThread = (workspace: string | undefined, persona: string | null = instructions) => registry!.startThread({
      backend: provider, cwd: workspace, ...codexPolicy,
      ...(mcp ? { mcpConnectionIds: mcp.connectionIds } : {}),
      ...(provider === "codex"
        ? {
            model: scenario === portableCodex
              ? `@${portableProvider}/${portableModel}`
              : codexModel,
          }
        : provider === "claude" ? { model: "sonnet" } : {}),
      ...(comparison || persona === null ? {} : { agent: { name: "Checkout test fixture", instructions: persona } }),
    }).catch((error: unknown) => {
      if (diagnostics) diagnostics.failed = true;
      throw error;
    });
    if (workspaceIsolation) {
      const terminal = new Map<string, string[]>();
      const seenTurns = new Map<string, Set<string>>();
      registry.onEvent(({ backend, notification }) => {
        if (backend !== provider || (notification.method !== "turn/completed" && notification.method !== "turn/failed")) return;
        const { threadId, turnId } = notification.params;
        if (turnId) {
          const seen = seenTurns.get(threadId) ?? new Set<string>();
          if (seen.has(turnId)) return;
          seen.add(turnId);
          seenTurns.set(threadId, seen);
        }
        const turns = terminal.get(threadId) ?? [];
        turns.push(notification.method);
        terminal.set(threadId, turns);
      });
      const sessions = await Promise.all(Object.entries(workspaceIsolation.workspaces).map(async ([name, workspace]) =>
        ({ name, ...(await timings.time(`${scenario} start ${name}`, () =>
          startThread(workspace, provider === "codex" && !workspace ? null : `fixture-persona-${name}`))) })));
      let offset = 0;
      const captures: Capture[] = [];
      const frontCount = process.env.PWRAGENT_MODEL_BENCH_AGY_VERSION ? 3 : 1;
      const phases = provider === antigravity ? ["first", "reload", "post-compact"] : ["first", "follow-up"];
      for (const [index, phase] of phases.entries()) {
        workspaceLaunches.clear();
        if (phase === "post-compact") {
          const { threadId } = sessions[0]!;
          await timings.time(`${scenario} compact`, async () => {
            await registry!.compactThread({ backend: provider, threadId });
            await waitForWorkspaceTurn(registry!, { backend: provider, threadId }, terminal, index);
          });
          terminal.get(threadId)!.pop();
        }
        const turns = sessions.map(({ name, threadId }) => ({ name, text: workspacePrompt(name, phase), threadId }));
        phasePrompts = turns;
        await Promise.all(turns.map(async ({ name, threadId, text }) => {
          const identity = { backend: provider, threadId };
          await timings.time(`${scenario} ${phase} accept ${name}`, () =>
            registry!.startTurn({ ...identity, input: [{ type: "text", text }] }));
          await timings.time(`${scenario} ${phase} turn ${name}`, () =>
            waitForWorkspaceTurn(registry!, identity, terminal, index));
        }));
        const requests = endpoint.requests.slice(offset);
        offset = endpoint.requests.length;
        if (provider === antigravity) {
          const backend = registry.constructionPorts().acpBackend;
          const aliases = new Set<string>();
          for (const { name, text, threadId } of turns) {
            const first = firstProjectRequest(requests, text);
            const definitions = modelToolDefinitions(first);
            const { servers, tools } = antigravityLazyCatalog(first);
            const lazy = definitions.includes('"name":"call_mcp_tool"') && tools?.includes("call_pwragent_tool");
            const scoped = Boolean(lazy && servers[0]?.startsWith("pwragent-s-"));
            const unscoped = definitions.includes('"name":"mcp_pwragent_call_pwragent_tool"');
            const launch = workspaceLaunches.get(name);
            workspaceIsolation.launchRows.push(
              `| ${name} | ${phase} | ${launch?.mode ?? "unknown"} | ${launch?.probe ?? "unknown"} | ${launch?.probeMs ?? "–"} | ${scoped} | ${unscoped} |`,
            );
            expect.soft(launch?.mode, `${name} ${phase} launch`).toBe(scopedAntigravity ? "plain" : "worker");
            expect.soft(scopedAntigravity ? scoped : unscoped, `${name} ${phase} keeps the PwrAgent MCP namespace`).toBe(true);
            if (scopedAntigravity) {
              const session = backend.getSession(antigravity, threadId)!;
              const expected = aliasesBySession.get(session.agentSessionId ?? session.sessionId);
              const actual = antigravityLazyServer(first);
              expect(actual, `${name} ${phase} uses its session's ACP registration`).toBe(expected);
              aliases.add(actual);
            }
          }
          if (scopedAntigravity) expect(aliases.size).toBe(turns.length);
        }
        captures.push({ metrics: turnMetrics(requests, turns[0]!.text), requests });
        if (phase === "first" && provider === antigravity) {
          await timings.time(`${scenario} titles`, () => registry!.whenThreadTitleGenerationSettledForTests());
          expect(acpTransports).toHaveLength(frontCount);
          for (const transport of acpTransports) expect(transport.antigravityPlain).toBe(Boolean(scopedAntigravity));
          await timings.time(`${scenario} close for reload`, () => Promise.all(acpTransports.map((transport) => transport.close())));
          aliasesBySession.clear();
        }
      }
      if (provider === antigravity) {
        expect(
          acpSessionLifecycle.some((method) => method === "session/resume" || method === "session/load"),
        ).toBe(true);
        expect(acpTransports).toHaveLength(frontCount * 2);
      }
      if (scopedAntigravity) {
        const orchard = sessions.find(({ name }) => name === "orchard")!;
        const peer = sessions.find(({ name }) => name === "peer")!;
        const backend = registry.constructionPorts().acpBackend;
        const turn = async (threadId: string, text: string) => {
          const completed = terminal.get(threadId)?.length ?? 0;
          const first = endpoint.requests.length;
          await timings.time(`${scenario} scoped turn: ${text}`, async () => {
            await registry!.startTurn({ backend: antigravity, threadId, input: [{ type: "text", text }] });
            await waitForWorkspaceTurn(registry!, { backend: antigravity, threadId }, terminal, completed);
          });
          return endpoint.requests.slice(first);
        };
        const toolPrompt = "Check the scoped PwrAgent tools.";
        endpoint.setReply((body) => {
          const last = body.contents?.at(-1);
          if (!JSON.stringify(last)?.includes(toolPrompt)) return undefined;
          const server = antigravityLazyServer(body);
          return { gemini: { functionCall: { name: "call_mcp_tool", args: {
            ServerName: server, ToolName: "tool_search", Arguments: { query: "read_tool_guide", limit: 1 },
          } } } };
        });
        const discovery = await turn(orchard.threadId, toolPrompt);
        endpoint.assertScript();
        expect(discovery.some(({ body }) => body.contents?.at(-1)?.parts?.some(({ functionResponse }) =>
          functionResponse?.response.output?.includes("read_tool_guide")))).toBe(true);
        await timings.time(`${scenario} add a root`, () =>
          backend.syncSessionAdditionalDirectories(antigravity, orchard.threadId, [workspaceIsolation.workspaces.garden!]));
        const peerPrompt = "Reply OK from the original single-root workspace.";
        const extraPrompt = "Reply OK from the thread with an extra root.";
        const extra = firstProjectRequest(await turn(orchard.threadId, extraPrompt), extraPrompt);
        antigravityLazyServer(extra, false);
        expect(JSON.stringify(extra)).toContain("garden-instruction-marker");
        const peerRequest = firstProjectRequest(await turn(peer.threadId, peerPrompt), peerPrompt);
        antigravityLazyServer(peerRequest);
        expect(JSON.stringify(peerRequest)).not.toContain("garden-instruction-marker");
        await timings.time(`${scenario} remove the root`, () =>
          backend.syncSessionAdditionalDirectories(antigravity, orchard.threadId, []));
        const source = backend.getSession(antigravity, orchard.threadId)!;
        backend.upsertSession({ ...source, cwd: workspaceIsolation.workspaces.garden!, requiresAgentSessionRebind: true });
        const movedPrompt = "Reply OK from the destination workspace.";
        const moved = firstProjectRequest(await turn(orchard.threadId, movedPrompt), movedPrompt);
        antigravityLazyServer(moved, false);
        expect(JSON.stringify(moved)).toContain("garden-instruction-marker");
        expect(JSON.stringify(moved)).not.toContain("orchard-instruction-marker");
        expect(backend.getSession(antigravity, orchard.threadId)?.antigravityPrimaryCwd).toBe(workspaceIsolation.workspaces.garden);

        const archived = backend.getSession(antigravity, peer.threadId)!;
        backend.upsertSession({ ...archived, archivedAt: Date.now() });
        await timings.time(`${scenario} archive`, () => backend.prepareWorktreeArchive(antigravity, peer.threadId));
        await timings.time(`${scenario} restore`, () => backend.restoreWorktreeSession(antigravity, peer.threadId));
        const { archivedAt: _archivedAt, ...restored } = backend.getSession(antigravity, peer.threadId)!;
        backend.upsertSession(restored);
        const restoredPrompt = "Reply OK after restoring the original workspace.";
        const restoredRequest = firstProjectRequest(await turn(peer.threadId, restoredPrompt), restoredPrompt);
        antigravityLazyServer(restoredRequest);
        expect(JSON.stringify(restoredRequest)).toContain("orchard-instruction-marker");
        expect(JSON.stringify(restoredRequest)).not.toContain("garden-instruction-marker");
      }
      return captures;
    }
    const { threadId } = await timings.time(`${scenario} start`, () => startThread(cwd));
    const terminal: Array<{ method: string; params: unknown }> = [];
    registry.onEvent(({ backend, notification }) => {
      if (backend === provider && (notification.method === "turn/completed" || notification.method === "turn/failed")
        && notification.params.threadId === threadId) {
        terminal.push(notification);
      }
    });
    let checkedReplies = 0;
    async function measureTurn(index: number, text: string): Promise<Capture> {
      const start = endpoint.requests.length;
      await timings.time(`${scenario} accept turn ${index + 1}`, () =>
        registry!.startTurn({ backend: provider, threadId, ...codexPolicy, input: [{ type: "text", text }] }));
      await timings.time(`${scenario} turn ${index + 1}`, () =>
        vi.waitFor(() => expect(terminal[index]).toBeDefined(), { timeout: 15_000 }));
      if (capabilities) endpoint.assertScript();
      expect(terminal[index]!.method, JSON.stringify({ terminal: terminal[index], paths: endpoint.paths })).toBe("turn/completed");
      await timings.time(`${scenario} titles after turn ${index + 1}`, () => registry!.whenThreadTitleGenerationSettledForTests());
      const requests = endpoint.requests.slice(start);
      if (fixture || scenario === portableCodex) {
        const expectedRoute = fixture ? fixture.route + "/chat/completions" : portableRoute + "/responses";
        const expectedModel = fixture?.model ?? portableModel;
        const conversation = requests.filter(({ body }) => !isTitleRequest(body));
        expect(conversation.length).toBeGreaterThan(0);
        for (const { route, body } of conversation) {
          expect(route).toBe(expectedRoute);
          expect(body).toMatchObject({ model: expectedModel, stream: true });
          if (fixture) {
            expectChatHistory(body, endpoint.chatReplies, checkedReplies++);
            continue;
          }
          portableExecTool(body);
          expect(JSON.stringify(body.input)).not.toContain('"type":"additional_tools"');
        }
      }
      const metrics = turnMetrics(requests, text, comparison ? undefined : instructions);
      if (provider === antigravity) {
        const expectedTitleCalls = index === 0 ? 1 : 0;
        const nativeTitleCalls = requests.filter(({ body }) => isNativeTitleRequest(body)).length;
        expect.soft(nativeTitleCalls, "Antigravity native title calls").toBe(expectedTitleCalls);
        expect.soft(metrics.title.calls, "Antigravity total title calls").toBe(expectedTitleCalls);
        expect.soft(metrics.title.bytes, "Antigravity title body bytes")
          .toBeLessThanOrEqual(index === 0 ? antigravityFirstTitleByteCeiling : 0);
      }
      return { metrics, requests };
    }
    if (mcp && (provider === antigravity || provider === geminiCli || provider === kimiCode || provider === openCode)) {
      const report = await registry.describeThreadMcpConnections({ backend: provider, threadId });
      expect(Boolean(report.managedConnectionsViaGateway)).toBe(scenario === antigravity ? antigravityUsesGateway : true);
      expect(report.connections.map(({ connectionId }) => connectionId)).toEqual(mcp.connectionIds);
      if (report.managedConnectionsViaGateway) expect(mcp.service.registerBridge).not.toHaveBeenCalled();
    }
    if (capabilities) {
      if (provider === geminiCli || provider === kimiCode) throw new Error("Use the five-turn gateway scenario.");
      if (provider === antigravity) {
        const captures = await exerciseAntigravityCapabilities({
          endpoint, registry, threadId, measureTurn,
          stopMonitorCreation: () => overlayStore.setThreadJobMonitorCreation({ backend: antigravity, threadId, enabled: false }),
        });
        const closeIndex = acpSessionLifecycle.indexOf("session/close");
        const reopenIndex = acpSessionLifecycle.findIndex(
          (method, index) =>
            index > closeIndex
            && (method === "session/load" || method === "session/resume"),
        );
        expect(closeIndex).toBeGreaterThanOrEqual(0);
        expect(reopenIndex).toBeGreaterThan(closeIndex);
        return captures;
      }
      endpoint.setReply(guideScript(provider, agentToolsViaMcp));
      const stop = registry.onEvent(async ({ backend, notification }) => {
        if (backend !== "claude" || notification.method !== "item/commandExecution/requestApproval"
          || notification.params.threadId !== threadId) return;
        const { requestId, turnId, acpMcpToolName } = notification.params;
        if (acpMcpToolName !== "mcp__pwragent__read_tool_guide"
          && acpMcpToolName !== "pwragent / read_tool_guide" && acpMcpToolName !== "read_tool_guide") return;
        await registry!.submitServerRequest({ backend, threadId, turnId: String(turnId), requestId: String(requestId),
          response: { decision: "accept" } });
      });
      try {
        const capture = await measureTurn(0, agentToolsViaMcp === undefined ? "Find the PwrAgent workflow guide and read it." : initialPrompt);
        expect(endpoint.scriptedRequests).toHaveLength(3);
        expectCapabilityOrientation({ requests: endpoint.scriptedRequests.slice(0, 1) }, provider);
        return [{ ...capture, toolRequests: endpoint.scriptedRequests }];
      } finally { stop(); }
    }
    if (mcp && (largeMcpCatalog === "reuse" || (largeMcpCatalog === "exercise" && provider === openCode))) {
      return await exerciseToolReuse({
        scenario: provider, registry, threadId, endpoint, mcp, measureTurn, single: largeMcpCatalog === "exercise",
      });
    }
    if (largeMcpCatalog === "exercise" && mcp) {
      const runTurn = () => measureTurn(0, toolPrompt);
      if (provider === antigravity) {
        const exercise = antigravityUsesGateway ? exerciseAntigravityGatewayTools : exerciseAntigravityNativeTools;
        return [await exercise(registry, threadId, endpoint, mcp, runTurn)];
      }
      if (provider !== "codex" && provider !== "claude") throw new Error("Unexpected tool route");
      return [await exerciseCodexAndClaudeTools(provider, registry, threadId, endpoint, mcp, runTurn)];
    }
    if (legacyCodexCatalog === "refresh" && codexTurns) {
      // Keep the creation-time catalog for one request to model a thread last
      // used on a runtime without refresh. The follow-up uses the real adapter.
      codexTurns.mockImplementationOnce(function (this: CodexAppServerClient, params) {
        return startTurn.call(this, { ...params, dynamicTools: undefined });
      });
    }
    const first = await measureTurn(0, initialPrompt);
    if (projectInstructionsCwd) return [first];
    const next = await measureTurn(1, nextPrompt);
    expectCapabilityOrientation(first, provider);
    expectCapabilityOrientation(next, provider);
    if (legacyCodexCatalog === "refresh") {
      for (const { body } of first.requests.filter(({ body }) => !isTitleRequest(body))) {
        expect(modelToolDefinitions(body).includes(legacyCodexCatalogMarker), "creation-time catalog reached the model").toBe(true);
      }
      for (const { body } of next.requests.filter(({ body }) => !isTitleRequest(body))) {
        expect(modelToolDefinitions(body).includes(legacyCodexCatalogMarker), "resumed request replaced the creation-time catalog").toBe(false);
      }
    }
    if (codexTurns) {
      const turns = codexTurns.mock.calls.map(([params]) => params).filter((params) => params.threadId === threadId);
      expect(turns).toHaveLength(2);
      for (const turn of turns) {
        if (legacyCodexCatalog === "frozen") expect(turn.dynamicTools).toBeUndefined();
        else expect(turn.dynamicTools).toEqual(expect.arrayContaining([expect.objectContaining({
          name: "pwragent", tools: expect.arrayContaining(capabilityNames.map((name) =>
            expect.objectContaining({ name, deferLoading: true }))),
        })]));
      }
      endpoint.setReply(codexCatalogScript(scenario === portableCodex ? portableCodex : "codex"));
      await measureTurn(2, "Find the PwrAgent workflow guide and read it.");
      endpoint.assertScript();
      expect(endpoint.scriptedRequests).toHaveLength(4);
      return [first, next];
    }
    if (fixture) {
      const followUp = firstProjectRequest(next.requests, nextPrompt);
      expect(contentText(array(followUp.messages).filter(({ role }) => role === "user"))).toContain(initialPrompt);
    }
    if (mcp) {
      if (provider === openCode || (provider === antigravity && antigravityUsesGateway)) {
        for (const capture of [first, next]) {
          const primary = capture.requests.find(({ body, bytes }) => bytes === capture.metrics.primaryBytes && !isTitleRequest(body))!;
          const definitions = JSON.stringify(primary.body.tools);
          for (const name of ["search_mcp_tools", "call_mcp_tool"]) {
            const prefix = provider === openCode ? "pwragent_" : "mcp_pwragent_";
            expect.soft(definitions).toContain(`"name":"${prefix}${name}"`);
          }
          expect.soft(definitions).not.toMatch(/fixture_(inventory|reviews|support)_lookup_/);
        }
      } else {
        for (const { id, listingLog } of mcp.catalogs) {
          const listings = await readFile(listingLog, "utf8").catch(() => "");
          expect(listings.trim().split("\n"), `${provider} lists the ${id} fixture over MCP`).toContain(String(toolsPerConnection));
        }
      }
    }
    return [first, next];
  } finally {
    try {
      await timings.time(`${scenario} close`, async () => { await registry?.close(); });
    } finally {
      // Drain stderr through close. Concurrent starts share one ACP child.
      if (diagnostics?.failed) console.error(`${scenario} session start — OpenCode stderr\n${diagnostics.report()}`);
      restoreSettings?.();
      codexTurns?.mockRestore();
      codexStarts?.mockRestore();
      await settings?.closeCommandDiscovery();
      db.close();
      await endpoint.close();
      // The SDK closes its stream before the CLI finishes its last cache writes.
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

// Conversation byte ceilings leave headroom for native runtime and OS metadata.
const ceilings: Record<Provider, Metrics> = {
  codex: {
    firstBytes: 58_000, firstCalls: 1, nextBytes: 59_000, nextCalls: 1,
    firstPrimaryBytes: 58_000, firstInputBytes: 2_600, firstInstructionBytes: 38_000, firstToolBytes: 16_500,
    nextPrimaryBytes: 59_000, nextInputBytes: 3_500, nextInstructionBytes: 38_000, nextToolBytes: 16_500,
  },
  claude: {
    firstBytes: 74_000, firstCalls: 1, nextBytes: 75_000, nextCalls: 1,
    firstPrimaryBytes: 74_000, firstInputBytes: 1_250, firstInstructionBytes: 28_000, firstToolBytes: 44_000,
    nextPrimaryBytes: 75_000, nextInputBytes: 1_600, nextInstructionBytes: 29_000, nextToolBytes: 44_000,
  },
  [antigravity]: {
    firstBytes: 55_000, firstCalls: 1, nextBytes: 57_000, nextCalls: 1,
    firstPrimaryBytes: 55_000, firstInputBytes: 1_650, firstInstructionBytes: 21_000, firstToolBytes: 32_000,
    nextPrimaryBytes: 56_000, nextInputBytes: 2_500, nextInstructionBytes: 21_000, nextToolBytes: 32_000,
  },
};

type CatalogMetrics = Pick<Metrics, "firstBytes" | "nextBytes" | "firstToolBytes" | "nextToolBytes" | "firstCalls" | "nextCalls">;
const mcpCeilings: Record<CatalogCase, CatalogMetrics> = {
  codex: { firstBytes: 55_000, nextBytes: 55_000, firstToolBytes: 16_000, nextToolBytes: 16_000, firstCalls: 1, nextCalls: 1 },
  claude: { firstBytes: 88_000, nextBytes: 90_000, firstToolBytes: 40_000, nextToolBytes: 40_000, firstCalls: 1, nextCalls: 1 },
  [antigravity]: antigravityUsesGateway
    ? { firstBytes: 56_000, nextBytes: 56_000, firstToolBytes: 34_000, nextToolBytes: 34_000, firstCalls: 1, nextCalls: 1 }
    : { firstBytes: 124_000, nextBytes: 124_000, firstToolBytes: 100_000, nextToolBytes: 100_000, firstCalls: 1, nextCalls: 1 },
  [kimi]: { firstBytes: 44_000, nextBytes: 45_000, firstToolBytes: 30_000, nextToolBytes: 30_000, firstCalls: 1, nextCalls: 1 },
  [deepSeek]: { firstBytes: 44_000, nextBytes: 45_000, firstToolBytes: 30_000, nextToolBytes: 30_000, firstCalls: 1, nextCalls: 1 },
};

type ToolUseMetrics = { bytes: number; primaryBytes: number; toolBytes: number; continuationBytes: number; calls: number; roundTripCalls: number };
const toolUseCeilings: Record<CatalogCase, ToolUseMetrics> = {
  codex: { bytes: 168_000, primaryBytes: 57_000, toolBytes: 18_500, continuationBytes: 115_000, calls: 3, roundTripCalls: 2 },
  claude: { bytes: 270_000, primaryBytes: 91_000, toolBytes: 40_000, continuationBytes: 181_000, calls: 3, roundTripCalls: 2 },
  [antigravity]: antigravityUsesGateway
    ? { bytes: 300_000 - antigravityFirstTitleByteCeiling, primaryBytes: 62_000, toolBytes: 36_500, continuationBytes: 239_000, calls: 5, roundTripCalls: 4 }
    : { bytes: 240_000, primaryBytes: 120_000, toolBytes: 100_000, continuationBytes: 120_000, calls: 2, roundTripCalls: 1 },
  [kimi]: { bytes: 138_000, primaryBytes: 47_000, toolBytes: 33_000, continuationBytes: 94_000, calls: 3, roundTripCalls: 2 },
  [deepSeek]: { bytes: 138_000, primaryBytes: 47_000, toolBytes: 33_000, continuationBytes: 94_000, calls: 3, roundTripCalls: 2 },
};

function budget<T extends Record<string, number>>(description: string, observed: T, limits: T) {
  for (const key of Object.keys(limits) as Array<keyof T>) {
    expect.soft(observed[key], `${description} ${String(key)}`).toBeLessThanOrEqual(limits[key]);
  }
}

function hasFullMcpSchemas({ requests }: Capture): boolean {
  return requests.some(({ body }) => JSON.stringify(body).includes(catalogMarker));
}

it("detects eager MCP schemas advertised only by a title helper", () => {
  const sample = (body: RequestBody) => ({ body, route: "/v1/responses", bytes: jsonBytes(body) });
  const primary = sample({ input: [{ role: "user", content: [{ type: "input_text", text: initialPrompt }] }] });
  const helper = sample({
    input: [{ role: "user", content: [{ type: "input_text", text: titleHelperPromptPrefix }] }],
    tools: [{ name: "lookup", description: catalogMarker }],
  });
  const requests = [primary, helper];
  const metrics = turnMetrics(requests, initialPrompt);
  expect(metrics.calls).toBe(1);
  expect(hasFullMcpSchemas({ metrics, requests: [primary] })).toBe(false);
  expect(hasFullMcpSchemas({ metrics, requests })).toBe(true);
});

const codexExecutable = process.env.PWRAGENT_MODEL_BENCH_CODEX;
const antigravityExecutable = process.env.PWRAGENT_MODEL_BENCH_AGY;
const artifactPath = process.env.PWRAGENT_MODEL_BENCH_RESULT;
const mcpArtifactPath = process.env.PWRAGENT_MODEL_BENCH_MCP_RESULT;
const wireArtifactPath = process.env.PWRAGENT_MODEL_BENCH_WIRE_RESULT;
const refreshCodexExecutable = process.env.PWRAGENT_MODEL_BENCH_REFRESH_CODEX;
const discoveryArtifactPath = process.env.PWRAGENT_MODEL_BENCH_CODEX_DISCOVERY_RESULT;
for (const [boundary, executable] of [["frozen", codexExecutable], ["refresh", refreshCodexExecutable]] as const) {
  it.runIf(Boolean(executable)).each(["codex", portableCodex] as const)(
    `%s defers handoff and Job Monitors with legacy discovery off (${boundary} catalog)`,
    async (provider) => {
      const [first, next] = await captureModelRequests(provider, executable!, "", { legacyCodexCatalog: boundary });
      if (discoveryArtifactPath) await appendFile(discoveryArtifactPath, JSON.stringify({
        provider, boundary, first: first.metrics, next: next.metrics,
      }) + "\n");
    },
    30_000,
  );
}

function groupToolDeclarations(declared: WireObject[]) {
  const fixture: WireObject[] = [];
  const pwragent: WireObject[] = [];
  const native: WireObject[] = [];
  for (const tool of declared) {
    const name = String(tool.function ? object(tool.function).name : tool.name);
    if (/fixture_(inventory|reviews|support)_lookup_/u.test(name)) {
      fixture.push(tool);
    } else if ((tool.type === "namespace" && name === "pwragent")
      || /^(?:mcp(?:__|_))?pwragent(?:__|_)/u.test(name)) {
      pwragent.push(tool);
    } else {
      native.push(tool);
    }
  }
  return { fixture, pwragent, native };
}

async function reportToolReuse(provider: BenchmarkCase, captures: Capture[]) {
  const rows = [
    `### ${provider} five-turn wire capture (bytes)`, "",
    "| Turn | Request | Request bytes (ceiling) | Harness declarations | PwrAgent declarations | Selected MCP declarations | Discovery payloads | Tool definitions total (ceiling) |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  const ceiling = reuseCeilings[provider];
  const measurements = [];
  const groupBytes = (group: WireObject[]) => group.length === 0 ? 0 : jsonBytes(group);
  for (const [index, capture] of captures.entries()) {
    for (const [request, { body, bytes }] of capture.toolRequests!.entries()) {
      const declared = array(body.tools ?? []).flatMap((tool) =>
        tool.functionDeclarations ? array(tool.functionDeclarations) : [tool]);
      const { fixture, pwragent, native } = groupToolDeclarations(declared);
      const tools = toolDefinitionBytes(body);
      const discoveryBytes = tools - jsonBytes(body.tools ?? []);
      const nativeBytes = groupBytes(native);
      const pwragentBytes = groupBytes(pwragent);
      if (provider === "codex" && index === 0 && request === 0) {
        expect(pwragentBytes, "Codex's native PwrAgent namespace contributes to the PwrAgent bytes").toBeGreaterThan(0);
      }
      measurements.push({
        bytes, requestCeiling: ceiling.requests[index]!, nativeBytes, pwragentBytes, toolBytes: tools, toolCeiling: ceiling.tools,
      });
      expect.soft(bytes, `${provider} ${reuseTurns[index]!.label} request ${request + 1}`).toBeLessThanOrEqual(ceiling.requests[index]!);
      expect.soft(tools, `${provider} ${reuseTurns[index]!.label} tool definition bytes`).toBeLessThanOrEqual(ceiling.tools);
      if (index === 0 || index === 2) {
        const loaded = [...JSON.stringify(body).matchAll(
          /full-model-request-mcp-catalog-fixture: field \d+ for (\w+) lookup (\d+)/gu,
        )].map(([, connection, tool]) => `fixture_${connection}_lookup_${tool}`);
        // Claude exposes the explicitly learned schema again and the other
        // routes can replay their earlier discovery result in history.
        expect(loaded.filter((name) => index === 0 || name !== selectedTool)).toEqual([]);
      }
      const phase = request === 0 ? "Primary" : (index === 1 || index === 3) && request === 1
        ? "After search" : "After invocation";
      rows.push(`| ${reuseTurns[index]!.label} | ${phase} | ${bytes} (${ceiling.requests[index]}) | ${nativeBytes} | ${pwragentBytes} | ${groupBytes(fixture)} | ${discoveryBytes} | ${tools} (${ceiling.tools}) |`);
    }
  }
  const report = rows.join("\n") + "\n";
  if (wireArtifactPath) {
    const { PWRAGENT_MODEL_BENCH_BASE_SHA: sha, GITHUB_BASE_REF: ref } = process.env;
    const testedBase = sha && ref ? { sha, ref } : undefined;
    await appendFile(wireArtifactPath, JSON.stringify({ version: 2, provider, requests: measurements, testedBase }) + "\n");
  }
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, report);
  console.info(report);
}
const openCodeExecutable = process.env.PWRAGENT_MODEL_BENCH_OPENCODE;
const pinnedAdditionalAcp = [
  [geminiCli, process.env.PWRAGENT_MODEL_BENCH_GEMINI],
  [kimiCode, process.env.PWRAGENT_MODEL_BENCH_KIMI],
  [openCode, openCodeExecutable],
  [kimi, openCodeExecutable],
  [deepSeek, openCodeExecutable],
] as const;

describe("acp:opencode MCP gateway and Chat Completions accounting", () => {
  it("returns a child without stderr so the transport can handle the spawn error", () => {
    // EMFILE can leave the child without pipes before its asynchronous error.
    const child = new ChildProcess();
    const diagnostics = openCodeStartDiagnostics(() => child);
    expect(diagnostics.spawn("opencode", ["acp"], {})).toBe(child);
  });

  it("reports the OpenCode cause across pipe reads without the rejected request's headers", () => {
    const record = "timestamp=2026-12-29T16:00:02Z level=ERROR run=fixture message=failed "
      + 'error="SQLiteError: fixture storage unavailable"';
    const dump = 'Error handling request {\n  headers: [{ name: "Authorization", value: "Bearer private" }]\n}\n';
    const output = `${record}\n${dump}`;
    for (let cut = 0; cut <= output.length; cut++) {
      const stderr = new PassThrough();
      const diagnostics = openCodeStartDiagnostics();
      diagnostics.listen(stderr);
      stderr.write(output.slice(0, cut));
      stderr.end(output.slice(cut));
      expect(diagnostics.report()).toBe(record);
    }
  });

  it("routes acp:opencode through the managed MCP connection gateway", () => {
    expect(usesManagedAcpConnectionGateway(openCode)).toBe(true);
  });

  it.each(capabilityNames)("rejects eager OpenCode declarations for %s", (name) => {
    const body: RequestBody = {
      messages: [{ role: "user", content: "PwrAgent capabilities. Delegate handoff_task create_monitor_delegation read_tool_guide" }],
      tools: [{ type: "function", function: { name: `pwragent_${name}` } }],
    };
    const check = (request: RequestBody) => expectCapabilityOrientation({
      requests: [{ body: request, route: "/v1/chat/completions", bytes: jsonBytes(request) }],
    }, openCode);
    check({ ...body, tools: [] });
    expect(() => check(body)).toThrow(`${name} must stay deferred`);
  });

  it("rejects a discovery result that lost the selected input schema", () => {
    const definition = { name: selectedTool, inputSchema: { properties: { field_0: { type: "string" } } } };
    const found = { connectionId: "reviews", toolName: selectedTool, schemaRevision: "revision", definition };
    expectGatewayDiscovery(found, definition);
    expect(() => expectGatewayDiscovery({ ...found, definition: { name: selectedTool } }, definition)).toThrow();
  });

  it("recognizes OpenCode native agent=title Chat Completions requests", () => {
    const titleBody: RequestBody = {
      model: "fixture-model",
      messages: [
        { role: "system", content: "You are a title generator. You output ONLY a thread title. Nothing else." },
        { role: "user", content: initialPrompt },
      ],
    };
    const conversationBody: RequestBody = {
      model: "fixture-model",
      messages: [
        { role: "system", content: instructions },
        { role: "user", content: initialPrompt },
      ],
    };
    expect(isNativeTitleRequest(titleBody)).toBe(true);
    expect(isNativeTitleRequest(conversationBody)).toBe(false);
    const titleSample: Sample = { body: titleBody, route: "/v1/chat/completions", bytes: jsonBytes(titleBody) };
    const conversationSample: Sample = { body: conversationBody, route: "/v1/chat/completions", bytes: jsonBytes(conversationBody) };
    const metrics = turnMetrics([titleSample, conversationSample], initialPrompt, instructions);
    expect(metrics.calls).toBe(1);
    expect(metrics.title).toEqual({ bytes: titleSample.bytes, calls: 1 });
  });

  // The scripted model issues one call at a time. Its result must follow
  // that call exactly once, even after more prompts enter the history.
  it.each(["duplicate", "out of order", "orphan"] as const)("rejects %s tool results during replay", (fault) => {
    const reply = { id: "a", name: "pwragent_tool_search", args: {} };
    const call = { role: "assistant", tool_calls: [{ id: reply.id, function: { name: reply.name, arguments: "{}" } }] };
    const result = { role: "tool", tool_call_id: reply.id, content: "result" };
    expectChatHistory({ messages: [call, result] }, [reply]);
    const messages = fault === "duplicate" ? [call, result, result]
      : fault === "out of order" ? [result, call]
      : [call, result, { ...result, tool_call_id: "unknown" }];
    expect(() => expectChatHistory({ messages }, [reply])).toThrow();
  });

  it("visits each serialized message once when pairing tool results", () => {
    const replies = Array.from({ length: 8 }, (_, i) => ({ id: String(i), name: "pwragent_tool_search", args: {} }));
    const transcript = replies.flatMap(({ id, name }) => [
      { role: "assistant", tool_calls: [{ id, function: { name, arguments: "{}" } }] },
      { role: "tool", tool_call_id: id, content: "result" },
    ]);
    let visits = 0;
    const messages = new Proxy(transcript, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/u.test(key)) visits++;
        return Reflect.get(target, key, receiver);
      },
    });
    expectChatHistory({ messages }, replies);
    expect(visits).toBe(transcript.length);
  });

  it("classifies mixed declarations in one pass with fixture names taking priority", () => {
    let reads = 0;
    const named = (name: string) => ({ get name() { reads++; return name; } });
    const lookup = named(`mcp__pwragent_reviews__${selectedTool}`);
    const native = named("bash");
    const gateway = { function: named("pwragent_search_mcp_tools") };
    const namespace = { type: "namespace", name: "pwragent" };
    const groups = groupToolDeclarations([native, lookup, gateway, namespace]);
    expect(reads).toBe(3);
    expect(groups).toEqual({ native: [native], fixture: [lookup], pwragent: [gateway, namespace] });
  });

  it("charges Chat Completions gateway discovery outputs and preserves reasoning_content continuations", () => {
    const installed = [
      { type: "function", function: { name: "pwragent_search_mcp_tools", parameters: { type: "object" } } },
      { type: "function", function: { name: "pwragent_call_mcp_tool", parameters: { type: "object" } } },
    ];
    const discoveryContent = JSON.stringify({
      tools: [{ connectionId: "reviews", toolName: selectedTool, description: catalogMarker }],
    });
    const primaryBody: RequestBody = {
      model: "fixture-model",
      messages: [
        { role: "system", content: instructions },
        { role: "user", content: initialPrompt },
      ],
      tools: installed,
    };
    const continuationBody: RequestBody = {
      model: "fixture-model",
      messages: [
        { role: "system", content: instructions },
        { role: "user", content: initialPrompt },
        {
          role: "assistant",
          reasoning_content: "Searching PwrAgent MCP gateway for the fixture tool.",
          tool_calls: [{ id: "call_1", type: "function", function: { name: "pwragent_search_mcp_tools", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "call_1", content: discoveryContent },
      ],
      tools: installed,
    };
    const reply = {
      id: "call_1", name: "pwragent_search_mcp_tools", args: {},
      reasoningContent: "Searching PwrAgent MCP gateway for the fixture tool.",
    };
    expectChatHistory(continuationBody, [reply]);
    const missingReasoning = structuredClone(continuationBody);
    delete array(missingReasoning.messages)[2]!.reasoning_content;
    expect(() => expectChatHistory(missingReasoning, [reply])).toThrow("reasoning_content for call_1");
    expect(toolDefinitionBytes(primaryBody)).toBe(jsonBytes(installed));
    expect(toolDefinitionBytes(continuationBody) - jsonBytes(installed)).toBe(jsonBytes(discoveryContent));
    const samples: Sample[] = [
      { body: primaryBody, route: "/v1/chat/completions", bytes: jsonBytes(primaryBody) },
      { body: continuationBody, route: "/v1/chat/completions", bytes: jsonBytes(continuationBody) },
    ];
    const metrics = turnMetrics(samples, initialPrompt, instructions);
    expect(metrics.calls).toBe(2);
    expect(metrics.bytes).toBe(samples[0]!.bytes + samples[1]!.bytes);
    expect(metrics.toolBytes).toBe(toolDefinitionBytes(continuationBody));
  });
});
for (const [provider, executable] of pinnedAdditionalAcp) {
  if (provider === kimi || provider === deepSeek) {
    it.runIf(Boolean(executable))(`${provider} discovers and calls the authored PwrAgent guide`, async () => {
      await captureModelRequests(provider, codexExecutable ?? "codex", antigravityExecutable ?? "agy", {
        extraAcpExecutable: executable, capabilities: true,
      });
    }, 30_000);
  }
  it.runIf(Boolean(executable))(`${provider} traces five turns from discovery through reuse`, async () => {
    const captures = await captureModelRequests(provider, codexExecutable ?? "codex", antigravityExecutable ?? "agy", {
      extraAcpExecutable: executable, largeMcpCatalog: "reuse",
    });
    await reportToolReuse(provider, captures);
  }, 45_000);
}
it.runIf(Boolean(codexExecutable && antigravityExecutable)).each(providers)(
  "%s traces five turns from discovery through reuse",
  async (provider) => {
    const captures = await captureModelRequests(provider, codexExecutable!, antigravityExecutable!, { largeMcpCatalog: "reuse" });
    await reportToolReuse(provider, captures);
  },
  45_000,
);
it.runIf(Boolean(codexExecutable && antigravityExecutable))(
  "Antigravity searches PwrAgent capabilities, validates arguments and reuses a tool after reload",
  async () => {
    await captureModelRequests(antigravity, codexExecutable!, antigravityExecutable!, { capabilities: true });
  },
  30_000,
);

it.runIf(Boolean(codexExecutable && antigravityExecutable)).each(["codex", "claude"] as const)(
  "%s discovers and calls the authored PwrAgent guide",
  async (provider) => {
    await captureModelRequests(provider, codexExecutable!, antigravityExecutable!, { capabilities: true });
  },
  30_000,
);
it.runIf(Boolean(artifactPath || (codexExecutable && antigravityExecutable)))(
  "keeps outbound model requests bounded on first turns and follow-ups",
  async () => {
    if (!codexExecutable || !antigravityExecutable) throw new Error("Set both pinned agent executable paths.");
    const results = [];
    for (const provider of providers) {
      const [firstCapture, nextCapture] = await captureModelRequests(provider, codexExecutable, antigravityExecutable);
      const first = firstCapture!.metrics;
      const next = nextCapture!.metrics;
      const observed = {
        firstBytes: first.bytes, firstCalls: first.calls, firstPrimaryBytes: first.primaryBytes,
        firstInputBytes: first.inputBytes, firstInstructionBytes: first.instructionBytes, firstToolBytes: first.toolBytes,
        nextBytes: next.bytes, nextCalls: next.calls, nextPrimaryBytes: next.primaryBytes,
        nextInputBytes: next.inputBytes, nextInstructionBytes: next.instructionBytes, nextToolBytes: next.toolBytes,
      };
      results.push({ provider, observed, ceilings: ceilings[provider], title: { first: first.title, next: next.title } });
    }
    if (artifactPath) {
      const baseSha = process.env.PWRAGENT_MODEL_BENCH_BASE_SHA ?? null;
      await writeFile(artifactPath, JSON.stringify({ version: 3, baseSha, results }) + "\n");
    }
    for (const { provider, observed, ceilings: limits } of results) {
      for (const key of Object.keys(limits) as Array<keyof Metrics>) {
        expect.soft(observed[key], `${provider} ${key}`).toBeLessThanOrEqual(limits[key]);
      }
    }
  },
  80_000,
);

describe("240 configured MCP tools", () => {
  type CatalogRow = {
    provider: CatalogCase; first: MeasuredTurn; next: MeasuredTurn;
    ceilings: CatalogMetrics; fullSchemasAdvertised: boolean[];
  };
  const catalogs = new Map<CatalogCase, CatalogRow>();
  const toolUse = new Map<CatalogCase, { provider: CatalogCase; observed: ToolUseMetrics; ceilings: ToolUseMetrics; title: Traffic }>();

  afterAll(async () => {
    const results = catalogCases.flatMap((provider) => catalogs.get(provider) ?? []);
    if (mcpArtifactPath && (catalogs.size || toolUse.size)) {
      const baseSha = process.env.PWRAGENT_MODEL_BENCH_BASE_SHA ?? null;
      await writeFile(mcpArtifactPath, JSON.stringify({
        version: 6, baseSha, antigravityNative: !antigravityUsesGateway,
        results, toolUse: [...toolUse.values()],
      }) + "\n");
    }
  });

  for (const provider of catalogCases) {
    const isOpenCode = harness(provider) === openCode;
    const pinned = isOpenCode ? openCodeExecutable : codexExecutable && antigravityExecutable;
    const testCase = it.runIf(Boolean(mcpArtifactPath || artifactPath || pinned));
    const captureCatalog = (largeMcpCatalog: "measure" | "exercise") => {
      if (!isOpenCode && (!codexExecutable || !antigravityExecutable)) throw new Error("Set both pinned agent executable paths.");
      return captureModelRequests(provider, codexExecutable ?? "codex", antigravityExecutable ?? "agy", {
        largeMcpCatalog, extraAcpExecutable: openCodeExecutable,
      });
    };
    testCase(`${provider} budgets the catalog on the first turn and follow-up`, async () => {
      const captures = await captureCatalog("measure");
      const [first, next] = captures.map(({ metrics }) => metrics);
      const limits = mcpCeilings[provider];
      const fullSchemasAdvertised = captures.map(hasFullMcpSchemas);
      const observed = {
        firstBytes: first!.bytes, firstToolBytes: first!.toolBytes, firstCalls: first!.calls,
        nextBytes: next!.bytes, nextToolBytes: next!.toolBytes, nextCalls: next!.calls,
      };
      catalogs.set(provider, { provider, first: first!, next: next!, ceilings: limits, fullSchemasAdvertised });
      budget(`${provider} large MCP catalog`, observed, limits);
      for (const [index, advertised] of fullSchemasAdvertised.entries()) {
        const expected = provider === antigravity && !antigravityUsesGateway;
        expect.soft(advertised, `${provider} fixture schema exposure on turn ${index + 1}`).toBe(expected);
      }
    }, 30_000);

    testCase(`${provider} discovers, invokes, and returns a selected MCP result`, async () => {
      const [capture] = await captureCatalog("exercise");
      const requests = capture!.toolRequests!;
      const continuations = requests.slice(1);
      const observed = {
        bytes: capture!.metrics.bytes,
        primaryBytes: Math.max(...requests.map(({ bytes }) => bytes)),
        toolBytes: Math.max(...requests.map(({ body }) => toolDefinitionBytes(body))),
        continuationBytes: continuations.reduce((total, { bytes }) => total + bytes, 0),
        calls: capture!.metrics.calls,
        roundTripCalls: continuations.length,
      };
      const limits = toolUseCeilings[provider];
      toolUse.set(provider, { provider, observed, ceilings: limits, title: capture!.metrics.title });
      expect(observed.roundTripCalls, `${provider} tool results reaching the model`).toBe(limits.roundTripCalls);
      budget(`${provider} scripted tool use`, observed, limits);
    }, 30_000);
  }
});

const comparisonPath = process.env.PWRAGENT_MODEL_BENCH_COMPARISON;
it.runIf(Boolean(comparisonPath))("compares Desktop first turns and follow-ups with fresh CLI turns", async () => {
  if (!codexExecutable || !antigravityExecutable) throw new Error("Set both pinned agent executable paths.");
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-model-workspace-")));
  try {
    await writeFile(path.join(cwd, "checkout.test.ts"), "// Synthetic checkout test for the model request comparison.\n");
    const results = [];
    for (const provider of providers) {
      const [desktop, desktopFollowUp] = await captureModelRequests(provider, codexExecutable, antigravityExecutable, { comparison: { cwd, mode: "desktop" } });
      const [cli] = await captureModelRequests(provider, codexExecutable, antigravityExecutable, { comparison: { cwd, mode: "cli" } });
      const modelFor = (capture: Capture) => {
        const mainRequest = capture.requests.find(({ body, bytes }) => bytes === capture.metrics.primaryBytes && !isTitleRequest(body))!;
        return mainRequest.body.model ?? mainRequest.route;
      };
      const model = modelFor(desktop!);
      expect(modelFor(desktopFollowUp!)).toBe(model);
      expect(modelFor(cli!)).toBe(model);
      const expectedTitleCalls = provider === "claude" ? 0 : 1;
      expect(desktop!.metrics.title.calls, `${provider} first-turn title traffic`).toBe(expectedTitleCalls);
      expect(desktopFollowUp!.metrics.title.calls, `${provider} follow-up title traffic`).toBe(0);
      results.push({ provider, model, desktop, desktopFollowUp, cli });
    }
    // This local opt-in contains synthetic request bodies. CI uploads only sizes.
    await writeFile(comparisonPath!, JSON.stringify({
      version: 1, prompt: initialPrompt, followUpPrompt: nextPrompt, results,
    }) + "\n", { mode: 0o600, flag: "wx" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 120_000);

// The byte at the 32 KiB chain cutoff starts a new, uniquely numbered rule.
// Keep it non-whitespace so a harness-added newline cannot mimic another byte.
function firstProjectRequest(requests: Sample[], prompt = initialPrompt) {
  const first = requests.find(({ body }) => {
    const messages = body.input ?? body.messages ?? body.contents ?? [];
    if (isTitleRequest(body)) return false;
    return messages.some((message) =>
      message && typeof message === "object" && "role" in message && message.role === "user"
      && contentText(message).includes(prompt));
  });
  expect(first, "first conversation request carrying the fixture prompt").toBeDefined();
  return first!.body;
}

const transportArtifactPath = process.env.PWRAGENT_MODEL_BENCH_CODEX_TRANSPORT_RESULT;
it.runIf(Boolean(codexExecutable && transportArtifactPath))(
  "measures OpenAI Codex first conversation request with PwrAgent tools over Dynamic Tools and MCP",
  async () => {
    const scenario = "codex";
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pwragent-transport-comparison-"));
    try {
      for (const agentToolsViaMcp of [false, true, true, false]) {
        const [capture] = await captureModelRequests(scenario, codexExecutable!, "", {
          agentToolsViaMcp, capabilities: true, projectInstructionsCwd: cwd,
        });
        const [sample, discovery] = capture!.toolRequests!;
        const body = sample!.body;
        expect(body.model).toBe(codexModel);
        const output = array(discovery!.body.input).find(({ type }) => type === "tool_search_output");
        expect(output).toBeDefined();
        expect(JSON.stringify(body).includes("pwragent_apps_")).toBe(agentToolsViaMcp);
        await appendFile(transportArtifactPath!, JSON.stringify({
          scenario, model: codexModel, agentToolsViaMcp, characters: sample!.characters, bytes: sample!.bytes,
          discoveryBytes: jsonBytes(output), afterDiscoveryBytes: discovery!.bytes, invocationSucceeded: true,
          toolDefinitionBytes: toolDefinitionBytes(body), titleHelper: capture!.metrics.title,
        }) + "\n");
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }, 120_000,
);

function projectRulesInRequest(body: RequestBody, files: { root: string; child: string }) {
  return deliveredProjectRules(contentText([body.instructions, body.system, body.systemInstruction,
    body.input, body.messages, body.contents]), files);
}

const workspacePrompt = (workspace: string, phase: string) => `Reply OK. Fixture workspace ${workspace}, phase ${phase}.`;

const projectProviders = codexExecutable && antigravityExecutable ? providers : [];
const additionalProjects = pinnedAdditionalAcp.filter(([, executable]) => executable);
const checkProjectRules = Boolean(artifactPath || projectProviders.length || additionalProjects.length);

// Every harness launches its own processes, so each one gets its own deadline.
// One shared deadline adds up the CPU contention of unrelated harnesses.
describe.runIf(checkProjectRules)("keeps owner and sibling instructions and skills outside each model request", () => {
  const names = ["owner", "orchard", "garden"] as const;
  const launchRows: string[] = [];
  const rows = [
    "### Workspace isolation (pinned harnesses)", "",
    "| Route | Workspace (phase) | Primary bytes | System text bytes | Tool bytes | Owner rule | Owner skill |",
    "| --- | --- | ---: | ---: | ---: | --- | --- |",
  ];
  let fixture = "";

  beforeAll(async () => {
    if (artifactPath && !projectProviders.length) throw new Error("Set both pinned agent executable paths.");
    fixture = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-rule-isolation-")));
    for (const name of names) {
      const dir = path.join(fixture, name);
      await mkdir(dir);
      await promisify(execFile)("git", ["init", "--quiet", dir]);
      await writeFile(path.join(dir, "AGENTS.md"), `Use rule sentinel ${name}-instruction-marker.\n`);
      for (const source of [".agents", ".claude"]) {
        const skill = path.join(dir, source, "skills", `${name}-skill`);
        await mkdir(skill, { recursive: true });
        await writeFile(path.join(skill, "SKILL.md"), [
          "---", `name: ${name}-skill`, `description: Use skill sentinel ${name}-skill-marker.`, "---",
          "When requested, explain how to label the fixture.", "",
        ].join("\n"));
      }
    }
  });

  afterAll(async () => {
    if (launchRows.length) {
      rows.push("", "### Antigravity workspace launches", "",
        "| Workspace | Phase | Mode | Version probe | Probe ms | Scoped dispatcher | Unscoped dispatcher |",
        "| --- | --- | --- | --- | ---: | --- | --- |", ...launchRows);
    }
    const report = rows.join("\n") + "\n";
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, report);
    console.info(report);
    if (fixture) await rm(fixture, { recursive: true, force: true });
  });

  it.for([...projectProviders.map((provider) => [provider, undefined] as const), ...additionalProjects])(
    "%s", { timeout: 45_000 }, async ([provider, extraAcpExecutable], { signal, onTestFailed }) => runHarnessCase(`${provider} workspace isolation`, onTestFailed, async ({ timings, stop }) => {
      const pinnedVersion = process.env.PWRAGENT_MODEL_BENCH_AGY_VERSION;
      if (pinnedVersion && provider === antigravity) {
        const { stdout } = await timings.time("version probe", () =>
          promisify(execFile)(antigravityExecutable!, ["--version"], { signal }));
        expect(stdout.trim()).toBe(pinnedVersion);
      }
      const workspaces = {
        orchard: path.join(fixture, "orchard"),
        garden: path.join(fixture, "garden"),
        scratch: undefined,
        ...(provider === antigravity ? { peer: path.join(fixture, "orchard") } : {}),
      };
      const aliases = provider === geminiCli ? names.map((name) => path.join(fixture, name, "GEMINI.md")) : [];
      try {
        for (const alias of aliases) await symlink("AGENTS.md", alias);
        const captures = await captureModelRequests(provider, codexExecutable ?? "codex", antigravityExecutable ?? "agy", {
          extraAcpExecutable, timings, stop,
          workspaceIsolation: {
            ownerCwd: path.join(fixture, "owner"),
            workspaces,
            launchRows,
            signal,
          },
        });
        for (const [index, capture] of captures.entries()) {
          const phases = provider === antigravity ? ["first", "reload", "post-compact"] : ["first", "follow-up"];
          for (const [workspace, cwd] of Object.entries(workspaces)) {
            const phase = phases[index]!;
            const first = firstProjectRequest(capture.requests, workspacePrompt(workspace, phase));
            const wire = JSON.stringify(first);
            const rule = (name: typeof names[number]) => wire.includes(`${name}-instruction-marker`);
            const skill = (name: typeof names[number]) => wire.includes(`${name}-skill-marker`);
            const system = contentText(first.instructions ?? first.system ?? first.systemInstruction);
            rows.push(`| ${provider} | ${workspace} (${phase}) | ${capture.requests.find(({ body }) => body === first)!.bytes} | ${Buffer.byteLength(system)} | ${toolDefinitionBytes(first)} | ${rule("owner")} | ${skill("owner")} |`);
            for (const name of names) {
              const ownsWorkspace = cwd === path.join(fixture, name);
              expect.soft(rule(name), `${provider} ${workspace} ${phase} rule scope: ${name}`).toBe(ownsWorkspace);
              expect.soft(skill(name), `${provider} ${workspace} ${phase} skill scope: ${name}`).toBe(ownsWorkspace);
            }
            const configuredCodex = provider === "codex" && workspace === "scratch";
            expect.soft(wire.includes(configuredInstructions), `${provider} configured developer instructions`).toBe(configuredCodex);
            for (const name of Object.keys(workspaces)) {
              expect.soft(wire.includes(`fixture-persona-${name}`), `${provider} ${workspace} ${phase} persona: ${name}`)
                .toBe(!configuredCodex && name === workspace);
            }
          }
        }
      } finally {
        for (const alias of aliases) await rm(alias, { force: true });
      }
    }),
  );
});

it("measures the first conversation even when only a larger continuation carries the rules", () => {
  const messages = [{ role: "user", content: initialPrompt }];
  const first = { messages };
  const later = { messages, system: projectInstructionFile("root") };
  const titlePrompt = `${titleHelperPromptPrefix}\n${initialPrompt}`;
  const bodies = [
    { messages: [{ role: "user", content: titlePrompt }] },
    { messages: [{ role: "user", content: [{ type: "text", text: titlePrompt }] }] },
    { messages, systemInstruction: { parts: [{ text: "You are a conversation title generator." }] } },
    first, later,
  ];
  const samples = bodies.map((body) => ({ body, route: "/v1/messages", bytes: jsonBytes(body) }));
  expect(firstProjectRequest(samples) === first).toBe(true);
});

it("counts project rules split across content blocks", () => {
  const root = projectInstructionFile("root");
  const half = root.length / 2;
  const body = { system: [{ text: root.slice(0, half) }, { text: "Other context." }, { text: root.slice(half) }] };
  const files = { root, child: projectInstructionFile("child") };
  expect(projectRulesInRequest(body, files).root === root).toBe(true);
  // A split inside a label is packaging too. A duplicate or a truncated
  // final rule, on the other hand, must remain visible in the measurement.
  const split = half + 5;
  const partial = root.slice(half, half + 100);
  const duplicate = { system: [{ text: root.slice(0, split) }, { text: root.slice(split) }, { text: partial }] };
  expect(projectRulesInRequest(duplicate, files).root === root + partial).toBe(true);
});

describe.runIf(checkProjectRules)("measures nested project instructions in the first model request", () => {
  const root = projectInstructionFile("root");
  const child = projectInstructionFile("child");
  const rows = [
    "### Nested project instructions on the first model request", "",
    "| Backend | Project files | Root bytes | Child bytes |", "| --- | --- | ---: | ---: |",
  ];
  let project = "";
  let cwd = "";

  beforeAll(async () => {
    if (artifactPath && !projectProviders.length) throw new Error("Set both pinned agent executable paths.");
    expect(Buffer.byteLength(root)).toBe(20 * 1024);
    expect(Buffer.byteLength(child)).toBe(20 * 1024);
    project = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-rule-fixture-")));
    cwd = path.join(project, "child");
    await mkdir(cwd);
    await promisify(execFile)("git", ["init", "--quiet", project]);
    await writeFile(path.join(project, "AGENTS.md"), root);
    await writeFile(path.join(cwd, "AGENTS.md"), child);
  });

  afterAll(async () => {
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, rows.join("\n") + "\n");
    if (project) await rm(project, { recursive: true, force: true });
  });

  it.for([
    ...projectProviders.map((provider) => ({ provider, files: "AGENTS.md", alias: undefined, extraAcpExecutable: undefined })),
    ...additionalProjects.map(([provider, extraAcpExecutable]) => {
      const alias = provider === geminiCli ? "GEMINI.md" : undefined;
      return { provider, extraAcpExecutable, alias, files: alias ? `AGENTS.md + ${alias} symlinks` : "AGENTS.md" };
    }),
    ...(projectProviders.length
      ? [{ provider: "claude" as const, alias: "CLAUDE.md", files: "AGENTS.md + CLAUDE.md symlinks", extraAcpExecutable: undefined }]
      : []),
  ])("$provider with $files", { timeout: 30_000 }, async (
    { provider, files, alias, extraAcpExecutable }, { onTestFailed },
  ) => runHarnessCase(`${provider} nested instructions`, onTestFailed, async ({ timings, stop }) => {
    const aliases = alias ? [project, cwd].map((dir) => path.join(dir, alias)) : [];
    try {
      for (const link of aliases) await symlink("AGENTS.md", link);
      const [capture] = await captureModelRequests(provider, codexExecutable ?? "codex", antigravityExecutable ?? "agy", {
        projectInstructionsCwd: cwd, extraAcpExecutable, timings, stop,
      });
      const first = firstProjectRequest(capture!.requests);
      const delivered = projectRulesInRequest(first, { root, child });
      rows.push(`| ${provider} | ${files} | ${Buffer.byteLength(delivered.root)} | ${Buffer.byteLength(delivered.child)} |`);
      const childLimit = provider === "codex" ? 12 * 1024 : 20 * 1024;
      // Compare content as well as size to catch missing, repeated or reordered rules.
      expect.soft(delivered.root === root, `${provider} ${files} root rules`).toBe(true);
      expect.soft(delivered.child === child.slice(0, childLimit), `${provider} ${files} child rules`).toBe(true);
    } finally {
      for (const link of aliases) await rm(link, { force: true });
    }
  }));
});

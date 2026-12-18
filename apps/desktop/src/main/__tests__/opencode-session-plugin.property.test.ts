import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { stageOpenCodeRuntimeConfig } from "../acp/opencode-provider-config";
import { OPENCODE_PROMPT_ID_META, OPENCODE_SESSION_SIGNAL_METHOD, prepareOpenCodePrompt } from "../acp/opencode-session-plugin";

type Message = {
  info: { role: string; finish?: string; summary?: boolean };
  parts: Array<{ id?: string; type: string; text: string; synthetic?: boolean; metadata?: Record<string, unknown> }>;
};

type SessionHooks = {
  "chat.message": (input: { sessionID: string }, output: { message: { id: string }; parts: Message["parts"] }) => Promise<void>;
  event: (input: { event: { type: string; properties: Record<string, unknown> } }) => Promise<void>;
  "experimental.chat.messages.transform": (input: object, output: { messages: Message[] }) => Promise<void>;
  "experimental.compaction.autocontinue": (input: { sessionID: string }, output: { enabled: boolean }) => Promise<void>;
};

async function withSessionHooks(
  test: (hooks: SessionHooks) => Promise<void>,
  history?: Message[],
): Promise<void> {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pwragent-opencode-session-test-"));
  try {
    const staged = await stageOpenCodeRuntimeConfig(undefined, { tempRoot, sessionPlugin: true });
    expect(staged).toBeDefined();
    const { plugin } = JSON.parse(await readFile(staged!.configPath, "utf8")) as { plugin: string[] };
    expect(plugin).toHaveLength(1);
    const module = await import(/* @vite-ignore */ plugin[0]!) as {
      PwrAgentSession: (context?: {
        client: { session: { messages: () => Promise<{ data: Message[] }> } };
      }) => Promise<SessionHooks>;
    };
    await test(await module.PwrAgentSession(history ? {
      client: { session: { messages: async () => ({ data: history }) } },
    } : undefined));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

describe("OpenCode session plugin", () => {
  it("gives the model the exact referenced path, including names repeated under home", async () => {
    await withSessionHooks(async (hooks) => {
      await fc.assert(fc.asyncProperty(
        fc.constantFrom("bb", "one more folder", "a(b)", "file%20.txt"),
        async (leaf) => {
          const home = os.homedir();
          const account = path.basename(home);
          const original = `Look at [@repo](~/${encodeURIComponent(account)}/${encodeURIComponent(leaf).replaceAll("(", "%28").replaceAll(")", "%29")})`;
          const message: Message = { info: { role: "user" }, parts: [{ type: "text", text: original }] };
          const output = { messages: [message] };
          await hooks["experimental.chat.messages.transform"]({}, output);
          expect(output.messages[0]?.parts[0]?.text).toContain(JSON.stringify(`${home}/${account}/${leaf}`));
          expect(message.parts[0]?.text).toBe(original);
        },
      ));
    });
  });

  it("decodes each historical reference once across model steps and invalidates an edited part", async () => {
    await withSessionHooks(async (hooks) => {
      const decode = vi.spyOn(globalThis, "decodeURIComponent");
      try {
        const messages: Message[] = Array.from({ length: 32 }, (_, index) => ({
          info: { role: "user" },
          parts: [{ id: `part-${index}`, type: "text", text: `[@repo](~/repo%20${index})` }],
        }));
        for (let step = 0; step < 8; step++) {
          const output = { messages: structuredClone(messages) };
          await hooks["experimental.chat.messages.transform"]({}, output);
          expect(output.messages[0]?.parts[0]?.text).toContain("repo 0");
        }
        expect(decode).toHaveBeenCalledTimes(32);
        messages[0]!.parts[0]!.text = "[@repo](~/edited%20repo)";
        const updated = { messages: structuredClone(messages) };
        await hooks["experimental.chat.messages.transform"]({}, updated);
        expect(updated.messages[0]?.parts[0]?.text).toContain("edited repo");
        expect(decode).toHaveBeenCalledTimes(33);
      } finally {
        decode.mockRestore();
      }
    });
  });

  it("decodes the escaped drive separator from a Windows composer reference", async () => {
    await withSessionHooks(async (hooks) => {
      const text = "[@repo](C:%5CUsers%5Cop%5Cmy%20repo)";
      const message: Message = { info: { role: "user" }, parts: [{ type: "text", text }] };
      const output = { messages: [message] };
      await hooks["experimental.chat.messages.transform"]({}, output);
      expect(output.messages[0]?.parts[0]?.text).toBe(
        `${text} [local path: ${JSON.stringify("C:\\Users\\op\\my repo")}]`,
      );
      expect(message.parts[0]?.text).toBe(text);
    });
  });

  it("marks synthetic continuations without changing an operator who types the same words", async () => {
    await withSessionHooks(async (hooks) => {
      const text = "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.";
      const original = { type: "text", text };
      const synthetic = { ...original, synthetic: true, metadata: { compaction_continue: true } };
      await fc.assert(fc.asyncProperty(fc.shuffledSubarray([original, synthetic], {
        minLength: 2,
        maxLength: 2,
      }), async (parts) => {
        const output = { messages: [{ info: { role: "user" }, parts }] };
        await hooks["experimental.chat.messages.transform"]({}, output);
        for (const [index, part] of parts.entries()) {
          const transformed = output.messages[0]?.parts[index]?.text;
          if ("synthetic" in part) expect(transformed).toContain("still waiting for the operator");
          else expect(transformed).toBe(text);
        }
      }));
    });
  });

  it("only suppresses auto-continuation when the current request has a finished answer", async () => {
    const history: Message[] = [];
    await withSessionHooks(async (hooks) => {
      await fc.assert(fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (finished, usedTools, newRequest) => {
          const request: Message = { info: { role: "user" }, parts: [{ type: "text", text: "Look into this." }] };
          history.splice(0, history.length, request, {
            info: { role: "assistant", finish: finished ? "stop" : "tool-calls" },
            parts: [
              { type: "text", text: "Want me to make that change?" },
              ...(usedTools ? [{ type: "tool", text: "" }] : []),
            ],
          }, ...(newRequest ? [request] : []), {
            info: { role: "user" },
            parts: [{ type: "compaction", text: "" }],
          }, {
            info: { role: "assistant", summary: true },
            parts: [{ type: "text", text: "Prior context." }],
          });
          const output = { enabled: true };
          await hooks["experimental.compaction.autocontinue"]({ sessionID: "ses_test" }, output);
          expect(output.enabled).toBe(!finished || usedTools || newRequest);
        },
      ));
    }, history);
  });

  it("ties OpenCode errors to their native parent after the next prompt arrives", async () => {
    await withSessionHooks(async (hooks) => {
      const first = "8fa93870-35aa-4612-a1bd-f3811a1b9f9c";
      const second = "4d180162-848d-4241-804b-ea0a7af2d5e3";
      const sessionId = "ses_test";
      const nativePrompt = async (messageId: string, promptId: string) => {
        const original = { type: "text", text: "Continue the analysis." };
        const params = { prompt: [original], _meta: { [OPENCODE_PROMPT_ID_META]: promptId } };
        const parts = prepareOpenCodePrompt(params, true).prompt as Message["parts"];
        expect(parts).toHaveLength(2);
        await hooks["chat.message"]({ sessionID: sessionId }, { message: { id: messageId }, parts });
        expect(parts).toEqual([original]);
        expect(prepareOpenCodePrompt(params, false)).toEqual({ prompt: [original] });
      };
      const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      try {
        const send = async (type: string, extra: Record<string, unknown>) =>
          await hooks.event({ event: { type, properties: { sessionID: sessionId, ...extra } } });
        await nativePrompt("msg_first", first);
        await send("session.status", { status: { type: "retry", attempt: 1, next: 2_000 } });
        await nativePrompt("msg_second", second);
        const info = { role: "assistant", sessionID: sessionId, id: "msg_answer", parentID: "msg_first" };
        for (const name of ["MessageAbortedError", "ContextOverflowError"]) {
          await send("message.updated", { info: { ...info, error: { name } } });
        }
        const error = { name: "APIError", data: {
          message: "Free usage limit reached. Upstream data is private.", responseBody: "a private request body",
        } };
        await send("session.error", { error });
        await send("message.updated", { info: { ...info, error } });
        expect(write.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
          { jsonrpc: "2.0", method: OPENCODE_SESSION_SIGNAL_METHOD, params: {
            sessionId, promptId: first, kind: "retry", attempt: 1, next: 2_000, reason: "provider-request",
          } },
          { jsonrpc: "2.0", method: OPENCODE_SESSION_SIGNAL_METHOD, params: {
            sessionId, promptId: first, kind: "failure", reason: "free-usage-limit",
          } },
        ]);
      } finally {
        write.mockRestore();
      }
    });
  });

  it("preserves native slash command arguments when a turn ID is provided", () => {
    const prompt = [{ type: "text", text: " /compact" }];
    expect(prepareOpenCodePrompt({ prompt, _meta: {
      [OPENCODE_PROMPT_ID_META]: "8fa93870-35aa-4612-a1bd-f3811a1b9f9c", other: true,
    } }, true)).toEqual({ prompt, _meta: { other: true } });
  });
});

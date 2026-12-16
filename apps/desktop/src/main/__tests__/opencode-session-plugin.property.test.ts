import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { stageOpenCodeRuntimeConfig } from "../acp/opencode-provider-config";
import { OPENCODE_SESSION_SIGNAL_PREFIX, readOpenCodeSessionSignals } from "../acp/opencode-session-plugin";

type Message = {
  info: { role: string; finish?: string; summary?: boolean };
  parts: Array<{ id?: string; type: string; text: string; synthetic?: boolean; metadata?: Record<string, unknown> }>;
};

type SessionHooks = {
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
  it("reads only complete signals across stderr chunk boundaries", () => {
    const signal = { sessionId: "ses_test", kind: "failure", reason: "free-usage-limit" };
    const frame = OPENCODE_SESSION_SIGNAL_PREFIX + JSON.stringify(signal);
    const stderr = `foreign error\nlong line ${" ".repeat(2_000)}${frame}\n${OPENCODE_SESSION_SIGNAL_PREFIX}{invalid\n${frame}\n`;
    fc.assert(fc.property(fc.integer({ min: 1, max: stderr.length }), (size) => {
      const received: Record<string, unknown>[] = [];
      const read = readOpenCodeSessionSignals((value) => received.push(value));
      for (let start = 0; start < stderr.length; start += size) {
        read(stderr.slice(start, start + size));
      }
      expect(received).toEqual([signal]);
    }));
  });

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

  it("distinguishes retry from terminal failure and ignores abort and context overflow", async () => {
    await withSessionHooks(async (hooks) => {
      const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        const send = async (type: string, extra: Record<string, unknown>) =>
          await hooks.event({ event: { type, properties: { sessionID: "ses_test", ...extra } } });
        await send("session.status", { status: { type: "retry", attempt: 1 } });
        await send("session.error", { error: { name: "MessageAbortedError" } });
        await send("session.error", { error: { name: "ContextOverflowError" } });
        await send("session.error", { error: { name: "APIError", data: {
          message: "Free usage limit reached. Upstream data is private.",
          responseBody: "a private request body",
        } } });
        expect(write.mock.calls.map(([line]) => line)).toEqual([
          'PWRAGENT_OPENCODE_SESSION {"sessionId":"ses_test","kind":"retry","attempt":1,"reason":"provider-request"}\n',
          'PWRAGENT_OPENCODE_SESSION {"sessionId":"ses_test","kind":"failure","reason":"free-usage-limit"}\n',
        ]);
      } finally {
        write.mockRestore();
      }
    });
  });
});

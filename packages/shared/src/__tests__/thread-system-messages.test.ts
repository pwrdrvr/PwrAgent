import { describe, expect, it } from "vitest";
import {
  buildThreadCorrespondenceHeading,
  parseThreadCorrespondenceMessage,
  summarizeThreadDependencyPrompt,
} from "../contracts/thread-system-messages";
import { buildThreadMarkdownLink } from "../contracts/thread-link";

describe("summarizeThreadDependencyPrompt", () => {
  it("ignores text that is not a dependency prompt", () => {
    expect(summarizeThreadDependencyPrompt("Please continue.")).toBeUndefined();
  });

  it("keeps a single prerequisite's name and phrase, and a failure's reason", () => {
    const success = [
      "PwrAgent resumed this thread because its prerequisites were met (all of 1).",
      "- \"Decoder: counters\" finishes its turn: Turn abc completed",
    ].join("\n");
    expect(summarizeThreadDependencyPrompt(success)).toEqual({
      outcome: "success", summary: "\"Decoder: counters\" finishes its turn",
    });
    const failure = [
      "PwrAgent resumed this thread because a prerequisite failed.",
      "- Thread abc passes CI: CI failed; PR: https://github.com/example/fixture/pull/1",
    ].join("\n");
    expect(summarizeThreadDependencyPrompt(failure)).toEqual({
      outcome: "failure", summary: "Thread abc passes CI — CI failed",
    });
  });

  it("recovers the checkout identity from a saved grant, even when its plan quotes a different grant", () => {
    const verify = (id: string, key: string) =>
      `Before using the resource, verify the current grant with resource_checkout_status for resource ${JSON.stringify(id)} and request key ${JSON.stringify(key)}.`;
    const text = [
      "PwrAgent resumed this thread because its prerequisites were met (all of 1).",
      '- "Resource checkout" is granted: Allocation a1, generation 2, authority epoch 1.',
      "",
      "Do what was planned when this dependency was registered:",
      verify("wrong", "wrong"),
      "Do not poll this dependency or start a Job Monitor for it.",
      verify("machine:mach_123:cpu", 'request "abc"'),
      "Dependency abc (mode all, outcome success); prerequisites: codex: (resource_checkout).",
    ].join("\n");
    expect(summarizeThreadDependencyPrompt(text)?.resourceCheckout).toMatchObject({
      resourceId: "machine:mach_123:cpu", requestKey: 'request "abc"', name: "machine:mach_123:cpu",
      detail: "Allocation a1, generation 2, authority epoch 1.",
    });
    expect(summarizeThreadDependencyPrompt(text.replaceAll("\n", "\r\n"))).toEqual(summarizeThreadDependencyPrompt(text));
    expect(summarizeThreadDependencyPrompt(text.replace("(resource_checkout).", "(ci_passed)."))?.resourceCheckout).toBeUndefined();
  });

  it("does not match a condition phrase inside the prerequisite's title", () => {
    const text = [
      "PwrAgent resumed this thread because a prerequisite failed.",
      "- \"Docs is merged: v2\" passes CI: CI failed",
    ].join("\n");
    expect(summarizeThreadDependencyPrompt(text)?.summary).toBe("\"Docs is merged: v2\" passes CI — CI failed");
  });

  it("falls back to the raw evidence line when no condition phrase matches", () => {
    const text = [
      "PwrAgent resumed this thread because its prerequisites were met (all of 1).",
      "- \"Docs\" reached a future condition: done",
    ].join("\n");
    expect(summarizeThreadDependencyPrompt(text)?.summary).toBe("\"Docs\" reached a future condition: done");
  });
});

describe("parseThreadCorrespondenceMessage", () => {
  const link = buildThreadMarkdownLink({
    backend: "codex", threadId: "recipient", messageId: "user:turn-1", title: "Runpod [GPU] / Verda",
  });

  it("parses the destination, state, and body from the heading it builds", () => {
    const text = `${buildThreadCorrespondenceHeading(link, "queued")}\n\nFirst line.\nSecond line.`;
    expect(parseThreadCorrespondenceMessage(text)).toMatchObject({
      destination: { backend: "codex", threadId: "recipient", messageId: "user:turn-1", title: "Runpod [GPU] / Verda" },
      state: "queued",
      body: "First line.\nSecond line.",
    });
  });

  it("keeps an unknown state label and a heading-only message", () => {
    const parsed = parseThreadCorrespondenceMessage(`**Message to ${link}** · Something new`);
    expect(parsed?.state).toBeUndefined();
    expect(parsed?.body).toBe("");
    expect(parsed?.destination?.threadId).toBe("recipient");
  });

  it("ignores text without the heading", () => {
    expect(parseThreadCorrespondenceMessage("Message to someone")).toBeUndefined();
  });
});

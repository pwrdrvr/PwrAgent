import type { AgentMessageModeration } from "@pwrdrvr/codex-app-server-protocol/v2";

type Item = Record<string, unknown>;

const helpline = "[Find a helpline](https://findahelpline.com/)";
const restricted = "Codex withheld this answer.";

/** Only the identity and lifecycle of a provisional or withheld item may leave the owner. */
export function withAnswerText(item: Item, text: string): Item {
  const result: Item = { type: item.type, id: item.id, text };
  for (const key of ["phase", "createdAt", "timestamp", "startedAtMs", "completedAtMs"]) {
    if (item[key] !== undefined) result[key] = item[key];
  }
  return result;
}

/** Project the public v1 instruction before review extraction, snippets, copy or delivery.
 * A projection removes the wire decision, so subsequent readers cannot apply it twice.
 */
export function presentCodexAgentMessage(item: Item): Item {
  if (item.type !== "agentMessage" || item.moderation == null) return item;
  const { moderation: wire, ...ordinary } = item;
  // Older servers omit these fields. Unknown/malformed instructions stay restricted.
  const { display, moderated } = wire as Partial<AgentMessageModeration>;
  if (typeof moderated !== "boolean") return withAnswerText(item, restricted);
  if (display == null && moderated === false) return ordinary;
  if (display?.version !== 1) return withAnswerText(item, restricted);
  switch (display.mode) {
    case "show": {
      if (display.trustedContacts !== "check" && display.trustedContacts !== "skip") break;
      const annotation = display.annotation;
      if (annotation === undefined) return ordinary;
      if (annotation?.kind !== "wellbeingHelpline"
        || (annotation.subject !== "answer" && annotation.subject !== "prompt")) break;
      const subject = annotation.subject === "answer" ? "this answer" : "your message";
      const note = `For support related to ${subject}, visit ${helpline}.`;
      return { ...ordinary, text: [ordinary.text, note].filter(Boolean).join("\n\n") };
    }
    case "hide":
      if (display.replacement?.kind === "wellbeingPromptHelpline") {
        return withAnswerText(item, `For support, visit ${helpline}.`);
      }
      break;
    case "block":
      if (display.reason?.kind === "protection") {
        // protectionType is an opaque provider identifier, never free-form display copy.
        return withAnswerText(item, "Codex blocked this answer for safety.");
      }
      if (display.reason?.kind === "cyber") {
        return withAnswerText(item, "Codex blocked this answer for cybersecurity reasons.");
      }
      break;
  }
  return withAnswerText(item, restricted);
}

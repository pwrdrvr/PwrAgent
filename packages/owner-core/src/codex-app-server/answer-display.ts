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

/** Only a recognized v1 show instruction authorizes an explicitly moderated body. */
export function readAnswerDisplay(wire: unknown): { annotation: string } | { replacement: string } | undefined {
  // Older servers omit these fields. Unknown/malformed instructions stay restricted.
  const { display, moderated } = (wire ?? {}) as Partial<AgentMessageModeration>;
  if (typeof moderated !== "boolean") return { replacement: restricted };
  if (display == null && moderated === false) return undefined;
  if (display?.version !== 1) return { replacement: restricted };
  switch (display.mode) {
    case "show": {
      if (display.trustedContacts !== "check" && display.trustedContacts !== "skip") break;
      const annotation = display.annotation;
      if (annotation === undefined) return undefined;
      if (annotation?.kind !== "wellbeingHelpline"
        || (annotation.subject !== "answer" && annotation.subject !== "prompt")) break;
      const subject = annotation.subject === "answer" ? "this answer" : "your message";
      return { annotation: `For support related to ${subject}, visit ${helpline}.` };
    }
    case "hide":
      if (display.replacement?.kind === "wellbeingPromptHelpline") {
        return { replacement: `For support, visit ${helpline}.` };
      }
      break;
    case "block":
      if (display.reason?.kind === "protection") {
        // protectionType is an opaque provider identifier, never free-form display copy.
        return { replacement: "Codex blocked this answer for safety." };
      }
      if (display.reason?.kind === "cyber") {
        return { replacement: "Codex blocked this answer for cybersecurity reasons." };
      }
      break;
  }
  return { replacement: restricted };
}

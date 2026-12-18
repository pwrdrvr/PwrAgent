import { hasInlineReasoningBodyText } from "@pwragent/shared/codex-protocol-items";
import type {
  AppServerNotification,
  AppServerThreadEntry,
  AppServerThreadReasoningEntry,
} from "@pwragent/shared/contracts/normalized-app-server";

/**
 * Human-readable placeholder for Anthropic `redacted_thinking` blocks.
 * The block's `data` field is opaque encrypted ciphertext and must never be
 * displayed or persisted into transcript reasoning bodies.
 */
export const CLAUDE_REDACTED_THINKING_SUMMARY = "Some of Claude's thinking was redacted.";

export type ClaudeReasoningBlockKind = "thinking" | "redacted_thinking";

export type ClaudeReasoningMutation = {
  /** Finalized non-empty entries to persist to the turn's transcript history. */
  persisted: AppServerThreadReasoningEntry[];
  /** Live notifications to emit in exact order. */
  notifications: AppServerNotification[];
};

type ReasoningSlot = {
  id: string;
  kind: ClaudeReasoningBlockKind;
  index?: number;
  startedAt: number;
  completed: boolean;
  dropped: boolean;
  entry: AppServerThreadReasoningEntry;
};

type MessageReasoningState = {
  slots: ReasoningSlot[];
  startedIndexes: Map<number, ReasoningSlot>;
  assistantCursor: number;
};

const EMPTY_MUTATION: ClaudeReasoningMutation = { persisted: [], notifications: [] };

export function claudeReasoningEntryId(messageId: string, ordinal: number): string {
  return `reasoning:${messageId}:${ordinal}`;
}

export function isClaudeReasoningBlock(
  block: unknown,
): block is { type: "thinking"; thinking?: unknown } | { type: "redacted_thinking"; data?: unknown } {
  if (!block || typeof block !== "object") return false;
  const type = (block as { type?: unknown }).type;
  return type === "thinking" || type === "redacted_thinking";
}

/**
 * Build a settled reasoning entry from a saved Claude `thinking` or
 * `redacted_thinking` content block (e.g. for sub-agent replay). Returns
 * `undefined` for empty or whitespace-only `thinking` blocks.
 */
export function buildClaudeSavedReasoningEntry(params: {
  id: string;
  block: { type: "thinking"; thinking?: unknown } | { type: "redacted_thinking"; data?: unknown };
  createdAt?: number;
  turn: NonNullable<AppServerThreadReasoningEntry["turn"]>;
}): AppServerThreadReasoningEntry | undefined {
  if (params.block.type === "redacted_thinking") {
    return {
      type: "reasoning",
      id: params.id,
      ...(params.createdAt !== undefined ? { createdAt: params.createdAt } : {}),
      status: "completed",
      summary: [CLAUDE_REDACTED_THINKING_SUMMARY],
      content: [],
      turn: params.turn,
    };
  }
  const thinking = typeof params.block.thinking === "string" ? params.block.thinking : "";
  if (!/\S/.test(thinking)) return undefined;
  return {
    type: "reasoning",
    id: params.id,
    ...(params.createdAt !== undefined ? { createdAt: params.createdAt } : {}),
    status: "completed",
    summary: [],
    content: [thinking],
    turn: params.turn,
  };
}

function mergeMutations(first: ClaudeReasoningMutation, second: ClaudeReasoningMutation): ClaudeReasoningMutation {
  if (first.persisted.length === 0 && first.notifications.length === 0) return second;
  if (second.persisted.length === 0 && second.notifications.length === 0) return first;
  return {
    persisted: [...first.persisted, ...second.persisted],
    notifications: [...first.notifications, ...second.notifications],
  };
}

/**
 * Projects Claude Code `thinking` and `redacted_thinking` blocks across both
 * live SSE stream events (`content_block_start`, `thinking_delta`,
 * `content_block_stop`, `message_start`, `message_stop`) and complete
 * `assistant` messages onto `AppServerThreadReasoningEntry`, keeping live
 * notifications and persisted transcript replay in strict parity.
 */
export class ClaudeTurnReasoningTracker {
  private readonly messageStates = new Map<string, MessageReasoningState>();
  private readonly activeByIndex = new Map<number, ReasoningSlot>();
  private currentMessageId = "";

  constructor(
    private readonly threadId: string,
    private readonly turnId: string,
    private readonly entries: Map<string, AppServerThreadEntry>,
    private readonly now: () => number = () => Date.now(),
    private readonly onEntryAdded?: (id: string) => void,
  ) {}

  private setEntry(id: string, entry: AppServerThreadReasoningEntry): void {
    const isNew = !this.entries.has(id);
    this.entries.set(id, entry);
    if (isNew) this.onEntryAdded?.(id);
  }

  onMessageStart(messageId: string): ClaudeReasoningMutation {
    const settled = this.activeByIndex.size > 0 && this.currentMessageId !== messageId
      ? this.settleActive(this.now())
      : EMPTY_MUTATION;
    this.currentMessageId = messageId;
    return settled;
  }

  onContentBlockStart(messageId: string, index: number, block: unknown): ClaudeReasoningMutation {
    if (!messageId || !isClaudeReasoningBlock(block)) return EMPTY_MUTATION;
    // Ignore duplicate content_block_start for an index already started in this message.
    if (this.messageStates.get(messageId)?.startedIndexes.has(index)) return EMPTY_MUTATION;
    let prelude = EMPTY_MUTATION;
    if (this.currentMessageId !== messageId) {
      if (this.activeByIndex.size > 0) prelude = this.settleActive(this.now());
      this.currentMessageId = messageId;
    }
    const existingAtIndex = this.activeByIndex.get(index);
    if (existingAtIndex) {
      this.activeByIndex.delete(index);
      prelude = mergeMutations(prelude, this.completeSlot(existingAtIndex, this.now()));
    }

    const state = this.getOrCreateMessageState(messageId);
    const ordinal = state.slots.length;
    const id = claudeReasoningEntryId(messageId, ordinal);
    const startedAt = this.now();
    const isRedacted = block.type === "redacted_thinking";
    const initialThinking = !isRedacted && typeof block.thinking === "string" ? block.thinking : "";
    const summary = isRedacted ? [CLAUDE_REDACTED_THINKING_SUMMARY] : [];
    const content = !isRedacted && initialThinking ? [initialThinking] : [];
    const entry: AppServerThreadReasoningEntry = {
      type: "reasoning",
      id,
      createdAt: startedAt,
      status: "in_progress",
      summary,
      content,
      turn: { id: this.turnId, status: "in_progress" },
    };
    const slot: ReasoningSlot = {
      id,
      kind: block.type,
      index,
      startedAt,
      completed: false,
      dropped: false,
      entry,
    };
    state.slots.push(slot);
    state.startedIndexes.set(index, slot);
    this.activeByIndex.set(index, slot);
    this.setEntry(id, entry);

    return mergeMutations(prelude, {
      persisted: [],
      notifications: [this.startedNotification(id, summary, content)],
    });
  }

  onThinkingDelta(messageId: string, index: number, delta: unknown): ClaudeReasoningMutation {
    if (!messageId) return EMPTY_MUTATION;
    const text = typeof delta === "string" ? delta : "";
    const existingForIndex = this.messageStates.get(messageId)?.startedIndexes.get(index);
    if (existingForIndex) {
      // Ignore late deltas after block stop or stray thinking_deltas on a redacted block.
      if (existingForIndex.completed || existingForIndex.kind !== "thinking") {
        return EMPTY_MUTATION;
      }
    }
    let prelude = EMPTY_MUTATION;
    let slot = this.activeByIndex.get(index);
    if (!slot || slot.kind !== "thinking" || this.currentMessageId !== messageId) {
      prelude = this.onContentBlockStart(messageId, index, { type: "thinking", thinking: "" });
      slot = this.activeByIndex.get(index);
    }
    if (!slot || text.length === 0) return prelude;

    const previous = slot.entry.content[0] ?? "";
    const updated: AppServerThreadReasoningEntry = {
      ...slot.entry,
      content: [previous + text],
    };
    slot.entry = updated;
    this.setEntry(slot.id, updated);

    return mergeMutations(prelude, {
      persisted: [],
      notifications: [{
        method: "item/reasoning/textDelta",
        params: {
          threadId: this.threadId,
          turnId: this.turnId,
          itemId: slot.id,
          contentIndex: 0,
          delta: text,
        },
      }],
    });
  }

  onContentBlockStop(index: number): ClaudeReasoningMutation {
    const slot = this.activeByIndex.get(index);
    if (!slot) return EMPTY_MUTATION;
    this.activeByIndex.delete(index);
    return this.completeSlot(slot, this.now());
  }

  onMessageStop(): ClaudeReasoningMutation {
    return this.settleActive(this.now());
  }

  onAssistantBlock(messageId: string, block: unknown): ClaudeReasoningMutation {
    if (!messageId || !isClaudeReasoningBlock(block)) return EMPTY_MUTATION;
    // Settle any unclosed streaming blocks from an earlier message before
    // persisting or emitting blocks for a new message, so replay order stays
    // identical to live stream order even if a prior stream was truncated.
    let prelude = EMPTY_MUTATION;
    if (this.activeByIndex.size > 0 && this.currentMessageId !== messageId) {
      prelude = this.settleActive(this.now());
      this.currentMessageId = messageId;
    }
    const state = this.getOrCreateMessageState(messageId);
    const slotIndex = state.assistantCursor;
    state.assistantCursor += 1;
    const existing = state.slots[slotIndex];

    if (existing) {
      return mergeMutations(prelude, this.reconcileAssistantBlock(existing, block));
    }

    const id = claudeReasoningEntryId(messageId, slotIndex);
    const nowMs = this.now();
    if (block.type === "redacted_thinking") {
      const entry: AppServerThreadReasoningEntry = {
        type: "reasoning",
        id,
        createdAt: nowMs,
        completedAt: nowMs,
        durationMs: 0,
        status: "completed",
        summary: [CLAUDE_REDACTED_THINKING_SUMMARY],
        content: [],
        turn: { id: this.turnId },
      };
      state.slots.push({
        id,
        kind: "redacted_thinking",
        startedAt: nowMs,
        completed: true,
        dropped: false,
        entry,
      });
      this.setEntry(id, entry);
      return mergeMutations(prelude, {
        persisted: [entry],
        notifications: [this.completedNotification(entry)],
      });
    }

    const thinking = typeof block.thinking === "string" ? block.thinking : "";
    if (!/\S/.test(thinking)) {
      state.slots.push({
        id,
        kind: "thinking",
        startedAt: nowMs,
        completed: true,
        dropped: true,
        entry: {
          type: "reasoning",
          id,
          createdAt: nowMs,
          completedAt: nowMs,
          durationMs: 0,
          status: "completed",
          summary: [],
          content: [],
          turn: { id: this.turnId },
        },
      });
      return prelude;
    }

    const entry: AppServerThreadReasoningEntry = {
      type: "reasoning",
      id,
      createdAt: nowMs,
      completedAt: nowMs,
      durationMs: 0,
      status: "completed",
      summary: [],
      content: [thinking],
      turn: { id: this.turnId },
    };
    state.slots.push({
      id,
      kind: "thinking",
      startedAt: nowMs,
      completed: true,
      dropped: false,
      entry,
    });
    this.setEntry(id, entry);
    return mergeMutations(prelude, {
      persisted: [entry],
      notifications: [this.completedNotification(entry)],
    });
  }

  /** Settle all still-active streaming blocks (on message boundary or turn end). */
  settleActive(completedAt = this.now()): ClaudeReasoningMutation {
    if (this.activeByIndex.size === 0) return EMPTY_MUTATION;
    const activeSlots = [...this.activeByIndex.values()];
    this.activeByIndex.clear();
    let result = EMPTY_MUTATION;
    for (const slot of activeSlots) {
      result = mergeMutations(result, this.completeSlot(slot, completedAt));
    }
    return result;
  }

  private reconcileAssistantBlock(
    slot: ReasoningSlot,
    block: { type: "thinking"; thinking?: unknown } | { type: "redacted_thinking"; data?: unknown },
  ): ClaudeReasoningMutation {
    if (!slot.completed) {
      if (slot.index !== undefined && this.activeByIndex.get(slot.index) === slot) {
        this.activeByIndex.delete(slot.index);
      }
      if (block.type === "redacted_thinking") {
        slot.kind = "redacted_thinking";
        slot.entry = {
          ...slot.entry,
          summary: [CLAUDE_REDACTED_THINKING_SUMMARY],
          content: [],
        };
      } else {
        const thinking = typeof block.thinking === "string" && /\S/.test(block.thinking)
          ? block.thinking
          : (slot.entry.content[0] ?? "");
        slot.kind = "thinking";
        slot.entry = {
          ...slot.entry,
          summary: [],
          content: thinking ? [thinking] : [],
        };
      }
      return this.completeSlot(slot, this.now());
    }

    if (block.type === "redacted_thinking") {
      if (slot.kind === "redacted_thinking" && !slot.dropped) {
        return EMPTY_MUTATION;
      }
      const completedAt = slot.entry.completedAt ?? this.now();
      const durationMs = Math.max(0, completedAt - slot.startedAt);
      const updated: AppServerThreadReasoningEntry = {
        type: "reasoning",
        id: slot.id,
        createdAt: slot.startedAt,
        completedAt,
        durationMs,
        status: "completed",
        summary: [CLAUDE_REDACTED_THINKING_SUMMARY],
        content: [],
        turn: { id: this.turnId },
      };
      slot.kind = "redacted_thinking";
      slot.dropped = false;
      slot.entry = updated;
      this.setEntry(slot.id, updated);
      return {
        persisted: [updated],
        notifications: [this.completedNotification(updated)],
      };
    }

    const thinking = typeof block.thinking === "string" ? block.thinking : "";
    if (!/\S/.test(thinking)) {
      return EMPTY_MUTATION;
    }
    if (!slot.dropped && slot.entry.content.length === 1 && slot.entry.content[0] === thinking) {
      return EMPTY_MUTATION;
    }
    const completedAt = slot.entry.completedAt ?? this.now();
    const durationMs = Math.max(0, completedAt - slot.startedAt);
    const updated: AppServerThreadReasoningEntry = {
      type: "reasoning",
      id: slot.id,
      createdAt: slot.startedAt,
      completedAt,
      durationMs,
      status: "completed",
      summary: [],
      content: [thinking],
      turn: { id: this.turnId },
    };
    slot.kind = "thinking";
    slot.dropped = false;
    slot.entry = updated;
    this.setEntry(slot.id, updated);
    return {
      persisted: [updated],
      notifications: [this.completedNotification(updated)],
    };
  }

  private completeSlot(slot: ReasoningSlot, completedAt: number): ClaudeReasoningMutation {
    if (slot.completed) return EMPTY_MUTATION;
    slot.completed = true;
    const durationMs = Math.max(0, completedAt - slot.startedAt);
    if (hasInlineReasoningBodyText(slot.entry)) {
      const completed: AppServerThreadReasoningEntry = {
        type: "reasoning",
        id: slot.id,
        createdAt: slot.startedAt,
        completedAt,
        durationMs,
        status: "completed",
        summary: [...slot.entry.summary],
        content: [...slot.entry.content],
        turn: { id: this.turnId },
      };
      slot.entry = completed;
      slot.dropped = false;
      this.setEntry(slot.id, completed);
      return {
        persisted: [completed],
        notifications: [this.completedNotification(completed)],
      };
    }

    slot.dropped = true;
    this.entries.delete(slot.id);
    return {
      persisted: [],
      notifications: [{
        method: "item/completed",
        params: {
          threadId: this.threadId,
          turnId: this.turnId,
          item: {
            id: slot.id,
            type: "reasoning",
            summary: [],
            content: [],
            durationMs,
          },
        },
      }],
    };
  }

  private getOrCreateMessageState(messageId: string): MessageReasoningState {
    let state = this.messageStates.get(messageId);
    if (!state) {
      state = { slots: [], startedIndexes: new Map(), assistantCursor: 0 };
      this.messageStates.set(messageId, state);
    }
    return state;
  }

  private startedNotification(
    id: string,
    summary: readonly string[],
    content: readonly string[],
  ): AppServerNotification {
    return {
      method: "item/started",
      params: {
        threadId: this.threadId,
        turnId: this.turnId,
        item: {
          id,
          type: "reasoning",
          summary: [...summary],
          content: [...content],
        },
      },
    };
  }

  private completedNotification(entry: AppServerThreadReasoningEntry): AppServerNotification {
    return {
      method: "item/completed",
      params: {
        threadId: this.threadId,
        turnId: this.turnId,
        item: {
          id: entry.id,
          type: "reasoning",
          summary: [...entry.summary],
          content: [...entry.content],
          ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
        },
      },
    };
  }
}

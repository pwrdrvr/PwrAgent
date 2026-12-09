import type { MessagingThreadBindingSummary } from "@pwragent/shared/contracts/navigation";
import { graphemePrefix } from "@pwragent/shared/text-graphemes";
import { formatMessagingPlatformName } from "./messaging-platform-branding";

/**
 * How a thread's messaging binding reads: the sidebar row's chip label, the
 * thread card's binding row, and the details its tooltip and accessible name
 * carry.
 */

const CHIP_LEAF_MAX_CHARS = 20;

export function elide(value: string, max = CHIP_LEAF_MAX_CHARS): string {
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  return `${graphemePrefix(trimmed, max - 1).trimEnd()}…`;
}

/**
 * Chip label: pure ancestry breadcrumb. The leaf segment is elided to
 * ~20 chars so a long topic/thread name doesn't blow up the row width.
 * Earlier ancestors stay full-length (they're typically short — server
 * names, channel names) and are critical for context.
 *
 *   DM       →  <peer>            (or "Direct message" if no peer)
 *   topic    →  <supergroup>/<topic-elided>
 *                or <supergroup>/Topic        when topic name unknown
 *                or Topic                      when neither is known
 *   channel  →  Telegram: <group>            (or "Group")
 *               Discord:  <server>/#<channel>
 *   thread   →  Discord: <server>/#<channel>/<thread-elided>
 */
/**
 * A Slack multi-person DM (mpim) is stored as conversationKind "channel"
 * (the routing key can't distinguish it), but its resolved title is always
 * Slack's reserved `mpdm-…` name — so the display can classify it as a group
 * DM rather than mislabelling it "Channel" / "Server channel".
 */
function isSlackGroupDmBinding(
  binding: MessagingThreadBindingSummary,
): boolean {
  return (
    binding.platform === "slack"
    && binding.conversationKind === "channel"
    && (binding.conversationTitle?.trim().toLowerCase().startsWith("mpdm") ?? false)
  );
}

/** Best-effort member list from an mpdm title (`mpdm-a--b--c-1` → "a, b, c"). */
function slackGroupDmMembers(title: string): string {
  return title
    .trim()
    .replace(/^mpdm-/i, "")
    .replace(/-\d+$/, "")
    .split("--")
    .map((part) => part.trim())
    .filter(Boolean)
    .join(", ");
}

export function formatBindingLabel(binding: MessagingThreadBindingSummary): string {
  const title = binding.conversationTitle?.trim();
  const parent = binding.parentTitle?.trim();
  const ancestor = binding.ancestorTitle?.trim();
  const platform = binding.platform;

  if (isSlackGroupDmBinding(binding)) {
    const members = title ? slackGroupDmMembers(title) : "";
    return members ? `Group DM: ${elide(members, 22)}` : "Group DM";
  }

  switch (binding.conversationKind) {
    case "dm":
      return title ? elide(title) : "Direct message";
    case "topic":
      // Topic name alone is usually our own desktop thread title —
      // redundant with the row title shown directly above the chip.
      // Only show topic name when we ALSO have the supergroup parent
      // so the breadcrumb actually carries the supergroup context.
      // Without parent, fall back to literal "Topic".
      if (parent) {
        return title ? `${parent}/${elide(title)}` : `${parent}/Topic`;
      }
      return "Topic";
    case "thread":
      if (ancestor && parent) {
        return title
          ? `${ancestor}/#${parent}/${elide(title)}`
          : `${ancestor}/#${parent}/Thread`;
      }
      if (parent) {
        return title ? `#${parent}/${elide(title)}` : `#${parent}/Thread`;
      }
      return "Thread";
    case "channel":
      if (platform === "telegram") {
        // For Telegram non-topic chats, the title IS the
        // (super)group name — that's the breadcrumb itself.
        return title ? elide(title, 28) : "Group";
      }
      if (platform === "slack") {
        return title ? `#${elide(title, 28)}` : "Channel";
      }
      // Discord. Thread messages are still kind="channel" (kind drives
      // binding lookup, can't change), so we distinguish by data
      // shape: ancestorTitle populated → it's a thread (3-level).
      // Layout:
      //   thread:  <server>/#<channel>/<thread-elided>
      //   channel: <server>/#<channel>
      //   bare:    Channel
      if (ancestor && parent && title) {
        return `${ancestor}/#${parent}/${elide(title)}`;
      }
      if (parent && title) return `${parent}/#${elide(title, 22)}`;
      if (parent) return `${parent}/Channel`;
      return "Channel";
    default:
      // Pre-kind legacy bindings — best effort.
      return title ? elide(title) : binding.platform;
  }
}

/**
 * Multi-line details: platform first, then conversation type, then
 * each available ancestry segment labelled by its role on that
 * platform. Renders nothing for fields the adapter hasn't populated.
 * The thread card's binding row shows it as its tooltip; the row chip's
 * accessible name flattens it to one line.
 */
export function formatBindingDetails(binding: MessagingThreadBindingSummary): string {
  const lines: string[] = [];
  lines.push(formatMessagingPlatformName(binding.platform));
  lines.push(`Type: ${formatConversationType(binding)}`);

  const title = binding.conversationTitle?.trim();
  const parent = binding.parentTitle?.trim();
  const ancestor = binding.ancestorTitle?.trim();
  const platform = binding.platform;

  switch (binding.conversationKind) {
    case "dm":
      if (title) lines.push(`Peer: ${title}`);
      break;
    case "topic":
      if (parent) lines.push(`SuperGroup: ${parent}`);
      if (title) lines.push(`Topic: ${title}`);
      break;
    case "thread":
      if (ancestor) lines.push(`Server: ${ancestor}`);
      if (parent) lines.push(`Channel: #${parent}`);
      if (title) lines.push(`Thread: ${title}`);
      break;
    case "channel":
      if (isSlackGroupDmBinding(binding)) {
        const members = title ? slackGroupDmMembers(title) : "";
        if (members) lines.push(`With: ${members}`);
      } else if (platform === "telegram") {
        if (title) lines.push(`Group: ${title}`);
      } else if (ancestor) {
        // Discord thread — 3 levels: server / channel / thread.
        // The kind stays "channel" for routing; thread is inferred from
        // ancestorTitle being populated.
        lines.push(`Server: ${ancestor}`);
        if (parent) lines.push(`Channel: #${parent}`);
        if (title) lines.push(`Thread: ${title}`);
      } else {
        // Discord regular guild channel — 2 levels: server / channel.
        if (parent) lines.push(`Server: ${parent}`);
        if (title) lines.push(`Channel: #${title}`);
      }
      break;
    default:
      if (title) lines.push(`Title: ${title}`);
      break;
  }
  return lines.join("\n");
}

function formatConversationType(binding: MessagingThreadBindingSummary): string {
  if (isSlackGroupDmBinding(binding)) return "Group DM";
  const platform = binding.platform;
  switch (binding.conversationKind) {
    case "dm":
      return "Direct message";
    case "topic":
      return "SuperGroup topic";
    case "thread":
      return "Server thread";
    case "channel":
      // Telegram lumps Group + SuperGroup into kind="channel" today
      // (we don't yet propagate chat.type). Topic-bound chats are
      // reported as kind="topic" — and topics imply a SuperGroup —
      // so when we see kind="channel" on Telegram we can't tell
      // which. Render the honest "Group or SuperGroup" until the
      // adapter starts forwarding chat.type explicitly.
      if (platform === "telegram") return "Group or SuperGroup";
      // Discord thread is also kind="channel" (the binding key
      // depends on it, can't change). Distinguish by ancestorTitle
      // being populated — see Discord adapter channelFromDiscord.
      return binding.ancestorTitle ? "Server thread" : "Server channel";
    default:
      return "Conversation";
  }
}

/**
 * A binding as the thread card's row shows it: the conversation's own name
 * (`leaf`), whatever holds it (`within`: a supergroup, a server and channel),
 * and what kind of conversation it is. Unlike the chip label nothing is
 * elided: the card has the width, and the row clamps what still overflows.
 */
export type BindingCardFact = {
  within?: string;
  leaf: string;
  kind: string;
};

export function formatBindingCardFact(binding: MessagingThreadBindingSummary): BindingCardFact {
  const title = binding.conversationTitle?.trim() || undefined;
  const parent = binding.parentTitle?.trim() || undefined;
  const ancestor = binding.ancestorTitle?.trim() || undefined;
  const serverChannel = (server: string | undefined, channel: string | undefined): string | undefined =>
    [server, channel ? `#${channel}` : undefined].filter(Boolean).join(" / ") || undefined;

  if (isSlackGroupDmBinding(binding)) {
    const members = title ? slackGroupDmMembers(title) : "";
    return { leaf: members || "Group DM", kind: "group DM" };
  }
  switch (binding.conversationKind) {
    case "dm":
      return { leaf: title ?? "Direct message", kind: "DM" };
    case "topic":
      // The chip drops a topic's name without its supergroup, since it is
      // usually the thread's own title; the card names it either way.
      return { ...(parent ? { within: parent } : {}), leaf: title ?? "Topic", kind: "topic" };
    case "thread": {
      const within = serverChannel(ancestor, parent);
      return { ...(within ? { within } : {}), leaf: title ?? "Thread", kind: "thread" };
    }
    case "channel":
      if (binding.platform === "telegram") return { leaf: title ?? "Group", kind: "group" };
      if (binding.platform === "slack") return { leaf: title ? `#${title}` : "Channel", kind: "channel" };
      // A Discord thread is stored as a channel; its server makes it one.
      if (ancestor) {
        const within = serverChannel(ancestor, parent);
        return { ...(within ? { within } : {}), leaf: title ?? "Thread", kind: "thread" };
      }
      return {
        ...(parent ? { within: parent } : {}),
        leaf: title ? `#${title}` : "Channel",
        kind: "channel",
      };
    default:
      return { leaf: title ?? formatMessagingPlatformName(binding.platform), kind: "chat" };
  }
}

/** The thread card row a binding chip points at: one row per binding. */
export function messagingCardFact(bindingId: string): `messaging:${string}` {
  return `messaging:${bindingId}`;
}

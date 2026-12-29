import type { InboxReply } from "@pwragent/shared/contracts/pwf3-registry";
import type { SpokenRequest } from "./spoken-consent";

type Detail = InboxReply<"item">;
export type VoiceMerge = { head: string; branch: string; submit(): Promise<void> };
export type MergeTarget = { gitThread: { backend: string; threadId: string }; url: string };

const sha = /^(?!0{40})[0-9a-fA-F]{40}$/u;
const github = /^https:\/\/github\.com\/([a-zA-Z0-9-]{1,39})\/([a-zA-Z0-9._-]{1,100})\/pull\/([1-9]\d{0,9})$/u;
const spoken = (name: string) => name.replaceAll("-", " dash ").replaceAll("_", " underscore ")
  .replaceAll(".", " dot ").replaceAll("/", " slash ");

/** A title, description, or message is never a merge target or a confirmation. */
export function mergeCard({ item, todo }: Detail) {
  const card = todo?.todo, action = card?.action;
  if (!todo || !card || item.kind !== "todo" || card.kind !== "merge" || card.running || card.error || card.items?.length
    || card.backend !== item.backend || card.threadId !== item.threadId
    || action?.type !== "merge_pull_request" || action.mergeMethod !== "squash" || !action.pullRequest) return;
  const match = github.exec(action.pullRequest);
  if (!match || match[2] === "." || match[2] === "..") return;
  let expected: string | undefined;
  let permitted = false;
  for (const section of todo.sections) {
    if (section.kind !== "fact") return;
    if (section.label === "Project") continue;
    if (section.label === "Voice confirmation" && section.text === "Squash merge") {
      permitted = true;
      continue;
    }
    if (section.label !== "Expected commit" || expected || !sha.test(section.text)) return;
    expected = section.text.toLowerCase();
  }
  if (!permitted) return;
  const target = { gitThread: { backend: card.backend, threadId: card.threadId }, url: action.pullRequest };
  return { target, expected, repository: spoken(match[1]! + "/" + match[2]!), number: match[3]! };
}

export function sameMergeCard(before: Detail, after: Detail) {
  // The inbox digest covers the revision and sections, but not the URL or preferred method.
  return !!mergeCard(before) && !!mergeCard(after) && before.item.key === after.item.key && before.todo?.todo.id === after.todo?.todo.id
    && before.todo?.todo.updatedAtMs === after.todo?.todo.updatedAtMs
    && before.todo?.todo.action?.pullRequest === after.todo?.todo.action?.pullRequest
    && before.item.threadId === after.item.threadId && before.item.backend === after.item.backend
    && Buffer.from(before.digest).equals(after.digest);
}

export function mergeQuestion(card: NonNullable<ReturnType<typeof mergeCard>>, offer: VoiceMerge, code: number): SpokenRequest | undefined {
  // Git refs are case-sensitive. Speech cannot distinguish Release from release.
  if (!sha.test(offer.head) || (card.expected && card.expected !== offer.head.toLowerCase())
    || !/^[a-z0-9][a-z0-9._/-]{0,63}$/u.test(offer.branch)) return;
  const reply = `Squash merge PR ${card.number} code ${code}`;
  const question = `On GitHub, squash merge PR ${card.number} in ${card.repository} into ${spoken(offer.branch)} at commit ${offer.head.slice(0, 8)}. The code is ${code}. To approve, say squash merge PR, the number, then code and the four digits.`;
  return { question, exact: question, again: question, reply };
}

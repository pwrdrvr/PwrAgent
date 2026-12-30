import { createHash } from "node:crypto";
import { hostId } from "@pwragent/federation/connect";
import type { NavigationQueryIndex as Inventory } from "@pwragent/owner-core/navigation-query-projection";
import { compareInboxItems, INBOX_NO_PROJECT, type InboxProject } from "@pwragent/shared/action-inbox";
import {
  buildInboxRequestDetail, INBOX_DISMISS_CHOICE, inboxNeedsTranscript, InboxDecisionError, resolveInboxDecision,
  type InboxRequestOptions,
} from "@pwragent/shared/action-inbox-request";
import { isDreamingBuilderKey } from "@pwragent/shared/automation-savings";
import { codexAsyncQuestionReplyMessageId, parseCodexAsyncQuestionReply } from "@pwragent/shared/codex-async-questions";
import type { SubmitServerRequestRequest } from "@pwragent/shared/contracts/agent";
import { buildThreadIdentityKey, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind, AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { operatorTodoItemKey, type ListOperatorRequestsResponse } from "@pwragent/shared/contracts/operator-requests";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import {
  decodeConnectTodo, encodeInboxReply, inboxPageLimit, validatePwf3Request, type InboxCall, type InboxReply, type InboxWireItem,
} from "@pwragent/shared/contracts/pwf3-registry";
import type { ThreadDependencyOperatorRequest } from "@pwragent/shared/contracts/thread-dependencies";
import { resolveThreadTodoModelSettings, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { dependencyRequestKeys, dependencyRequestWaits } from "@pwragent/shared/dependency-request-waits";
import { buildOperatorWaits, isBlockingWait, operatorWaitLabel, type OperatorWait } from "@pwragent/shared/operator-waits";
import { phoneRepeat } from "./connect-dreaming";
import { boundedText, inventoryThreads, threadProject } from "./connect-inventory";
import { destinationRef } from "./connect-start-admission";
import { connectTodoRow, opaqueConnectProjectKey, type ConnectTodoPort } from "./connect-actions";

/** What waits on the operator at this computer, and how to answer it. */
export interface ConnectInboxPort {
  requests(): Pick<ListOperatorRequestsResponse, "serverRequests" | "questions">;
  /** What this computer's threads ask for because another thread waits on them. */
  dependencies(): readonly ThreadDependencyOperatorRequest[];
  /** Open cards, without the settings that only one card's detail needs. */
  todos(): readonly ThreadTodo[];
  todo(card: ThreadTodo): Promise<ThreadTodo>;
  /** Only the owner can check this implementation thread's live forge settings. */
  prepareVoiceMergePolicy?(card: ThreadTodo): Promise<() => void>;
  /** The thread's latest entries, for an edit that does not list its files. */
  entries(thread: { backend: AppServerBackendKind; threadId: string }): Promise<AppServerThreadEntry[]>;
  respond(request: SubmitServerRequestRequest): Promise<unknown>;
  /**
   * Questions whose reply was accepted, with its queue entry once that is
   * known. One stays open until the thread takes the reply from its queue, and
   * must not be answered twice meanwhile, whichever way a phone came here.
   */
  replied: Map<string, string | undefined>;
  /** Resolves to the queue entry that carries the reply. */
  reply(request: { backend: AppServerBackendKind; threadId: string; text: string }): Promise<string>;
  /** Whether that entry still waits or was taken. Neither holds once it is cancelled or fails. */
  replying(queueEntryId: string): boolean;
  /** The text of each message that waits in the thread's queue, whoever sent it. */
  queued(thread: { backend: AppServerBackendKind; threadId: string }): Iterable<string>;
  dismiss(request: { backend: AppServerBackendKind; threadId: string; messageId: string }): void;
}

export interface InboxCaller {
  owner?: string;
  receipts: string;
  allows(mask: bigint): boolean;
  /** Whether this caller may see and answer requests, beyond to-dos and questions. */
  decides(): boolean;
}

/** A refusal whose reason the person should read. Nothing was answered. */
export class InboxRefusal extends Error {
  constructor(readonly code: E, message: string) { super(message); }
}

type Entry = {
  item: InboxWireItem;
  project: Omit<InboxProject, "count">;
  thread: NavigationThreadSummary;
  wait?: OperatorWait;
  todo?: ThreadTodo;
};
type Outcome = InboxReply<"decide">;
type Decision = Omit<Extract<InboxCall, { tag: "decide" }>, "tag" | "requestId">;
type Admission = {
  thread: { backend: string; threadId: string };
  itemKind: "question" | "request";
  recheck(): void;
};
type Receipt = { hash: string; outcome: Promise<Outcome> };

const maxProjects = 64;
const maxReceipts = 128;
const maxReceiptCallers = 64;
const gone = "This was already answered, or its thread stopped waiting.";

function sha256(...parts: (string | Uint8Array)[]) {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return hash.digest();
}

/** What the wire can carry: no unset field, and U+FFFD for an agent's lone surrogate. */
export function wellFormed<T>(value: T): T {
  if (typeof value === "string") return value.replace(/[\uD800-\uDFFF]/gu, "\uFFFD") as T;
  if (Array.isArray(value)) return value.map(wellFormed) as T;
  if (!value || typeof value !== "object" || value instanceof Uint8Array) return value;
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)
    .map(([key, entry]) => [key, wellFormed(entry)])) as T;
}

/**
 * This computer's share of the action inbox, for a phone (CONNECT v11). It
 * keeps no list of its own. Every call reads the pending requests, questions
 * and cards that the desktop reads, and every decision goes through the same
 * owner services.
 */
export class ConnectInbox {
  private readonly receipts = new Map<string, Map<string, Receipt>>();

  constructor(private readonly port: ConnectInboxPort, private readonly todos: ConnectTodoPort,
    private readonly index: (signal: AbortSignal) => Promise<Inventory>) {}

  /** The phone wire carries a display label only. Resolve a local card's
   * exact start destination from the same owner revision that was read. */
  startDestination(card: NonNullable<InboxReply<"item">["todo"]>["todo"], local: string | undefined) {
    const current = this.port.todos().find(todo => todo.id === card.id && todo.backend === card.backend
      && todo.threadId === card.threadId && BigInt(todo.updatedAt) === card.updatedAtMs);
    if (current?.action?.type !== "start_thread") throw new Error("This card changed. Read it again.");
    const pin = current.action.directorDestination;
    if (pin && pin.isLocal !== (pin.instanceId === local)) return;
    return pin ? pin.instanceId : local;
  }

  /** A reply that never reached its thread leaves the question to be answered. */
  private hasReply({ key, question }: OperatorWait, queues?: Map<string, Set<string>>) {
    if (!question) return false;
    const entry = this.port.replied.get(key);
    if (this.port.replied.has(key) && (entry === undefined || this.port.replying(entry))) return true;
    // Desktop replies wait in the same queue. Keep only message IDs and
    // share one scan per thread within a single synchronous projection.
    const thread = buildThreadIdentityKey(question.backend, question.threadId);
    const cached = queues?.get(thread);
    if (cached) return cached.has(question.messageId);
    const answered = new Set<string>();
    for (const text of this.port.queued(question)) {
      for (const { questionItemId } of parseCodexAsyncQuestionReply(text) ?? []) {
        const id = codexAsyncQuestionReplyMessageId(questionItemId);
        if (!queues && id === question.messageId) return true;
        if (queues) answered.add(id);
      }
    }
    queues?.set(thread, answered);
    return answered.has(question.messageId);
  }

  private read(index: Inventory, decides: boolean, only?: string) {
    const threads = inventoryThreads(index);
    const { serverRequests, questions } = this.port.requests();
    const waits = [...buildOperatorWaits({ serverRequests: decides ? serverRequests : [], questions, seenKeys: [] }),
      ...dependencyRequestWaits(this.port.dependencies(), new Set())];
    const open = new Set(waits.map(({ key }) => key));
    for (const key of this.port.replied.keys()) if (!open.has(key)) this.port.replied.delete(key);
    const entries: Entry[] = [];
    let hidden = 0;
    const add = (key: string, backend: AppServerBackendKind, threadId: string,
      entry: (thread: NavigationThreadSummary) => Omit<Entry, "thread">) => {
      const thread = threads.get(buildThreadIdentityKey(backend, threadId));
      if (thread && Buffer.byteLength(key) <= 1024) entries.push({ ...entry(thread), thread });
      else hidden++;
    };
    // Detail and decision reads must never inspect another thread's queued
    // text. A dependency's key can move when one of its holds ends.
    const queues = new Map<string, Set<string>>();
    for (const wait of waits) {
      if (only !== undefined && only !== wait.key && !(wait.dependency && dependencyRequestKeys(wait.dependency).includes(only))) continue;
      add(wait.key, wait.backend, wait.threadId, thread => {
        const project = threadProject(thread, index);
        return { wait, project: project ? { ...project, key: opaqueConnectProjectKey(project.key) } : noProject, item: {
          key: wait.key, kind: wait.kind, label: boundedText(operatorWaitLabel(wait), 80), title: boundedText(wait.title, 200),
          detail: wait.detail && boundedText(wait.detail, 200), openedAtMs: wait.createdAt,
          ...place(thread), project: undefined,
          // Detail and answer calls check the queue after their last await.
          blocking: isBlockingWait(wait) || undefined, answered: only === undefined && this.hasReply(wait, queues) || undefined,
        } };
      });
    }
    const cards = only === undefined || !entries.length ? this.port.todos() : [];
    for (const todo of cards) {
      if (todo.status !== "open") continue;
      const key = operatorTodoItemKey(todo.id);
      if (only !== undefined && only !== key) continue;
      add(key, todo.backend, todo.threadId, thread => {
        const repeat = phoneRepeat(todo);
        const title = repeat?.title ?? todo.title;
        const detail = repeat ? repeat.detail.replaceAll("\n", " · ") : todo.detail;
        const named = todo.targetProject ?? todo.sourceProject;
        const project = threadProject(thread, index, named);
        return { todo, project: project ? { ...project, key: opaqueConnectProjectKey(project.key) } : noProject, item: {
          key, kind: "todo", label: "To-do", title: boundedText(title, 200),
          detail: detail && boundedText(firstLine(detail), 200), openedAtMs: todo.createdAt,
          ...place(thread), project: undefined, blocking: undefined, answered: undefined,
        } };
      });
    }
    for (const entry of entries) entry.item.project = entry.project.key;
    return { entries, hidden, withheld: !decides && serverRequests.length > 0 };
  }

  /** The count a dashboard shows, and a revision that moves with the list. */
  summary(index: Inventory, decides: boolean) {
    const { entries, hidden, withheld } = this.read(index, decides);
    return { count: entries.length, revision: revisionOf(entries, hidden, withheld) };
  }

  async call(params: DetCbor, caller: InboxCaller, signal: AbortSignal): Promise<Map<number, DetCbor>> {
    // The session validated this against the registered variant.
    const request = validatePwf3Request("connect.inbox", params) as InboxCall;
    const identify = request.tag === "item" && request.identifyStart;
    const mask = request.tag === "decide" || identify ? 15n : 3n;
    this.authorize(caller, mask);
    if (request.tag === "decide") return encoded("decide", await this.decide(request, caller));
    const index = await this.index(signal);
    signal.throwIfAborted();
    const reply = request.tag === "list" ? encoded("list", this.list(request, index, caller.decides()))
      : encoded("item", await this.item(request.key, index, caller.decides(), identify ? caller.owner : undefined));
    signal.throwIfAborted();
    this.authorize(caller, mask);
    return reply;
  }

  private authorize(caller: InboxCaller, mask: bigint) {
    if (!caller.allows(mask)) throw new InboxRefusal(E.ERR_SCOPE_DENIED, mask === 3n
      ? "This iPhone can’t read that computer’s inbox." : "This iPhone can’t answer requests on that computer.");
  }

  private list(request: InboxCall & { tag: "list" }, index: Inventory, decides: boolean): InboxReply<"list"> {
    const { entries, hidden, withheld } = this.read(index, decides);
    const projects = new Map<string, InboxProject>();
    for (const { project } of entries) {
      const known = projects.get(project.key);
      if (known) known.count++;
      else projects.set(project.key, { ...project, count: 1 });
    }
    const wanted = request.projects && new Set(request.projects);
    const compare = compareInboxItems(request.oldestFirst ? "oldest" : "newest");
    // One owner's rows differ by time and key. The phone ranks the owners.
    const position = ({ openedAtMs, key }: { openedAtMs: number; key: string }) => ({ owner: "", key, openedAt: openedAtMs });
    const matching = entries.filter(({ project }) => !wanted || wanted.has(project.key)).map(({ item }) => item)
      .sort((a, b) => compare(position(a), position(b)));
    // A position, not an offset: items that open or close move no page.
    const { after } = request;
    const rest = after ? matching.filter(item => compare(position(item), position(after)) > 0) : matching;
    const items = rest.slice(0, request.limit ?? inboxPageLimit);
    const last = items.at(-1);
    return {
      items, next: last && rest.length > items.length ? { openedAtMs: last.openedAtMs, key: last.key } : undefined,
      total: matching.length, revision: revisionOf(entries, hidden, withheld),
      projects: [...projects.values()].sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1)).slice(0, maxProjects)
        .map(project => ({ ...project, repositoryKeys: [...project.repositoryKeys] })),
      hidden: hidden || undefined, withheld: withheld || undefined,
    };
  }

  private find(key: string, index: Inventory, decides: boolean) {
    const entry = this.read(index, decides, key).entries[0];
    if (!entry) throw new InboxRefusal(E.ERR_RESOURCE_NOT_FOUND, gone);
    return entry;
  }

  /** The guard runs synchronously at forge admission, after the last await.
   * A voice binding only restricts a command already authorized for this phone. */
  async voiceMergeGuard(binding: { key: string; digest: Uint8Array }, target: {
    gitThread: { backend: string; threadId: string }; url: string; head: string;
  }, signal: AbortSignal) {
    const { key, digest } = binding;
    const index = await this.index(signal);
    const { todo, thread } = this.find(key, index, true);
    if (!todo || !this.port.prepareVoiceMergePolicy || todo.threadId !== target.gitThread.threadId
      || todo.backend !== target.gitThread.backend || todo.action?.type !== "merge_pull_request"
      || todo.action.pullRequest !== target.url) throw new Error("Missing voice merge policy");
    const check = await this.port.prepareVoiceMergePolicy(todo);
    return () => {
      check();
      const live = this.port.todos().find(card => card.id === todo.id && card.status === "open");
      if (!live || live.backend !== target.gitThread.backend || live.threadId !== target.gitThread.threadId
        || live.kind !== "merge" || live.error || live.items?.length || this.todos.isRunning?.(live.id)
        || live.action?.type !== "merge_pull_request" || live.action.pullRequest !== target.url
        || (live.action.expectedHeadSha !== undefined && live.action.expectedHeadSha.toLowerCase() !== target.head.toLowerCase())) {
        throw new Error("The merge card changed.");
      }
      const detail = todoDetail(live, connectTodoRow(live, thread, this.todos));
      if (!voiceCandidate(live, detail) || !cardDigest(live, detail, true).equals(digest)) {
        throw new Error("The merge card changed.");
      }
    };
  }

  private async item(key: string, index: Inventory, decides: boolean, owner?: string): Promise<InboxReply<"item">> {
    const { item, wait, todo, thread } = this.find(key, index, decides);
    if (todo) {
      const card = await this.port.todo(todo);
      const detail = todoDetail(card, connectTodoRow(card, thread, this.todos));
      if (owner && card.action?.type === "start_thread") {
        const pin = card.action.directorDestination;
        const destination = pin ? pin.instanceId : owner;
        if (destination && (!pin || pin.isLocal === (owner === destination))) {
          detail.startDestination = destinationRef(card.id, BigInt(card.updatedAt), destination);
        }
      }
      let voice = false;
      if (voiceCandidate(card, detail) && this.port.prepareVoiceMergePolicy) {
        try {
          const check = await this.port.prepareVoiceMergePolicy(card);
          check();
          voice = true;
        } catch { /* An unavailable policy leaves the ordinary card waiting. */ }
      }
      // A default that its start would use can change while the card does not.
      return { item, digest: cardDigest(card, detail, voice), request: undefined, todo: detail };
    }
    const { digest, detail } = this.present(wait!, await this.options(wait!, thread));
    const answered = this.hasReply(wait!);
    item.answered = answered || undefined;
    return { item, digest, todo: undefined, request: {
      title: detail.title, sections: detail.sections,
      fields: answered ? [] : detail.fields.map(field => ({
        ...field, required: field.required || undefined, other: field.other || undefined, secret: field.secret || undefined,
      })),
      choices: answered ? detail.choices.filter(({ id }) => id === INBOX_DISMISS_CHOICE) : detail.choices,
      note: answered ? "An answer was sent. This closes when the thread reads it." : detail.note && boundedText(detail.note, 400),
    } };
  }

  private async options(wait: OperatorWait, thread: NavigationThreadSummary): Promise<InboxRequestOptions> {
    const directoryPaths = thread.linkedDirectories?.map(({ path }) => path);
    if (!inboxNeedsTranscript(wait)) return { directoryPaths };
    return { directoryPaths, entries: await this.port.entries({ backend: wait.backend, threadId: wait.threadId }).catch(() => []) };
  }

  // The digest covers what the person reads and what the owner would answer.
  // Either one changing after the review refuses the decision.
  private present(wait: OperatorWait, options: InboxRequestOptions) {
    const detail = buildInboxRequestDetail(wait, options);
    return { detail, digest: sha256(JSON.stringify([wait.request ?? wait.question, detail])) };
  }

  private async decide(request: InboxCall & { tag: "decide" }, caller: InboxCaller): Promise<Outcome> {
    if (!hostId.test(request.requestId)) throw new InboxRefusal(E.ERR_INVALID_REQUEST, "Try again.");
    const { requestId, key, digest, choice, answers = [] } = request;
    const hash = sha256(key, digest, choice, JSON.stringify(answers)).toString("hex");
    const receipts = this.receipts.get(caller.receipts) ?? new Map<string, Receipt>();
    const prior = receipts.get(requestId);
    if (prior) {
      if (prior.hash !== hash) throw new InboxRefusal(E.ERR_CONFLICT, "This answer changed. Review the request again.");
      return prior.outcome;
    }
    const outcome = this.answer(request, caller);
    // Keep the callers in order of use, and drop the least recent one.
    this.receipts.delete(caller.receipts);
    this.receipts.set(caller.receipts, receipts);
    receipts.set(requestId, { hash, outcome });
    if (receipts.size > maxReceipts) receipts.delete(receipts.keys().next().value!);
    if (this.receipts.size > maxReceiptCallers) this.receipts.delete(this.receipts.keys().next().value!);
    try {
      return await outcome;
    } catch (error) {
      // Nothing was answered, so the same request may try again.
      receipts.delete(requestId);
      throw error;
    }
  }

  /** One writer for desktop, verified phones and the CONNECT 11 adapter.
   * The latter alone uses the bounded legacy receipt map above. */
  async answer({ key, digest, choice, answers = [] }: Decision, caller: InboxCaller | Admission): Promise<Outcome> {
    const native = "thread" in caller;
    const decides = () => native ? caller.itemKind === "request" : caller.decides();
    const match = (wait: OperatorWait) => {
      if (native && (wait.backend !== caller.thread.backend || wait.threadId !== caller.thread.threadId
        || (wait.kind === "question") !== (caller.itemKind === "question"))) {
        throw new InboxRefusal(E.ERR_SCOPE_DENIED, "This request belongs to a different thread.");
      }
    };
    // An accepted answer finishes even if the phone stops waiting for it.
    const index = await this.index(AbortSignal.timeout(20_000));
    const asked = this.find(key, index, decides());
    if (!asked.wait) throw new InboxRefusal(E.ERR_INVALID_REQUEST, "Use this to-do’s own action.");
    match(asked.wait);
    const options = await this.options(asked.wait, asked.thread);
    if (native) caller.recheck();
    else this.authorize(caller, 15n);
    // The link may have lost the right to answer requests during these reads.
    if (asked.wait.kind !== "question" && !decides()) {
      throw new InboxRefusal(E.ERR_SCOPE_DENIED, "This gateway can’t answer requests on that computer.");
    }
    // Another request may have taken this one's place, even under its ID. No
    // step from here to the answer waits for anything.
    const wait = this.find(key, index, decides()).wait;
    if (!wait) throw new InboxRefusal(E.ERR_RESOURCE_NOT_FOUND, gone);
    match(wait);
    if (!this.present(wait, options).digest.equals(digest)) {
      throw new InboxRefusal(E.ERR_CONFLICT, "This request changed. Review it again before you answer.");
    }
    if (this.hasReply(wait) && choice !== INBOX_DISMISS_CHOICE) {
      throw new InboxRefusal(E.ERR_CONFLICT, "An answer to this question was already sent.");
    }
    let decision;
    try {
      decision = resolveInboxDecision(wait, choice, new Map(answers.map(({ id, values, text }) => [id, { values, text }])), options);
    } catch (error) {
      if (error instanceof InboxDecisionError) throw new InboxRefusal(E.ERR_INVALID_REQUEST, error.message);
      throw error;
    }
    const { backend, threadId } = wait;
    if (decision.type === "dismiss") {
      this.port.dismiss({ backend, threadId, messageId: wait.question!.messageId });
      return { outcome: "dismissed" };
    }
    if (decision.type === "reply") {
      // Claim the question before the first await, so a second phone cannot send too.
      this.port.replied.set(key, undefined);
      try {
        this.port.replied.set(key, await this.port.reply({ backend, threadId, text: decision.text }));
      } catch (error) {
        this.port.replied.delete(key);
        // An unexpected error after handing off to the writer cannot prove
        // non-delivery. Keep the durable receipt uncertain in that case.
        if (native) throw error;
        throw new InboxRefusal(E.ERR_INVALID_REQUEST, reason(error, "The answer was not sent."));
      }
      return { outcome: "replied" };
    }
    const { requestId, turnId } = wait.request!.params;
    try {
      await this.port.respond({ backend, threadId, requestId, turnId: turnId ?? undefined, response: decision.response });
    } catch (error) {
      const text = error instanceof Error ? error.message : "";
      // The registry gives each request to the first answer that arrives.
      if (/^No pending server request|already being answered$/.test(text)) throw new InboxRefusal(E.ERR_CONFLICT, gone);
      if (native) throw error;
      throw new InboxRefusal(E.ERR_INVALID_REQUEST, reason(error, "The answer was not taken."));
    }
    return { outcome: "answered" };
  }
}

function voiceCandidate(card: ThreadTodo, detail: ReturnType<typeof todoDetail>) {
  return card.action?.type === "merge_pull_request" && detail.todo.action?.mergeMethod === "squash"
    && card.action.expectedHeadSha !== "" && card.action.commitMessage === undefined && card.action.commitTitle === undefined;
}

function cardDigest(card: ThreadTodo, detail: ReturnType<typeof todoDetail>, voice: boolean) {
  if (voice) detail.sections.push({ kind: "fact", label: "Voice confirmation", text: "Squash merge" });
  return sha256(card.id, String(card.updatedAt), JSON.stringify(detail.sections),
    ...detail.startDestination ? [detail.startDestination, detail.promptHash!] : []);
}

/** A card with nothing cut: its whole prompt, and what its action will use. */
function todoDetail(card: ThreadTodo, row: DetCbor): NonNullable<InboxReply<"item">["todo"]> {
  const { action } = card;
  const sections: NonNullable<InboxReply<"item">["todo"]>["sections"] = [];
  const fact = (label: string, text: string | undefined) => { if (text) sections.push({ kind: "fact", label, text }); };
  if (action?.type === "start_thread") {
    const { settings } = resolveThreadTodoModelSettings({
      thread: card.dispatchDefaults?.thread ?? { backend: card.backend }, action, lastDispatch: card.dispatchDefaults?.lastDispatch,
    });
    if (card.dispatchDefaults?.startThroughViewer) {
      sections.push({ kind: "warning", text: "This computer can’t start the thread itself. Start it from a desktop." });
    }
    if (isDreamingBuilderKey(card.key)) {
      fact("Workspace", action.workMode === "worktree" ? "New worktree" : action.workMode === "local" ? "Local" : "Project default");
      fact("Access", action.executionMode === "default" ? "Default access" : action.executionMode === "full-access"
        ? "Full access" : action.executionMode === "auto" ? "Automatic" : "Inherit from the source thread");
      fact("Provider", settings.backend === "codex" ? "Codex" : settings.backend === "claude" ? "Claude" : settings.backend);
    } else {
      fact("Provider", settings.backend);
    }
    fact("Model", settings.model ?? "Provider default");
    fact("Effort", settings.reasoningEffort);
    fact("Computer", action.directorDestination?.instanceLabel);
  } else if (action?.type === "send_message") {
    fact("To", action.target.title ?? action.target.threadId);
    fact("Computer", action.target.instanceLabel);
  } else if (action?.type === "merge_pull_request") {
    fact("Expected commit", action.expectedHeadSha);
    fact("Commit title", action.commitTitle);
    if (action.commitMessage) sections.push({ kind: "code", label: "Commit message", text: action.commitMessage });
  } else if (action?.type === "add_forge_hands_off_rule") {
    fact("Repository", action.repository);
    fact("Pull requests", action.label ? `With a label that matches ${action.label}` : "Every one into this repository");
  }
  fact("Project", (card.targetProject ?? card.sourceProject)?.label);
  const prompt = action && "prompt" in action ? action.prompt : undefined;
  return {
    todo: decodeConnectTodo(row), sections, prompt,
    promptHash: action?.type === "start_thread" ? createHash("sha256").update(action.prompt, "utf8").digest() : undefined,
  };
}

const noProject: Omit<InboxProject, "count"> = { key: INBOX_NO_PROJECT, label: "No project", repositoryKeys: [] };

function encoded<K extends InboxCall["tag"]>(tag: K, reply: InboxReply<K>) {
  return encodeInboxReply(tag, wellFormed(reply)) as Map<number, DetCbor>;
}

function reason(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? boundedText(error.message, 240) : fallback;
}

function firstLine(text: string) {
  return text.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? "";
}

function place(thread: NavigationThreadSummary) {
  return { backend: thread.source, threadId: thread.id, threadTitle: thread.title ? boundedText(thread.title, 160) : undefined };
}

function revisionOf(entries: readonly Entry[], hidden: number, withheld: boolean) {
  const rows = entries.map(({ item, todo }) => JSON.stringify([item, todo?.updatedAt])).sort();
  return sha256(JSON.stringify([rows, hidden, withheld])).subarray(0, 8);
}

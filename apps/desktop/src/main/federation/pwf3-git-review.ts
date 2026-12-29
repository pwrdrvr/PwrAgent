import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { ReviewPage, ReviewResult } from "@pwragent/shared/contracts/pwf3-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { buildPullRequestReferenceUrl, parsePullRequestReferenceUrl } from "../pr-status/forge-reference";
import { repositoryFromPr } from "../pr-status/forge-read-service";
import { validateForgePrToolArgs, type ForgePrToolArgs } from "../pr-status/forge-pr-tool-contract";
import type { AttachedReviewOperation, AttachedReviewRead } from "../pr-status/forge-pr-tool-service";
import { ForgeReadError, type ForgeRepository } from "../pr-status/forge-tool-contract";

type Thread = Pick<AttachedReviewRead, "backend" | "threadId">;
type Fields = Record<string, unknown>;
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const pageSize = 8;
const diffSize = 12000;

function changed(): never { throw new CommandError(E.ERR_CONFLICT); }
function invalid(): never { throw new CommandError(E.ERR_BACKEND_UNAVAILABLE); }
function object(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Fields;
}
function list(value: unknown) {
  if (!Array.isArray(value)) invalid();
  return value;
}
function text(value: unknown) {
  return typeof value === "string" ? value : "";
}
// Forge offsets are UTF-16 code units. A wire string must end on a full
// code point. For diffs the withheld unit belongs to the next page.
function prefix(value: string, limit: number) {
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}
function providerReply(value: unknown, expected: ForgeRepository, thread: Thread) {
  const result = object(value);
  const r = object(result.repository);
  if (result.threadId !== thread.threadId || result.backend !== thread.backend
    || result.source !== "provider" || r.host !== expected.host || r.provider !== expected.provider
    || r.owner !== expected.owner || r.repo !== expected.repo) changed();
  return result;
}

// The operator selects a page, never a forge tool, local path or arbitrary
// repository. Check the overlay as well as the live provider on both sides of
// the read. A stale registry entry alone cannot attest to a diff's revision.
export async function readReviewPage(
  registry: Pick<DesktopBackendRegistry, "inspectOwnedThread" | "readAttachedReview">,
  owner: string, thread: Thread, request: ReviewPage,
  caller: { signal: AbortSignal; currentAccess?: () => unknown },
): Promise<ReviewResult> {
  const { section, target, cursor } = request;
  const { signal } = caller;
  const ref = parsePullRequestReferenceUrl(target.url);
  const repository = repositoryFromPr(target.url);
  if (target.owner !== owner || thread.threadId !== target.thread.threadId || thread.backend !== target.thread.backend) {
    throw new CommandError(E.ERR_SCOPE_DENIED);
  }
  if (!ref || !repository || ref.kind !== repository.provider || ref.provider !== repository.host
    || ref.org !== repository.owner || ref.repo !== repository.repo || !sha.test(target.head)
    || (target.base ? !sha.test(target.base) : !!cursor || ref.kind !== "gitlab")
    || buildPullRequestReferenceUrl({ ...ref, urlBase: undefined }) !== target.url) changed();
  const number = ref.number;
  const page = cursor?.page ?? 1;
  // Each preceding page can withhold at most one high surrogate.
  if (cursor?.start && (cursor.start < (page - 1) * (diffSize - 1) || cursor.start > (page - 1) * diffSize)
    || cursor?.after && ref.kind === "gitlab" && cursor.after !== String(page)) throw new CommandError(E.ERR_INVALID_REQUEST);
  const check = () => {
    signal.throwIfAborted();
    if (caller.currentAccess && !caller.currentAccess()) throw new CommandError(E.ERR_SCOPE_DENIED);
  };
  const attached = async () => {
    check();
    const current = await registry.inspectOwnedThread(thread, true);
    check();
    if (!current || current.archived || current.thread.id !== thread.threadId || current.thread.source !== thread.backend) changed();
    const pr = current.thread.prs?.slice(0, 8).find(pr => pr.url === target.url && pr.provider === repository.host
      && pr.org === repository.owner && pr.repo === repository.repo && pr.number === number);
    if (!pr) changed();
    return pr;
  };
  try {
    const attachment = await attached();
    const read = async (operation: AttachedReviewOperation, extra: ForgePrToolArgs = {}) => {
      check();
      const args = { ...extra, repository, number };
      validateForgePrToolArgs(operation, args);
      const result = providerReply(await registry.readAttachedReview({ ...thread, attachment, operation, args }, signal), repository, thread);
      check();
      if (operation !== "get_pull_request" && result.number !== number) changed();
      return result;
    };
    // The overlay owns membership, but a fresh phone observation can be
    // ahead of its status cache. Only the provider attests both revisions.
    const revision = async () => {
      const pr = object((await read("get_pull_request")).pullRequest);
      const head = object(pr.head), base = object(pr.base);
      if (pr.url !== target.url || pr.number !== number || head.sha !== target.head || head.ref !== target.sourceBranch
        || base.ref !== target.targetBranch || typeof base.sha !== "string" || !sha.test(base.sha)
        || target.base && target.base !== base.sha) changed();
      return base.sha;
    };
    const base = await revision();
    const paging = { page, perPage: pageSize };
    let result: Fields;
    switch (section) {
      case "checks":
        check();
        result = providerReply(await registry.readAttachedReview({
          ...thread, attachment, operation: "get_commit_checks", args: { repository, headSha: target.head, ...paging },
        }, signal), repository, thread);
        check();
        if (result.headSha !== target.head) changed();
        break;
      case "comments": result = await read("list_issue_comments", { ...paging, kind: "pr" }); break;
      case "reviews": {
        if (ref.kind !== "gitlab") {
          result = await read("list_pull_request_reviews", paging);
          break;
        }
        // The GitLab approvals endpoint returns the entire list on page 1.
        // Project only the requested slice, even for a large reviewer set.
        const all = await read("list_pull_request_reviews", { page: 1, perPage: pageSize });
        if (all.page !== 1 || all.nextPage != null) invalid();
        const approvals = list(all.reviews);
        const end = page * pageSize;
        result = { fetchedAt: all.fetchedAt, page, reviews: approvals.slice(end - pageSize, end),
          nextPage: approvals.length > end ? page + 1 : null };
        break;
      }
      case "discussion":
        result = await read("list_pull_request_review_threads", { perPage: pageSize, ...(cursor && { after: cursor.after }) });
        break;
      case "diff":
        result = await read("get_pull_request_diff", {
          maxChars: diffSize, ...(cursor && { startChar: cursor.start, diffSnapshot: cursor.snapshot }),
        });
        break;
    }
    if (await revision() !== base) changed();
    await attached();
    return project({ ...request, target: { ...target, base } }, result);
  } catch (error) {
    check();
    if (error instanceof CommandError) throw error;
    if (error instanceof ForgeReadError) {
      if (error.code === "diff_changed" || error.code === "review_changed") changed();
      if (error.code === "tools_disabled" || error.code === "permission_denied") throw new CommandError(E.ERR_SCOPE_DENIED);
      if (error.code === "rate_limited") throw new CommandError(E.ERR_RATE_LIMITED);
    }
    // Never forward a CLI diagnostic, command line or provider body.
    invalid();
  }
}

function project({ target, section, cursor }: ReviewPage, result: Fields): ReviewResult {
  const page = cursor?.page ?? 1;
  const rows: ReviewResult["rows"] = [];
  let truncated = false;
  let next: ReviewResult["next"];
  const add = (label: string, value: string) => {
    const row = { label: prefix(label, 240), text: prefix(value, 1400) };
    if (row.label !== label || row.text !== value) truncated = true;
    rows.push(row);
  };
  const body = (comment: Fields) => {
    if (!comment.body) return "";
    const content = object(comment.body);
    if (content.truncated) truncated = true;
    return text(content.text);
  };
  if (section === "diff") {
    const diff = object(result.diff);
    const start = cursor?.start ?? 0;
    if (diff.startChar !== start || typeof diff.text !== "string" || diff.text.length > diffSize
      || diff.endChar !== start + diff.text.length || cursor && diff.diffSnapshot !== cursor.snapshot) changed();
    const pageText = diff.next ? prefix(diff.text, diffSize) : diff.text;
    if (/[\uD800-\uDFFF]/u.test(pageText)) invalid();
    rows.push({ label: "Changes", text: pageText });
    truncated = !!result.filesTruncated;
    if (diff.next) {
      const more = object(diff.next);
      if (more.startChar !== start + diffSize || more.startChar !== diff.endChar
        || more.diffSnapshot !== diff.diffSnapshot || !/^[0-9a-f]{64}$/.test(text(more.diffSnapshot))) invalid();
      next = { page: page + 1, start: start + pageText.length, snapshot: text(more.diffSnapshot) };
    }
  } else if (section === "discussion") {
    for (const raw of list(result.threads).slice(0, pageSize)) {
      const t = object(raw), comments = list(t.comments);
      const location = text(t.path) + (typeof t.line === "number" ? " L" + t.line : "");
      if (Number(t.commentCount) > comments.length || comments.length > 20) truncated = true;
      add([location, t.isResolved ? "Resolved" : "Open", t.isOutdated && "Outdated"].filter(Boolean).join(" · "),
        comments.slice(0, 20).map(raw => {
          const c = object(raw);
          return (text(c.author) || "Comment") + " · " + body(c);
        }).join("\n\n"));
    }
    if (result.next) {
      const after = text(object(result.next).after);
      if (!after || after.length > 500 || after === cursor?.after) invalid();
      next = { page: page + 1, after };
    }
  } else {
    if (result.page !== page) changed();
    if (section === "checks") {
      for (const source of [result.checks, result.statuses]) {
        for (const raw of list(source).slice(0, pageSize)) {
          const c = object(raw);
          add(text(c.name) || "Check", [text(c.status), text(c.conclusion), c.allowFailure && "Allowed to fail"].filter(Boolean).join(" · "));
        }
      }
    } else {
      const items = list(result[section]);
      if (items.length > pageSize) truncated = true;
      for (const raw of items.slice(0, pageSize)) {
        const c = object(raw);
        add([text(c.author) || "Reviewer", text(c.state), text(c.createdAt ?? c.submittedAt)].filter(Boolean).join(" · "), body(c));
      }
    }
    if (result.nextPage != null) {
      if (result.nextPage !== page + 1) invalid();
      next = { page: page + 1 };
    }
  }
  if (next && next.page > 100) { next = undefined; truncated = true; }
  if (typeof result.fetchedAt !== "number" || !Number.isSafeInteger(result.fetchedAt) || result.fetchedAt < 0) invalid();
  return { target, section, fetchedAt: result.fetchedAt, rows, truncated, ...(next && { next }) };
}

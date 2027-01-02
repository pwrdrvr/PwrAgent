import { createHash, randomUUID } from "node:crypto";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { ConnectActionReceipts } from "@pwragent/owner-core/connect-action-receipts";
import { createPwf3ReceiptStore } from "../storage/desktop-pwf3-receipts";
import { selectableNewThreadBackends } from "@pwragent/shared/backend-selection";
import type { ThreadStartupStage } from "@pwragent/shared/contracts/agent";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { CodexEnvironmentOption } from "@pwragent/shared/contracts/navigation";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { findModelOption } from "@pwragent/shared/model-context-variant";
import {
  threadTodoCiDeploymentReviewRequest,
  type ThreadTodoMergeMethod,
} from "@pwragent/shared/contracts/thread-todos";
import { acpImageInputUnviewable } from "../acp/acp-image-input";
import type { getDesktopBackendRegistry } from "../app-server/backend-registry";
import { startOwnedThread } from "../app-server/pwf3-domain-dispatch";
import { listBackgroundCodexEnvironmentOptions, listCodexEnvironmentOptions } from "../app-server/codex-environment-config";
import { loadLocalNavigationQueryIndex } from "../app-server/navigation-query-source";
import { ownOperatorRequests } from "../app-server/thread-dependency-operator-requests";
import { stageTurnInputAttachment } from "../app-server/turn-input-attachment-files";
import { localOperatorQuestionOperations, readLocalOperatorQueue } from "../operator-requests/operator-request-runtime";
import { getLocalOpenQuestionThreadKeys } from "../operator-requests/open-question-thread-keys";
import type { ForgeObservation } from "../pr-status/forge-read-service";
import { parsePullRequestReferenceUrl } from "../pr-status/forge-reference";
import { getOptionalOwnerHostServices } from "../owner-host";
import { localMemberRole } from "../member-containment";
import { readPhoneDreaming } from "../storage/desktop-automation-savings";
import { createFactoryWorkflowRunStorage } from "../storage/factory-admission-storage";
import { getThreadTodoService } from "../thread-todos/thread-todo-runtime";
import { ThreadTodoError } from "../thread-todos/thread-todo-service";
import { localPlacement } from "./connect-placement-owner";
import type { ConnectActionsPort } from "./connect-actions";
import { factoryBoard } from "./connect-factory-board";
import { boundedText } from "./connect-inventory";
import {
  admitEnvironment, admitLaunch, describeEnvironments, describeLaunch, maxLaunchBytes,
  type ConnectProjectEnvironments,
} from "./connect-launch";
import { ConnectLive } from "./connect-live";
import { describeThreadSettings } from "./connect-thread-settings";
import { withAcpReplayReadScope } from "../diagnostics/acp-replay-diagnostics";
import { ownerHistory } from "../app-server/owner-capabilities";
import type { ConnectThreadOwner } from "./connect-threads";
import { normalizeFederationImage } from "./federation-image-normalization";
import { materializeTranscriptImagesForPeer } from "./federation-owner-thread-reads";
import { readImage } from "./pwf3-desktop-resource-adapter";
import type { PictureThread } from "./connect-pictures";
import { readReplyFile } from "./connect-reply-files";
import type { ConnectOwner } from "./owner-access";

/** How long an open New Thread sheet waits for its projects' environments. */
const environmentOfferMs = 1_500;

// Phones paired here and phones of a gateway each get a port of their own.
const repliedQuestions = new Map<string, string | undefined>();

type Runtime = Pick<ConnectOwner, "getDurableTurnRequest" | "localFederationInstanceId" | "submitDurableTurnRequest">;

/**
 * This computer's threads and actions, as any authorized phone reaches them.
 * A phone paired here and one that a trusted gateway attests share this port.
 */
export function connectOwnerPort(registry: ReturnType<typeof getDesktopBackendRegistry>,
  runtime: Runtime): ConnectThreadOwner & ConnectActionsPort {
  // Several phones, or one that asks again, share a read of the same project.
  const environmentReads = new Map<string, ReturnType<typeof listBackgroundCodexEnvironmentOptions>>();
  const readEnvironments = (path: string) => {
    let read = environmentReads.get(path);
    if (!read) {
      read = listBackgroundCodexEnvironmentOptions(path).finally(() => environmentReads.delete(path));
      environmentReads.set(path, read);
    }
    return read;
  };
  const pictureThread = ({ backend, threadId }: PictureThread) => ({ backend: backend as AppServerBackendKind, threadId });
  return {
    settings: (thread, owner) => describeThreadSettings(registry, owner, thread),
    placement: localPlacement,
    live: new ConnectLive(listener => registry.onEvent(listener), Date.now,
      thread => registry.getActiveTurnForThread?.(thread)?.turnId),
    windows: ownerHistory(registry).windows,
    canonicalReview: async (pr, signal) => {
      // The overlay owns membership. Consult the status registry without
      // triggering checkout discovery or any additional forge work.
      let inconclusive = false;
      const [current] = await registry.canonicalizeNavigationPullRequests([pr], {
        signal, onInconclusive: () => { inconclusive = true; },
      }, false);
      return inconclusive ? undefined : current;
    },
    verify: async (thread, pr, abort) => {
      // The peer read handler enforces operator policy, linked repository
      // scope, provider availability and the shared forge request budget.
      const result = await registry.readForgeForPeer({
        operation: "get_forge_status", backend: thread.source, threadId: thread.id,
        args: { url: pr.url, refresh: true },
      }, abort) as { source?: string; observations?: ForgeObservation[] };
      abort.throwIfAborted();
      if (result.source !== "provider" || result.observations?.length !== 1) return;
      const observation = result.observations[0];
      return observation && Number.isSafeInteger(observation.fetchedAt) && observation.fetchedAt > 0 ? observation : undefined;
    },
    index: abort => loadLocalNavigationQueryIndex({ callerReason: "connect", reuseSettledLive: true, signal: abort }),
    read: request => withAcpReplayReadScope(
      { caller: "connect-history", resource: "history", connectMessages: true },
      () => registry.readThread({ ...request, connectMessages: true }),
      { overrideCaller: true },
    ),
    replies: {
      ownerId: () => runtime.localFederationInstanceId(),
      get: (scope, lookup) => runtime.getDurableTurnRequest(scope, lookup),
      submit: (scope, request, digest, current) => runtime.submitDurableTurnRequest(scope, request, undefined, digest, current),
    },
    stageFile: async (data, name, mimeType) => {
      const staged = await stageTurnInputAttachment({ type: "localFile", data, name, mimeType });
      if (staged.type !== "localFile") throw new Error("Expected a file");
      return staged;
    },
    images: {
      // The composer's rule: a model or agent has to say it cannot see images.
      refusal: async ({ backend, threadId, model }) => {
        const { backends } = await registry.listBackends();
        const summary = backends.find(({ kind }) => kind === backend);
        const models = summary?.launchpadOptions?.models ?? [];
        const option = findModelOption(models, model ?? summary?.modelDefaults?.model)
          ?? (model ? undefined : models.find(({ current }) => current) ?? models[0]);
        if (option?.supportsImage !== false && summary?.acp?.runtime?.agentCapabilities?.prompt?.image !== false
          && !(summary && acpImageInputUnviewable(await registry.readImageInput({ backend: summary.kind, threadId, model })))) return;
        return boundedText(option?.label ?? model ?? summary?.label ?? "This model", 100) + " can’t read images.";
      },
      stage: async (bytes, type) => {
        const data = await normalizeFederationImage(bytes, { sending: false });
        const mimeType = data === bytes ? type : "image/png";
        const staged = await stageTurnInputAttachment({
          type: "localImage", data, mimeType, name: mimeType === "image/png" ? "image.png" : "image.jpg",
        });
        if (staged.type !== "localImage") throw new Error("Expected an image");
        return staged;
      },
    },
    // Another computer sees these images through the same two steps.
    pictures: {
      describe: async (thread, messages) => {
        const key = pictureThread(thread);
        const { replay } = await materializeTranscriptImagesForPeer(registry, key, {
          ...key, fetchedAt: Date.now(),
          replay: { entries: [], messages, pagination: { supportsPagination: false, hasPreviousPage: false } },
        });
        return replay.messages;
      },
      read: async (thread, url, preview) =>
        readImage(url, await registry.getThreadTranscriptImageRoots(pictureThread(thread)), preview),
      file: async (thread, path) => {
        const key = pictureThread(thread);
        const [base, roots] = await Promise.all([
          registry.getThreadTranscriptRelativeLinkBase(key), registry.getThreadTranscriptImageRoots(key),
        ]);
        return readReplyFile(path, base, roots);
      },
    },
    backends: async () => {
      const { backends } = await registry.listBackends();
      return selectableNewThreadBackends(backends).map(backend => ({
        id: backend.kind,
        label: backend.label,
        ...(backend.modelDefaults?.model ? { defaultModel: backend.modelDefaults.model } : {}),
      }));
    },
    launch: async () => {
      const [{ backends }, defaults] = await Promise.all([registry.listBackends(), registry.readLaunchpadDefaults()]);
      const providers = selectableNewThreadBackends(backends);
      return {
        workspace: defaults.workMode ?? "local",
        providers: new Map(providers.map(provider =>
          [provider.kind, describeLaunch(provider, defaults, Math.floor(maxLaunchBytes / providers.length))])),
      };
    },
    environments: async projects => {
      const remembered = await registry.readLaunchpadEnvironments();
      const found = new Map<string, ConnectProjectEnvironments>();
      const reads = Promise.all(projects.map(async ({ key, path }) => {
        const options = await readEnvironments(path).catch(() => []);
        if (options.length) found.set(key, describeEnvironments(options, remembered.get(key)));
      }));
      // One project on a drive that does not answer must not hold up the sheet.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([reads, new Promise<void>(resolve => { timer = setTimeout(resolve, environmentOfferMs); })]);
      clearTimeout(timer);
      return new Map(found);
    },
    actionReceipts: () => new ConnectActionReceipts(createPwf3ReceiptStore(), encodeCbor),
    prepareThread: async ({ backend, projectKey, projectLabel, cwd, model, title, choice }) => {
      if (choice) {
        const { backends } = await registry.listBackends();
        const provider = selectableNewThreadBackends(backends).find(({ kind }) => kind === backend);
        if (!provider) {
          throw Object.assign(new Error("Selected provider is unavailable on this computer."),
            { wireCode: E.ERR_INVALID_REQUEST });
        }
        admitLaunch(provider, { model, ...choice });
      }
      let environment: CodexEnvironmentOption | undefined;
      if (choice && choice.environment !== null) {
        const remembered = choice.environment === undefined && projectKey
          ? (await registry.readLaunchpadEnvironments()).get(projectKey) : undefined;
        if (choice.environment || remembered) {
          const options = await listCodexEnvironmentOptions(cwd).catch(() => {
            throw Object.assign(new Error("This project’s environments couldn’t be read. Try again."),
              { wireCode: E.ERR_INVALID_REQUEST });
          });
          environment = admitEnvironment(options, choice.environment, remembered);
        }
      }
      const worktree = choice?.workMode === "worktree";
      // A worktree and its setup take a while, so every list shows the start.
      const pendingStart = worktree || environment?.setupScript ? {
        startId: randomUUID(), title: title ?? "New thread", directoryKey: projectKey, directoryLabel: projectLabel,
      } : undefined;
      const start = async () => {
        const created = await startOwnedThread(registry, {
          backend,
          cwd,
          directoryKey: projectKey,
          model,
          ...(choice ? {
            reasoningEffort: choice.reasoningEffort,
            serviceTier: choice.serviceTier,
            fastMode: choice.fastMode,
          } : {}),
          ...(worktree ? {
            workMode: "worktree" as const,
            requiredWorkMode: "worktree" as const,
            worktreeBase: "default_branch" as const,
          } : {}),
          // startThread prepares an environment only for a named work mode.
          ...(environment ? {
            ...(worktree ? {} : { workMode: "local" as const }),
            codexEnvironment: environment,
            codexEnvironmentRuntime: {
              environmentId: environment.id, environmentName: environment.name, executionTarget: "local" as const,
            },
            rerunCodexEnvironmentSetup: true,
          } : {}),
          ...(pendingStart ? { pendingStart } : {}),
          executionMode: choice?.executionMode ?? "default",
        }, {
          title, optionalTitle: true,
          created: choice ? thread => registry.rememberPhoneLaunchSettings(thread.backend, {
            executionMode: choice.executionMode ?? "default",
            model, reasoningEffort: choice.reasoningEffort, serviceTier: choice.serviceTier, fastMode: choice.fastMode,
            workMode: choice.workMode,
          }, projectKey && cwd && choice.environment !== undefined
            ? { key: projectKey, label: projectLabel ?? projectKey, path: cwd, environmentId: environment?.id } : undefined) : undefined,
        });
        return {
          backend: created.backend, threadId: created.threadId, executionMode: created.executionMode,
          ...(created.codexEnvironmentStartupFailure ? { setupFailure: created.codexEnvironmentStartupFailure } : {}),
        };
      };
      if (!pendingStart) return start;
      let begun: readonly ThreadStartupStage[] = [];
      return Object.assign(start, {
        // The registry forgets a start as it ends, just before its receipt.
        stages: () => begun = registry.listPendingThreadStarts()
          .find(({ start: { startId } }) => startId === pendingStart.startId)?.stages ?? begun,
      });
    },
    inbox: {
      // Read on every dashboard refresh. Seen marks cover weeks of items, and no phone shows them.
      requests: readLocalOperatorQueue,
      dependencies: ownOperatorRequests,
      replied: repliedQuestions,
      todos: () => getThreadTodoService().list({ status: "open" }),
      todo: async card => (await getThreadTodoService().withDispatchDefaults([card]))[0]!,
      prepareVoiceMergePolicy: async card => {
        if (card.action?.type !== "merge_pull_request") throw new Error("Not a merge");
        const ref = parsePullRequestReferenceUrl(card.action.pullRequest);
        if (ref?.kind !== "github" || ref.provider !== "github.com") throw new Error("Unsupported merge host");
        return registry.prepareOperatorPullRequestPolicy(card.threadId, {
          provider: "github", host: ref.provider, owner: ref.org, repo: ref.repo,
        }, card.backend, "approve_merge");
      },
      entries: async ({ backend, threadId }) => (await withAcpReplayReadScope(
        { caller: "connect-inbox", resource: "data" },
        () => registry.readThread({
          backend, threadId, limit: 10, viewOnly: true, includeTurns: true, countsAsActivity: false,
          includeAccounting: false, preserveAutomaticArchive: true,
        }),
        { overrideCaller: true },
      )).replay.entries ?? [],
      respond: request => registry.submitServerRequest(request),
      reply: async ({ backend, threadId, text }) =>
        (await localOperatorQuestionOperations.reply({ backend, threadId, input: [{ type: "text", text }] })).queueEntryId,
      replying: queueEntryId => registry.locateQueuedEntry(queueEntryId) !== undefined,
      queued: thread => registry.queuedTexts(thread),
      dismiss: request => localOperatorQuestionOperations.dismiss(request),
    },
    startsThroughViewer: () => !!getOptionalOwnerHostServices()?.runtimePolicy && localMemberRole() === "contained",
    dreaming: readPhoneDreaming,
    factoryRuns: () => createFactoryWorkflowRunStorage().list(100),
    // The extra row signals incomplete coverage without counting the table.
    factoryBoard: (index, cards) => factoryBoard(index, cards, createFactoryWorkflowRunStorage().list(101), Date.now(), {
      // The live registry also includes setup decisions. Never materialize the
      // operator queue, request payloads or question history for a board read.
      input: thread => registry.hasNavigationInputRequest(thread),
      questions: getLocalOpenQuestionThreadKeys(),
      ready: !registry.isRestartGateClosed?.() && registry.getStartupProviderRefreshStatus?.()?.state === "ready",
    }),
    todos: {
      list: async thread => {
        const todos = getThreadTodoService();
        const open = todos.list({ status: "open", ...(thread ? { backend: thread.backend, threadId: thread.threadId } : {}) });
        return todos.withDispatchDefaults(open);
      },
      isRunning: id => getThreadTodoService().isRunning(id),
      defaultMergeMethod: () => getThreadTodoService().mergeMethodPreferences().defaultMethod,
      projectMergeMethod: projectKey => getThreadTodoService().projectMergeMethod(projectKey),
      resolve: async ({ id, backend, threadId, revision, status }) => {
        const todos = getThreadTodoService();
        const current = todos.findForThread({ backend, threadId, id });
        if (status === "open") {
          // Undo takes back one dismissal, and nothing that came after it.
          if (current.status === "open") throw new ThreadTodoError("conflict", "This to-do is already open.");
          if (current.status !== "dismissed" || current.updatedAt !== revision) {
            throw new ThreadTodoError("conflict", "This to-do changed after you dismissed it.");
          }
        } else if (current.status !== "open" || current.updatedAt !== revision) {
          throw new ThreadTodoError("conflict", "This to-do changed. Refresh and try again.");
        }
        const updated = todos.resolve({ id: current.id, status, seenUpdatedAt: revision });
        return { updatedAt: updated.updatedAt };
      },
      check: async ({ id, stepId, backend, threadId, revision, checked }) => {
        const todos = getThreadTodoService();
        const current = todos.findForThread({ backend, threadId, id });
        if (current.status !== "open" || current.updatedAt !== revision) {
          throw new ThreadTodoError("conflict", "This to-do changed. Refresh and try again.");
        }
        const step = current.items?.find(entry => entry.id === stepId);
        if (!step) throw new ThreadTodoError("not_found", "Checklist item not found.");
        const updated = todos.setItemsChecked({
          id: current.id,
          seenUpdatedAt: revision,
          check: checked ? [stepId] : [],
          uncheck: checked ? [] : [stepId],
          ...(checked && step.prerequisite && current.action?.type === "start_thread"
            ? { prerequisiteAcknowledgement: { text: step.text, updatedAt: current.updatedAt } }
            : {}),
        });
        return { updatedAt: updated.updatedAt };
      },
      approveCi: async ({ id, backend, threadId, revision, url }) => {
        const todos = getThreadTodoService();
        const listed = todos.list({ status: "open", backend, threadId }).find(entry => entry.id === id);
        if (!listed || listed.updatedAt !== revision) {
          throw new ThreadTodoError("conflict", "This to-do changed. Refresh and try again.");
        }
        const approval = (listed.ciApprovals ?? []).find(entry => entry.url === url);
        if (!approval) throw new ThreadTodoError("invalid_arguments", "This deployment gate is no longer waiting.");
        const request = threadTodoCiDeploymentReviewRequest(listed, approval);
        if (!request) {
          throw new ThreadTodoError("invalid_arguments", "This deployment gate must be reviewed on GitHub.");
        }
        const updated = await todos.reviewCiDeployment(request);
        if (updated.error) throw new Error("To-do outcome unconfirmed");
        return { updatedAt: updated.updatedAt, result: updated.result };
      },
      runAction: async ({ id, backend, threadId, revision, actionId, start, phoneStart }) => {
        const todos = getThreadTodoService();
        const current = todos.findForThread({ backend, threadId, id });
        if (current.status !== "open" || current.updatedAt !== revision) {
          throw new ThreadTodoError("conflict", "This to-do changed. Refresh and try again.");
        }
        if (actionId === "done") {
          const updated = todos.resolve({ id: current.id, status: "done", seenUpdatedAt: revision });
          return { updatedAt: updated.updatedAt, result: updated.result };
        }
        if (actionId === "start_review") {
          todos.validateMessagingReviewTodo({ backend, threadId, id: current.id });
          const pullRequest = current.action?.type === "start_review" ? current.action.pullRequest : undefined;
          const target = pullRequest
            ? { type: "pullRequest" as const, url: pullRequest }
            : { type: "uncommittedChanges" as const };
          // Once submission starts, even a typed error finding or resolving
          // the card cannot establish that the review never began.
          try {
            const submitted = await registry.submitReview({
              backend,
              threadId,
              target,
              delivery: "inline",
            });
            todos.resolveStartedReview({ backend, threadId, id: current.id });
            const after = todos.get(current.id);
            return {
              updatedAt: after.updatedAt,
              result: submitted.status === "scheduled" ? "Review scheduled" : "Review started",
            };
          } catch (cause) {
            throw new Error("Review outcome unconfirmed", { cause });
          }
        }
        if (actionId === "merge_pull_request" || actionId.startsWith("merge_pull_request:")) {
          if (current.action?.type !== "merge_pull_request") {
            throw new ThreadTodoError("invalid_arguments", "This to-do is not a pull request merge.");
          }
          const methodPart = actionId.includes(":") ? actionId.slice(actionId.indexOf(":") + 1) : undefined;
          const mergeMethod = methodPart === "squash" || methodPart === "merge" || methodPart === "rebase"
            ? methodPart as ThreadTodoMergeMethod : undefined;
          const updated = await todos.runAction(current.id, {
            seenUpdatedAt: revision,
            ...(mergeMethod ? { mergeMethod, rememberMergeMethod: true } : {}),
          });
          if (updated.error) throw new Error("To-do outcome unconfirmed");
          return { updatedAt: updated.updatedAt, result: updated.result };
        }
        if (actionId === "start_thread") {
          if (current.action?.type !== "start_thread") {
            throw new ThreadTodoError("invalid_arguments", "This to-do does not start a thread.");
          }
          if (!start) {
            throw new ThreadTodoError("invalid_arguments", "Review this start card before starting.");
          }
          // The hash covers the whole prompt. A phone has it only when it read
          // all of that prompt, however long.
          if (phoneStart) {
            const pin = current.action.directorDestination;
            const { source, destination } = phoneStart.ref;
            if ((pin ? pin.instanceId !== destination || pin.isLocal !== (source === destination) : source !== destination)
              || current.action.executionMode !== "default" || (current.action.nativeAccessMode ?? "none") !== "none") {
              throw new ThreadTodoError("conflict", "The destination or access changed. Review the card again.");
            }
            phoneStart.check();
          }
          const expectedHash = createHash("sha256").update(current.action.prompt, "utf8").digest();
          if (!expectedHash.equals(start.promptHash)) {
            throw new ThreadTodoError("conflict", "The proposal changed. Refresh and review it before starting.");
          }
          const updated = await todos.runAction(current.id, {
            seenUpdatedAt: revision,
            seenPrompt: current.action.prompt,
            ...(phoneStart && { phoneStart }),
            seenExecutionMode: start.executionMode,
            seenNativeAccessMode: start.nativeAccessMode ?? "none",
          });
          if (updated.error) throw new Error("To-do outcome unconfirmed");
          return {
            updatedAt: updated.updatedAt,
            startedThread: updated.startedThread,
            result: updated.result,
          };
        }
        if (actionId === "send_message" || actionId === "mark_dependency_done" || actionId === "add_forge_hands_off_rule") {
          if (current.action?.type !== actionId) {
            throw new ThreadTodoError("invalid_arguments", "This action does not match the to-do card.");
          }
          const updated = await todos.runAction(current.id, { seenUpdatedAt: revision });
          if (updated.error) throw new Error("To-do outcome unconfirmed");
          return { updatedAt: updated.updatedAt, result: updated.result };
        }
        throw new ThreadTodoError("invalid_arguments", "Unsupported to-do action.");
      },
    },
  };
}

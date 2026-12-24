import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import { transcriptImagePreviewUrl } from "@pwragent/shared/transcript-image-sources";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type {
  AppServerBackendKind,
  AppServerReadThreadResponse,
  AppServerThreadActivityEntry,
  AppServerThreadImagePart,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { rendererBoundaryTripwire } from "../../../lib/boundary-tripwire";
import type { DesktopApi } from "../../../lib/desktop-api";
import { useThreadSessionState } from "../../../lib/useThreadSessionState";
import { ThreadMarkdown } from "../ThreadMarkdown";
import { TranscriptActivity } from "../TranscriptActivity";

const OWNER_ID = "owner_one";

function buildRemoteThread(backend: AppServerBackendKind, id: string): NavigationThreadSummary {
  return {
    id,
    title: `Remote ${id}`,
    titleSource: "explicit",
    summary: "Remote thread",
    source: backend,
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt: 1_000,
    federation: {
      ref: buildFederatedThreadRef({
        backend,
        threadId: id,
        instanceId: OWNER_ID,
      }),
      instanceLabel: "Remote Owner",
      peerStatus: "connected",
    },
  };
}

function emptyReadThread(backend: AppServerBackendKind, threadId: string): AppServerReadThreadResponse {
  return {
    backend,
    threadId,
    fetchedAt: 1_000,
    replay: {
      entries: [],
      messages: [],
      pagination: { supportsPagination: false, hasPreviousPage: false },
    },
  };
}

async function flushReactUpdates(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("federated live transcript image rendering", () => {
  beforeEach(() => {
    rendererBoundaryTripwire.clear();
  });

  afterEach(() => {
    cleanup();
    rendererBoundaryTripwire.clear();
  });

  it.each(["claude", "codex"] as const)(
    "renders a live federated %s Markdown image as <img> rather than literal Markdown",
    async (backend) => {
      await rendererBoundaryTripwire.withStrict(async () => {
        let emit: (event: AgentEvent) => void = () => undefined;
        const desktopApi: DesktopApi = {
          onAgentEvent: (listener) => {
            emit = listener;
            return () => undefined;
          },
          readThread: vi.fn().mockResolvedValue(emptyReadThread(backend, "thread-live-md")),
        };
        const thread = buildRemoteThread(backend, "thread-live-md");
        const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
        await waitFor(() => expect(result.current.response?.threadId).toBe("thread-live-md"));

        const remoteTarget = { scope: "remote" as const, instanceId: OWNER_ID };
        const localPath = "/private/tmp/claude-501/collapsed-650.png";
        const markdown = `Here is the preview:\n\n![Preview](${localPath})`;
        const federatedImage: AppServerThreadImagePart = {
          type: "image",
          url: `pwragent-image://federation/${OWNER_ID}/pwragent-image%3A%2F%2Ffile%2Fcached.png`,
          sourceUrl: `file://${localPath}`,
          alt: "Preview",
          width: 650,
          height: 400,
        };

        act(() => {
          emit({
            backend,
            federationTarget: remoteTarget,
            notification: {
              method: "turn/started",
              params: { threadId: "thread-live-md", turn: { id: "turn-1", status: "in_progress" } },
            },
          });
          emit({
            backend,
            federationTarget: remoteTarget,
            notification: {
              method: "item/agentMessage/delta",
              params: { threadId: "thread-live-md", turnId: "turn-1", itemId: "msg-1", delta: markdown },
            },
          });
          emit({
            backend,
            federationTarget: remoteTarget,
            rendererImageParts: [federatedImage],
            notification: {
              method: "item/completed",
              params: {
                threadId: "thread-live-md",
                turnId: "turn-1",
                item: { id: "msg-1", type: "agentMessage", text: markdown },
              },
            },
          });
        });
        await flushReactUpdates();

        const message = result.current.entries.find(
          (entry): entry is AppServerThreadMessageEntry => entry.type === "message" && entry.id === "msg-1",
        );
        expect(message).toBeDefined();
        const imageParts = message?.parts?.filter(
          (part): part is AppServerThreadImagePart => part.type === "image",
        );
        expect(imageParts).toEqual([federatedImage]);

        const { container } = render(
          <ThreadMarkdown imageParts={imageParts} text={message!.text} />,
        );
        const renderedImg = container.querySelector("img");
        expect(renderedImg).not.toBeNull();
        expect(renderedImg?.getAttribute("src")).toBe(transcriptImagePreviewUrl(federatedImage.url));
        expect(renderedImg?.getAttribute("alt")).toBe("Preview");
        expect(container.querySelector(".thread-markdown__image-literal")).toBeNull();
        expect(rendererBoundaryTripwire.snapshot().total).toBe(0);
      });
    },
  );

  it("retains a live federated image-only assistant message when text is omitted", async () => {
    await rendererBoundaryTripwire.withStrict(async () => {
      let emit: (event: AgentEvent) => void = () => undefined;
      const desktopApi: DesktopApi = {
        onAgentEvent: (listener) => {
          emit = listener;
          return () => undefined;
        },
        readThread: vi.fn().mockResolvedValue(emptyReadThread("codex", "thread-live-image-only")),
      };
      const thread = buildRemoteThread("codex", "thread-live-image-only");
      const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
      await waitFor(() => expect(result.current.response?.threadId).toBe("thread-live-image-only"));

      const remoteTarget = { scope: "remote" as const, instanceId: OWNER_ID };
      const federatedImage: AppServerThreadImagePart = {
        type: "image",
        url: `pwragent-image://federation/${OWNER_ID}/pwragent-image%3A%2F%2Ffile%2Fonly.png`,
        alt: "Diagram",
      };

      act(() => {
        emit({
          backend: "codex",
          federationTarget: remoteTarget,
          rendererImageParts: [federatedImage],
          notification: {
            method: "item/completed",
            params: {
              threadId: "thread-live-image-only",
              turnId: "turn-1",
              item: {
                id: "msg-image-only",
                type: "agentMessage",
                content: [{ type: "image", url: "data:image/png;base64,iVBORw0KGgo=", alt: "Diagram" }],
              },
            },
          } as AgentEvent["notification"],
        });
      });
      await flushReactUpdates();

      const message = result.current.entries.find(
        (entry): entry is AppServerThreadMessageEntry => entry.type === "message" && entry.id === "msg-image-only",
      );
      expect(message?.parts).toEqual([federatedImage]);
      expect(rendererBoundaryTripwire.snapshot().total).toBe(0);
    });
  });

  it("renders a live federated Codex imageGeneration savedPath as a federated <img> and drops blocked paths", async () => {
    await rendererBoundaryTripwire.withStrict(async () => {
      let emit: (event: AgentEvent) => void = () => undefined;
      const desktopApi: DesktopApi = {
        onAgentEvent: (listener) => {
          emit = listener;
          return () => undefined;
        },
        readThread: vi.fn().mockResolvedValue(emptyReadThread("codex", "thread-live-imggen")),
      };
      const thread = buildRemoteThread("codex", "thread-live-imggen");
      const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
      await waitFor(() => expect(result.current.response?.threadId).toBe("thread-live-imggen"));

      const remoteTarget = { scope: "remote" as const, instanceId: OWNER_ID };
      const federatedImage: AppServerThreadImagePart = {
        type: "image",
        url: `pwragent-image://federation/${OWNER_ID}/pwragent-image%3A%2F%2Ffile%2Fgen.png`,
        sourceUrl: "file:///tmp/generated.png",
        alt: "Generated image: Copper lighthouse",
        width: 512,
        height: 512,
      };

      act(() => {
        emit({
          backend: "codex",
          federationTarget: remoteTarget,
          notification: {
            method: "turn/started",
            params: { threadId: "thread-live-imggen", turn: { id: "turn-1", status: "in_progress" } },
          },
        });
        emit({
          backend: "codex",
          federationTarget: remoteTarget,
          rendererImageParts: [federatedImage],
          notification: {
            method: "item/completed",
            params: {
              threadId: "thread-live-imggen",
              turnId: "turn-1",
              item: {
                id: "imggen-ok",
                type: "imageGeneration",
                status: "completed",
                savedPath: "/tmp/generated.png",
                revisedPrompt: "Copper lighthouse",
              },
            },
          } as AgentEvent["notification"],
        });
        emit({
          backend: "codex",
          federationTarget: remoteTarget,
          rendererImageParts: [],
          notification: {
            method: "item/completed",
            params: {
              threadId: "thread-live-imggen",
              turnId: "turn-1",
              item: {
                id: "imggen-blocked",
                type: "imageGeneration",
                status: "completed",
                savedPath: "/etc/secret.png",
                revisedPrompt: "Blocked image",
              },
            },
          } as AgentEvent["notification"],
        });
      });

      const activities = result.current.entries.filter(
        (entry): entry is AppServerThreadActivityEntry => entry.type === "activity",
      );
      const details = activities.flatMap((entry) => entry.details);
      const okDetail = details.find((detail) => detail.id === "imggen-ok");
      const blockedDetail = details.find((detail) => detail.id === "imggen-blocked");

      expect(okDetail?.images).toEqual([federatedImage]);
      expect(blockedDetail?.images).toBeUndefined();

      const okActivity = activities.find((entry) => entry.details.some((detail) => detail.id === "imggen-ok"))!;
      const { container } = render(<TranscriptActivity entry={okActivity} />);
      const renderedImg = container.querySelector("img");
      expect(renderedImg).not.toBeNull();
      expect(renderedImg?.getAttribute("src")).toBe(transcriptImagePreviewUrl(federatedImage.url));
      expect(rendererBoundaryTripwire.snapshot().total).toBe(0);
    });
  });
});

import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { agentToolFailure, agentToolSuccess } from "./agent-tool-definition";
import type { TokenMiserStore } from "../token-miser/token-miser-store";
import {
  takeUtf8Prefix,
  tokenMiserProviderModelVisibleCapBytes,
  utf8ByteLength,
} from "../token-miser/token-miser-types";

export async function retrievalSuccess(params: {
  store: TokenMiserStore;
  context: {
    backend?: AppServerBackendKind;
    threadId: string;
    signal?: AbortSignal;
    responseFlushed?: Promise<void>;
  };
  objectId: string;
  maxResponseCharacters?: number;
  structuredContent: Record<string, unknown>;
  visibleText: string;
  kind?: "summary" | "source";
  directDelivery?: boolean;
}) {
  if (params.directDelivery || (params.context.backend && params.context.backend !== "codex")) {
    const providerCapBytes = tokenMiserProviderModelVisibleCapBytes(params.context.backend ?? "codex");
    const maxBytes = params.maxResponseCharacters
      ? Math.min(params.maxResponseCharacters, providerCapBytes)
      : providerCapBytes;
    const suffix = "\n… retrieval truncated";
    const suffixBytes = utf8ByteLength(suffix);
    const text = utf8ByteLength(params.visibleText) > maxBytes
      ? maxBytes <= suffixBytes
        ? takeUtf8Prefix(params.visibleText, maxBytes)
        : `${takeUtf8Prefix(params.visibleText, maxBytes - suffixBytes)}${suffix}`
      : params.visibleText;
    const deliveredBytes = utf8ByteLength(text);
    const confirm = () => {
      if (params.context.signal?.aborted) return;
      void params.store.confirmDirectRetrieval({
        objectId: params.objectId,
        backend: params.context.backend,
        threadId: params.context.threadId,
        bytes: deliveredBytes,
        kind: params.kind,
      }).catch(() => undefined);
    };
    if (params.context.responseFlushed) {
      void params.context.responseFlushed.then(confirm).catch(() => undefined);
    } else {
      confirm();
    }
    return agentToolSuccess(
      {
        content: [{ type: "text", text }],
        structuredContent: params.structuredContent,
      },
      {
        contentItems: [{ type: "inputText", text }],
        mcpContentItems: [{ type: "text", text }],
      },
    );
  }
  let visibleText = params.visibleText;
  while (true) {
    const delivery = await params.store.prepareRetrievalDelivery({
      objectId: params.objectId,
      backend: params.context.backend,
      threadId: params.context.threadId,
      visibleText,
      kind: params.kind,
    });
    if (!delivery) {
      return agentToolFailure({ code: "not_found", message: "Preserved output expired or unavailable for this thread." });
    }
    const payload = {
      content: [{ type: "text", text: delivery.text }],
      structuredContent: params.structuredContent,
    };
    if (
      !params.maxResponseCharacters
      || delivery.text.length <= params.maxResponseCharacters
    ) {
      return agentToolSuccess(payload, {
        contentItems: [{ type: "inputText", text: delivery.text }],
        mcpContentItems: [{ type: "text", text: delivery.text }],
      });
    }
    params.store.abandonRetrievalDelivery(delivery.deliveryId);
    const nextLength = Math.max(
      0,
      visibleText.length
      - (delivery.text.length - params.maxResponseCharacters)
      - 64,
    );
    if (nextLength >= visibleText.length) {
      return agentToolFailure({
        code: "output_budget_exceeded",
        message: "The bounded Token Miser retrieval could not fit its response budget.",
      });
    }
    let safeLength = nextLength;
    if (safeLength > 0 && safeLength < visibleText.length) {
      const prev = visibleText.charCodeAt(safeLength - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        safeLength -= 1;
      }
    }
    visibleText = `${visibleText.slice(0, safeLength)}\n… retrieval truncated`;
  }
}

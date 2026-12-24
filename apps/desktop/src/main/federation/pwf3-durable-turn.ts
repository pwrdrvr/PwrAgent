import type { DurableTurnRequestService } from "@pwragent/owner-core/durable-turn-request-service";
import { OwnerOperationError, type OwnerTurns } from "@pwragent/owner-core/owner-capabilities";
import { CommandError, legacyReceipt } from "@pwragent/owner-core/pwf3-command-receipts";
import { durableFederationCallerScope, DurableTurnRequestError, type FederationSubmitDurableTurnRequest } from "@pwragent/shared/contracts/durable-turn-requests";
import type { AppServerFileInputItem, AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { Dispatch, Lookup, Receipt, ResourceRef } from "@pwragent/shared/contracts/pwf3-registry";
import type { OwnerContext } from "../app-server/pwf3-domain-dispatch";
import { portableDurableFileName } from "./federation-turn-input-attachments";
import { local, nativeTurnContext } from "./pwf3-desktop-domain-adapter";

type FileKind = NonNullable<Extract<Dispatch, { tag: "turn.start" }>["typedInput"]["durableFiles"]>["kinds"][number];
const fields = new Set(["delivery", "clientUserMessageId", "model"]);

export const durableFileGrants = 7n | 512n;

// Display metadata participates in the caller hash, never a staging path.
function displayName(name: string) {
  return name.length > 0 && name !== "." && name !== ".." && Buffer.byteLength(name) <= 1024
    && !/[\x00-\x1f/\\]/.test(name);
}

export function durableFileLayout({ request, callerScope }: FederationSubmitDurableTurnRequest) {
  if (callerScope !== undefined || request.input.length > 9
    || Object.keys(request).some(key => !["backend", "threadId", "input"].includes(key) && !fields.has(key))) return;
  const files: AppServerFileInputItem[] = [];
  const kinds: FileKind[] = [];
  let textIndex = -1;
  let text = "";
  for (const [index, item] of request.input.entries()) {
    if (item.type === "text" && textIndex < 0 && Object.keys(item).every(key => key === "text" || key === "type")) {
      text = item.text;
      textIndex = index;
    } else if (item.type === "file" && Object.keys(item).every(key => ["type", "name", "mimeType", "data", "sizeBytes"].includes(key))) {
      kinds.push(item.sizeBytes !== undefined ? "sizedFile" : "file");
      files.push(item);
    } else if (item.type === "image" && Object.keys(item).every(key => ["type", "url", "name"].includes(key))) {
      const parts = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/.exec(item.url);
      if (!parts) return;
      files.push({ type: "file", name: item.name ?? "image", data: parts[2]!, mimeType: parts[1]! });
      kinds.push(item.name === undefined ? "image" : "namedImage");
    } else return;
  }
  if (files.length && files.length <= 8 && Buffer.byteLength(text) <= 32768
    && files.every(file => displayName(file.name))) {
    const displayNames = files.some(file => !portableDurableFileName(file.name)) ? files.map(file => file.name) : undefined;
    const staged = files.map((file, index) => portableDurableFileName(file.name) ? file : { ...file, name: "attachment-" + index });
    return { text, files: staged, kinds, ...(displayNames && { displayNames }), ...(textIndex >= 0 && { textIndex }) };
  }
}

type Start = Extract<Dispatch | Lookup, { tag: "turn.start" }>;

export async function receiveDurableFiles(command: Start, caller: OwnerContext, owner: string,
  turns: OwnerTurns, inbox: DurableTurnRequestService, origin: (target: ReturnType<typeof local>) => string | undefined,
  redeem: (refs: ResourceRef[], text: string) => Promise<{ attachments: { ref: ResourceRef; bytes: Buffer }[] }>,
  watch: (read: () => Receipt) => void): Promise<Receipt> {
  const principal = caller.authenticatedOrigin;
  if (caller.callerNamespace !== undefined || command.callerScope !== undefined || owner !== command.owner
    || principal === owner || command.target.factoryAdmission || !command.target.durableFiles) throw new CommandError(E.ERR_SCOPE_DENIED);
  const target = local(command.target);
  const context = nativeTurnContext(owner, caller, origin);
  const id = command.requestId;
  try {
    turns.authorize(context, target, true, true);
    const submit = async (request: Extract<Dispatch, { tag: "turn.start" }>) => {
      const { durableFiles, resources, input: text, queuePolicy, ...settings } = request.typedInput;
      if (!durableFiles || queuePolicy !== "queue" || !resources?.length || resources.length > 8
        || (durableFiles.displayNames && (durableFiles.displayNames.length !== resources.length
          || !durableFiles.displayNames.every(displayName)))
        || durableFiles.kinds.length !== resources.length || (durableFiles.textIndex === undefined ? !!text : durableFiles.textIndex > resources.length)
        || Object.keys(settings).some(key => !fields.has(key))
        || resources.some(ref => ref.purpose !== "turnInput" || ref.owner !== owner)
        || resources.reduce((total, ref) => total + ref.length, 0n) > 49152n) throw new CommandError(E.ERR_INVALID_REQUEST);
      const { attachments } = await redeem(resources, text);
      const input: AppServerTurnInputItem[] = attachments.map(({ ref, bytes }, index) => {
        const data = bytes.toString("base64");
        const kind = durableFiles.kinds[index];
        const name = durableFiles.displayNames?.[index] ?? ref.name;
        if (ref.name !== (portableDurableFileName(name) ? name : "attachment-" + index)) throw new CommandError(E.ERR_INVALID_REQUEST);
        if (kind === "image" || kind === "namedImage") {
          if (!/^image\/[a-z0-9.+-]+$/.test(ref.mediaType) || (kind === "image" && ref.name !== "image")) {
            throw new CommandError(E.ERR_INVALID_REQUEST);
          }
          return { type: "image", url: "data:" + ref.mediaType + ";base64," + data, ...(kind === "namedImage" && { name }) };
        }
        return { type: "file", name, mimeType: ref.mediaType, data, ...(kind === "sizedFile" && { sizeBytes: bytes.length }) };
      });
      if (durableFiles.textIndex !== undefined) input.splice(durableFiles.textIndex, 0, { type: "text", text });
      return turns.submit(context, inbox, {
        clientRequest: { version: 1, id, createdAt: Number(request.createdAtMs), payloadHash: Buffer.from(request.payloadHash).toString("hex") },
        request: { ...target, input, model: settings.model, delivery: settings.delivery, clientUserMessageId: settings.clientUserMessageId },
      }, undefined, true);
    };
    const row = "typedInput" in command ? await submit(command) : await turns.get(context, inbox, { ...target, id });
    if (!row) throw new CommandError(E.ERR_RESOURCE_NOT_FOUND);
    turns.authorize(context, target, true, true);
    const scope = durableFederationCallerScope(principal);
    const project = () => {
      turns.authorize(context, target, true, true);
      const current = inbox.projection(scope, id);
      if (!current || current.payloadHash !== row.payloadHash || current.acceptedAt !== row.acceptedAt) {
        throw new CommandError(E.ERR_RESOURCE_NOT_FOUND);
      }
      const result = current.result?.queueStatus === "queued" && current.state !== "accepted" ? undefined : current.result;
      const receipt = legacyReceipt({ ...current, result }, {
        epoch: BigInt(current.acceptedAt), seq: BigInt(current.receiptRevision ?? 0),
      });
      if (receipt.tag !== "turn.start") throw new CommandError(E.ERR_CONFLICT);
      return { ...receipt, target: command.target };
    };
    const receipt = project();
    if (!("typedInput" in command) && row.requiresBlobGrant) watch(project);
    return receipt;
  } catch (error) {
    if (error instanceof OwnerOperationError) throw new CommandError(error.reason === "origin" ? E.ERR_LINK_ORIGIN_FENCED : E.ERR_SCOPE_DENIED);
    if (error instanceof DurableTurnRequestError) throw new CommandError(error.code === "request_conflict" ? E.ERR_CONFLICT
      : error.code === "request_too_large" ? E.ERR_ITEM_TOO_LARGE : E.ERR_INVALID_REQUEST);
    throw error;
  }
}

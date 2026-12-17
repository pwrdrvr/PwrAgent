/** One projection for the live notification and the ACP replay update. */
export function acpTurnError(error: unknown) {
  const record = typeof error === "object" && error !== null
    ? error as { message?: unknown; code?: unknown; status?: unknown } : undefined;
  return {
    message: typeof record?.message === "string" && record.message.trim()
      ? record.message : String(error).trim() || "Turn failed.",
    ...(typeof record?.code === "number" && Number.isFinite(record.code)
      || typeof record?.code === "string" && record.code.length <= 128 ? { errorCode: record.code } : {}),
    ...(typeof record?.status === "number" && Number.isFinite(record.status) ? { httpStatusCode: record.status } : {}),
  };
}

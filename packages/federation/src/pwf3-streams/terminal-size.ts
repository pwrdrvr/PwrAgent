import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";

export function dimension(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535;
}

/** PTY_RESIZE shares the stream's order and lifetime with keyboard input. */
export function resizePayload(cols: number, rows: number) {
  if (!dimension(cols) || !dimension(rows)) throw WireErrorCode.ERR_PROTOCOL_VIOLATION;
  const payload = new Uint8Array(4);
  const view = new DataView(payload.buffer);
  view.setUint16(0, cols);
  view.setUint16(2, rows);
  return payload;
}

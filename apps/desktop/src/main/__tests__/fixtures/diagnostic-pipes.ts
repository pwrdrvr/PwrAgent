import type { Writable } from "node:stream";

/** Split every character on the wire, but decode the oracle in one pass. */
export function writeDiagnostic(pipe: Writable, text: string): string {
  const bytes = Buffer.from(text);
  for (const byte of bytes) pipe.write(Buffer.of(byte));
  return new TextDecoder().decode(bytes);
}

/** Complete stderr while stdout is in the middle of a four-byte character. */
export function interleaveDiagnostics(stdout: Writable, stderr: Writable): string {
  const bytes = Buffer.from("🛠é");
  stdout.write(bytes.subarray(0, 1));
  const detail = writeDiagnostic(stderr, "é雪🚧");
  for (const byte of bytes.subarray(1)) stdout.write(Buffer.of(byte));
  return detail + new TextDecoder().decode(bytes);
}

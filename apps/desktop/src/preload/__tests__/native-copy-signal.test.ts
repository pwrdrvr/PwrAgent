import { expect, it, vi } from "vitest";
import { CLIPBOARD_NATIVE_COPY_CHANNEL } from "../../shared/clipboard-copy";
import { signalNativeCopies } from "../native-copy-signal";

it("signals each copy and cut, and nothing else", () => {
  const target = new EventTarget();
  const send = vi.fn();
  signalNativeCopies(target as Window, { send });
  target.dispatchEvent(new Event("paste"));
  expect(send).not.toHaveBeenCalled();
  target.dispatchEvent(new Event("copy"));
  target.dispatchEvent(new Event("cut"));
  expect(send.mock.calls).toEqual([[CLIPBOARD_NATIVE_COPY_CHANNEL], [CLIPBOARD_NATIVE_COPY_CHANNEL]]);
});

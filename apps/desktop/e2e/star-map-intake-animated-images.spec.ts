import { ANIMATED_GIF_BASE64, ANIMATED_WEBP_BASE64 } from "../src/renderer/src/test/fixtures/animated-images";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";
import { openStarMapWindow } from "./fixtures/star-map-window";
import { fileURLToPath } from "node:url";

const fixturePath = fileURLToPath(new URL("./fixtures/star-map/replay.fixture.json", import.meta.url));

for (const [extension, base64] of [["gif", ANIMATED_GIF_BASE64], ["webp", ANIMATED_WEBP_BASE64]] as const) {
  test(`Star Map intake retains pasted animated ${extension} bytes`, async () => {
    const app = await launchElectronApp({ fixturePath });
    try {
      const mapWindow = await openStarMapWindow(app, { viaPreload: true });
      const starMap = mapWindow.getByRole("region", { name: "Star Map", exact: true });
      await starMap.getByRole("button", { name: /^New thread on / }).click();
      const dialog = mapWindow.getByRole("dialog", { name: /^New thread on / });
      const input = dialog.getByRole("textbox");
      const resolvePreview = await mapWindow.evaluateHandle(() => {
        const blobs = new Map<string, Blob>();
        const createObjectUrl = URL.createObjectURL.bind(URL);
        URL.createObjectURL = (object) => {
          const url = createObjectUrl(object);
          if (object instanceof Blob) blobs.set(url, object);
          return url;
        };
        return (url: string) => blobs.get(url);
      });
      await input.evaluate((element, { extension, base64 }) => {
        const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
        const transfer = new DataTransfer();
        transfer.items.add(new File([bytes], `animated.${extension}`, { type: `image/${extension}` }));
        element.dispatchEvent(new ClipboardEvent("paste", {
          bubbles: true, cancelable: true, clipboardData: transfer,
        }));
      }, { extension, base64 });

      const preview = dialog.getByRole("img");
      await expect(preview).toBeVisible();
      const actual = await preview.evaluate(async (image, readBlob) => {
        const blob = readBlob((image as HTMLImageElement).src);
        if (!blob) return undefined;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        return {
          type: blob.type,
          base64: btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")),
        };
      }, resolvePreview);
      expect(actual).toEqual({ type: `image/${extension}`, base64 });
    } finally {
      await app.close();
    }
  });
}

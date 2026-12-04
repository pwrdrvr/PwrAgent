import { act, render } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  createPlacedImageStore,
  PlacedImageStoreContext,
  usePlacedImageKeys,
  useRegisterPlacedImage,
  type PlacedImageStore,
} from "../placed-image-store";

function Placed(props: { imageKey: string }): ReactNode {
  useRegisterPlacedImage(props.imageKey);
  return null;
}

function Message(props: {
  store: PlacedImageStore;
  estimate: ReadonlySet<string>;
  imageKeys: readonly string[];
  onKeys: (keys: ReadonlySet<string>) => void;
}): ReactNode {
  const keys = usePlacedImageKeys(props.store, props.estimate);
  props.onKeys(keys);
  return props.imageKeys.map((imageKey) => <Placed key={imageKey} imageKey={imageKey} />);
}

function Harness(props: { store: PlacedImageStore; imageKeys: readonly string[]; onKeys: (keys: ReadonlySet<string>) => void }) {
  const [estimate] = useState<ReadonlySet<string>>(() => new Set());
  return (
    <PlacedImageStoreContext.Provider value={props.store}>
      <Message store={props.store} estimate={estimate} imageKeys={props.imageKeys} onKeys={props.onKeys} />
    </PlacedImageStoreContext.Provider>
  );
}

describe("placed image store", () => {
  it("corrects a wrong first-render estimate before paint and follows later registrations", () => {
    const store = createPlacedImageStore();
    const seen: string[][] = [];
    const onKeys = (keys: ReadonlySet<string>) => seen.push([...keys].sort());
    const view = render(<Harness store={store} imageKeys={["/a.png"]} onKeys={onKeys} />);
    expect(seen.at(-1)).toEqual(["/a.png"]);
    act(() => view.rerender(<Harness store={store} imageKeys={["/a.png", "/b.png"]} onKeys={onKeys} />));
    expect(seen.at(-1)).toEqual(["/a.png", "/b.png"]);
    act(() => view.rerender(<Harness store={store} imageKeys={[]} onKeys={onKeys} />));
    expect(seen.at(-1)).toEqual([]);
  });

  it("keeps a key while any rendering of it is mounted", () => {
    const store = createPlacedImageStore();
    const first = store.register("/a.png");
    const second = store.register("/a.png");
    first();
    first();
    expect([...store.keys()]).toEqual(["/a.png"]);
    second();
    expect([...store.keys()]).toEqual([]);
  });

  // A burst of registrations after mount (a reply completing with many placed
  // images) notifies once per new image. Each notification only compares a
  // version, and the key set is built once per render, not once per image.
  it.each([10, 100])("builds the key set a bounded number of times for %i images", (count) => {
    const store = createPlacedImageStore();
    const keys = vi.spyOn(store, "keys");
    const onKeys = () => undefined;
    const view = render(<Harness store={store} imageKeys={[]} onKeys={onKeys} />);
    keys.mockClear();
    const imageKeys = Array.from({ length: count }, (_, index) => `/shot-${index}.png`);
    act(() => view.rerender(<Harness store={store} imageKeys={imageKeys} onKeys={onKeys} />));
    expect(store.keys().size).toBe(count);
    expect(keys.mock.calls.length).toBeLessThanOrEqual(3);
  });
});

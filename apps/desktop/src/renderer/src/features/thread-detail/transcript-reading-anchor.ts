// These boxes follow transcript order vertically. In particular, the sticky
// disclosure controls are excluded, and image tiles on one line share a top.
const INNER_READING_BLOCKS = [
  ".transcript-work-phase-group__content > :is(article, aside)",
  ".transcript-work-phase-group__images > *",
  ".transcript-user-turn > article",
  ".transcript-message__image-grid > *",
  ".transcript-activity__images > *",
  ".transcript-browser-use__preview-button",
].join(", ");
const READING_BLOCK_SELECTOR = `:scope > :not(.transcript-user-turn), ${INNER_READING_BLOCKS}`;
const IMAGE_LINES = [
  ".transcript-work-phase-group__images",
  ".transcript-message__image-grid",
  ".transcript-activity__images",
].join(", ");

type ReadingAnchor = {
  element: Element;
  // Content coordinates let us distinguish layout movement from user scroll.
  // `offset` is where the reader means the block to be, including sub-pixel
  // remainders; `measured` is where the block was when last seen.
  offset: number;
  measured: number;
  scrollTop: number;
};

type ReadingBlockIndex = {
  elements: Element[];
  positionsById?: Map<string, number>;
};

function appendReadingBlock(index: ReadingBlockIndex, element: Element) {
  if (element.id) {
    index.positionsById ??= new Map();
    index.positionsById.set(element.id, index.elements.length);
  }
  index.elements.push(element);
}

function updateImageTiles(
  index: ReadingBlockIndex,
  line: Element,
  nodes: NodeList,
  append = false,
): boolean {
  const positions = index.positionsById;
  if (!positions) return false;
  for (const node of nodes) {
    if (!(node instanceof Element)) continue;
    const position = positions.get(node.id);
    const current = line.ownerDocument.getElementById(node.id);
    if (current?.parentElement !== line) return false;
    if (position === undefined) {
      if (!append || current !== node) return false;
      appendReadingBlock(index, node);
      continue;
    }
    // The preview and its error fallback share a tile id. Verify the slot
    // against its neighbors so removals and reorders rebuild.
    const { previousElementSibling: previous, nextElementSibling: next } = current;
    if (previous && positions.get(previous.id) !== position - 1) return false;
    const nextPosition = next ? positions.get(next.id) : undefined;
    // A later mutation record can carry an appending sibling after the last
    // indexed tile. Its own record verifies the append before indexing it.
    const nextIsNewTail = nextPosition === undefined && position === index.elements.length - 1;
    if (next && nextPosition !== position + 1 && !nextIsNewTail) return false;
    index.elements[position] = current;
  }
  return true;
}

// Find the last start at or above the reading line. If that box has ended,
// anchor the next one so a gap above it doesn't select a box out of view.
function readingBlock(
  count: number,
  getBlock: (index: number) => Element,
  line: number,
  rows = false,
): Element {
  let low = 0;
  let high = count;
  let previous: { element: Element; top: number; bottom: number } | undefined;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const element = getBlock(middle);
    const box = rows ? element.firstElementChild ?? element : element;
    const { top, bottom } = box.getBoundingClientRect();
    if (top <= line) {
      low = middle + 1;
      previous = { element, top, bottom };
    } else {
      high = middle;
    }
  }
  if (previous) {
    if (previous.bottom >= line) return previous.element;
    if (rows) {
      // The display: contents wrapper has no box. Its first and last bodies
      // bound the row, including multipart messages with many continuations.
      const { firstElementChild, lastElementChild } = previous.element;
      if (lastElementChild && lastElementChild !== firstElementChild
        && lastElementChild.getBoundingClientRect().bottom >= line) {
        return previous.element;
      }
    } else {
      const gallery = previous.element.parentElement;
      if (gallery?.matches(IMAGE_LINES)) {
        // Tiles share a top but can have different heights. Check only this
        // physical line, whose width and tile spacing bound the work.
        for (let index = low - 2; index >= 0; index -= 1) {
          const tile = getBlock(index);
          if (tile.parentElement !== gallery) break;
          const { top, bottom } = tile.getBoundingClientRect();
          if (top !== previous.top) break;
          if (bottom >= line) return tile;
        }
      }
    }
    if (low === count) return previous.element;
  }
  return getBlock(low);
}

export function createTranscriptReadingAnchor() {
  let anchor: ReadingAnchor | undefined;
  let observer: MutationObserver | undefined;
  const rowBlocks = new WeakMap<Element, ReadingBlockIndex>();

  const updateBlocks = (records: MutationRecord[]) => {
    for (const { target, addedNodes, removedNodes, nextSibling } of records) {
      if (!(target instanceof Element)) continue;
      const row = target.closest(".transcript-list__item");
      if (!row) continue;
      const blocks = rowBlocks.get(row);
      if (!blocks) continue;

      // A work phase can keep appending while the reader scrolls through it.
      // Its content ends the row, so index only the newly appended subtree.
      if (target.matches(".transcript-work-phase-group__content")
        && nextSibling === null && removedNodes.length === 0) {
        for (const node of addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches("article, aside")) appendReadingBlock(blocks, node);
          for (const block of node.querySelectorAll(INNER_READING_BLOCKS)) appendReadingBlock(blocks, block);
        }
        continue;
      }

      if (target.matches(IMAGE_LINES)) {
        // The folded gallery is the last block in its row. Live reviews can
        // add previews while it is being read, so index just the new tiles.
        const appending = removedNodes.length === 0 && nextSibling === null
          && target.matches(".transcript-work-phase-group__images");
        if (!updateImageTiles(blocks, target, removedNodes)
          || !updateImageTiles(blocks, target, addedNodes, appending)) {
          rowBlocks.delete(row);
        }
        continue;
      }

      // Text streaming inside an existing block doesn't affect the index.
      if (
        target === row
        || target.matches(".transcript-work-phase-group__content, .transcript-user-turn")
      ) {
        rowBlocks.delete(row);
        continue;
      }
      for (const nodes of [addedNodes, removedNodes]) {
        for (const node of nodes) {
          if (node instanceof Element
            && (node.matches(".transcript-browser-use__preview-button")
              || node.querySelector(INNER_READING_BLOCKS))) {
            rowBlocks.delete(row);
            break;
          }
        }
      }
    }
  };

  const reading = {
    capture(scroller: HTMLElement, rowIds: readonly string[], positionChanged: boolean) {
      if (anchor && !positionChanged) return;
      const previous = anchor;
      anchor = undefined;
      if (rowIds.length === 0) return;
      const { top } = scroller.getBoundingClientRect();
      const line = top + Math.min(32, scroller.clientHeight / 2);
      const row = readingBlock(
        rowIds.length,
        (index) => scroller.ownerDocument.getElementById(rowIds[index])!,
        line,
        true,
      );
      if (observer) updateBlocks(observer.takeRecords());
      let blocks = rowBlocks.get(row);
      if (!blocks) {
        blocks = { elements: [] };
        for (const block of row.querySelectorAll(READING_BLOCK_SELECTOR)) appendReadingBlock(blocks, block);
        rowBlocks.set(row, blocks);
      }
      const element = blocks.elements.length > 0
        ? readingBlock(blocks.elements.length, (index) => blocks.elements[index], line)
        : row.firstElementChild ?? row;
      const rect = element.getBoundingClientRect();
      if (rect.height > 0) {
        const scrollTop = scroller.scrollTop;
        const offset = rect.top - top + scrollTop;
        // The scroll event of our own correction captures the same block
        // again, at the scrollTop the correction left. Its offset is in
        // content coordinates, so keep the baseline that carries the
        // correction's sub-pixel remainder. A scroll the reader made rebases:
        // the baseline can sit up to a pixel from the block (shifts under a
        // pixel wait for the next correction), and keeping that would let the
        // next shift move the block up to two pixels from where they put it.
        anchor = previous?.element === element && previous.scrollTop === scrollTop
          && Math.abs(offset - previous.offset) < 1
          ? { element, offset: previous.offset, measured: offset, scrollTop }
          : { element, offset, measured: offset, scrollTop };
      }
    },

    restore(scroller: HTMLElement): boolean {
      if (!anchor) return false;
      const { element } = anchor;
      if (!scroller.contains(element)) {
        const replacement = element.id && scroller.ownerDocument.getElementById(element.id);
        if (!replacement || !scroller.contains(replacement)) {
          anchor = undefined;
          return false;
        }
        anchor.element = replacement;
      }
      const scrollTop = scroller.scrollTop;
      const rect = anchor.element.getBoundingClientRect();
      if (rect.height <= 0) {
        anchor = undefined;
        return false;
      }
      const offset = rect.top - scroller.getBoundingClientRect().top + scrollTop;
      // Layout may have clamped the scroll position before this callback.
      // Keep genuine scroll movement when the reader lands inside the range.
      // Restores run on every scroll event; read the range only when needed.
      let clamped = false;
      if (scrollTop < anchor.scrollTop) {
        const maxScrollTop = scroller.scrollHeight - scroller.clientHeight;
        clamped = scrollTop >= maxScrollTop - 1 && anchor.scrollTop > maxScrollTop;
      }
      // Any other move since the anchor last set scrollTop is the reader's,
      // and its scroll event has not captured yet: TranscriptList restores
      // before it captures, and a window commit can run in between. Measure
      // the layout change from where the block was, dropping the remainder
      // of the position the reader just left.
      if (scrollTop !== anchor.scrollTop && !clamped) anchor.offset = anchor.measured;
      anchor.measured = offset;
      const shift = offset - anchor.offset;
      if (Math.abs(shift) >= 1) {
        const origin = shift < 0 && clamped ? anchor.scrollTop : scrollTop;
        const requested = origin + shift;
        scroller.scrollTop = requested;
        // The browser snaps scrollTop to whole device pixels. Carry that
        // sub-pixel remainder into the baseline so the next correction
        // includes it; otherwise a pane drag that resizes the content above
        // on every frame drifts the reading line by the sum. A larger
        // difference is a clamp at the end of the range, which stays as is.
        const snapped = scroller.scrollTop - requested;
        anchor.offset = Math.abs(snapped) < 1 ? offset + snapped : offset;
        anchor.scrollTop = scroller.scrollTop;
      } else {
        anchor.scrollTop = scrollTop;
      }
      return true;
    },

    watchBlocks(content: HTMLElement) {
      const subscription = new MutationObserver(updateBlocks);
      subscription.observe(content, { childList: true, subtree: true });
      observer = subscription;
      return () => {
        subscription.disconnect();
        observer = undefined;
      };
    },

    // The list scrolled to a requested position, such as a remounted thread's
    // saved row, and the browser snapped it by `remainder` (actual minus
    // requested). Baseline the reader at the requested position, so a later
    // correction (a lazy font or a measured row above) lands on it instead
    // of snapping a second time from the first snap.
    land(scroller: HTMLElement, rowIds: readonly string[], remainder: number) {
      reading.clear();
      reading.capture(scroller, rowIds, true);
      if (anchor && Math.abs(remainder) < 1) anchor.offset += remainder;
    },

    clear() {
      anchor = undefined;
    },
  };
  return reading;
}

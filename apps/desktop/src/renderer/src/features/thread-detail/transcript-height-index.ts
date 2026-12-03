// Prefix sums locate either a pixel or a match ordinal in logarithmic time.
export class TranscriptPrefixIndex {
  private readonly tree: Float64Array;
  private readonly sizes: number[];

  constructor(sizes: number[]) {
    this.sizes = sizes.slice();
    this.tree = new Float64Array(sizes.length + 1);
    for (let i = 1; i <= sizes.length; i++) {
      this.tree[i] += sizes[i - 1]!;
      const parent = i + (i & -i);
      if (parent <= sizes.length) this.tree[parent] += this.tree[i]!;
    }
  }

  measure(index: number, size: number) {
    const delta = size - this.sizes[index]!;
    if (!delta) return false;
    this.sizes[index] = size;
    for (let i = index + 1; i < this.tree.length; i += i & -i) this.tree[i] += delta;
    return true;
  }

  offset(end: number) {
    let sum = 0;
    for (let i = end; i > 0; i -= i & -i) sum += this.tree[i]!;
    return sum;
  }

  rowAt(offset: number) {
    let end = 0;
    for (let bit = 2 ** Math.floor(Math.log2(this.tree.length)); bit >= 1; bit /= 2) {
      const next = end + bit;
      if (next < this.tree.length && this.tree[next]! <= offset) {
        offset -= this.tree[next]!;
        end = next;
      }
    }
    return Math.min(end, this.sizes.length - 1);
  }
}

// Heights include the following flex gap.
export class TranscriptHeightIndex extends TranscriptPrefixIndex {
  window(top: number, height: number) {
    const overscan = Math.max(320, height / 2);
    return [this.rowAt(Math.max(0, top - overscan)), this.rowAt(top + height + overscan)] as const;
  }
}

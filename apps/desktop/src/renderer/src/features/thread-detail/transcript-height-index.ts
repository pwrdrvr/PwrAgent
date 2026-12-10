// Prefix sums locate either a pixel or a match ordinal in logarithmic time.
export class TranscriptPrefixIndex {
  private readonly tree: number[];
  private readonly sizes: number[];

  constructor(sizes: number[]) {
    this.sizes = sizes.slice();
    this.tree = new Array<number>(sizes.length + 1).fill(0);
    for (let i = 1; i <= sizes.length; i++) {
      this.tree[i] += sizes[i - 1]!;
      const parent = i + (i & -i);
      if (parent <= sizes.length) this.tree[parent] += this.tree[i]!;
    }
  }

  get length() {
    return this.sizes.length;
  }

  append(size: number) {
    const end = this.sizes.push(size);
    // The new Fenwick node includes earlier (possibly remeasured) siblings.
    this.tree.push(size + this.offset(end - 1) - this.offset(end - (end & -end)));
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

  rowAt(offset: number, length = this.length) {
    let end = 0;
    for (let bit = 2 ** Math.floor(Math.log2(length + 1)); bit >= 1; bit /= 2) {
      const next = end + bit;
      if (next <= length && this.tree[next]! <= offset) {
        offset -= this.tree[next]!;
        end = next;
      }
    }
    return Math.min(end, length - 1);
  }
}

// Heights include the following flex gap.
export class TranscriptHeightIndex extends TranscriptPrefixIndex {
  window(top: number, height: number, length = this.length, mounted?: readonly [number, number]) {
    const overscan = Math.max(320, height / 2);
    if (mounted) {
      const [first, last] = mounted;
      const reserve = overscan / 2;
      if (
        (first === 0 || this.offset(first) <= top - reserve)
        && (last === length - 1 || this.offset(last + 1) > top + height + reserve)
      ) {
        return mounted;
      }
    }
    return [this.rowAt(Math.max(0, top - overscan), length), this.rowAt(top + height + overscan, length)] as const;
  }
}

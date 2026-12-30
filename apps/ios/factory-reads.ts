import { connectFactoryBoardRow, connectFactoryMetadata, connectDreamingRow, type ConnectDreamingRow } from "../../packages/shared/src/contracts/pwf3-registry";
import { ReadError } from "../../packages/federation/relay/viewer";
import { type DetCbor, WireErrorCode } from "../../packages/shared/src/contracts/pwf3";
import { decodeValue } from "../../packages/shared/src/contracts/pwf3-schema";

export function factoryPage(page: Map<number, DetCbor>) {
  const rows = page.get(6);
  if (!Array.isArray(rows)) throw Error("Missing Factory rows");
  const { total } = decodeValue(connectFactoryMetadata, page.get(10));
  return { rows: rows.map(row => decodeValue(connectDreamingRow, row)), total };
}

export function boardPage(page: Map<number, DetCbor>) {
  const rows = page.get(6);
  const { total } = decodeValue(connectFactoryMetadata, page.get(10));
  if (!Array.isArray(rows) || rows.length > 200 || total < rows.length) throw Error("Invalid Factory page");
  return { rows: rows.map(row => decodeValue(connectFactoryBoardRow, row)), total };
}

type Page<Row> = { rows: Row[]; total: number };
type Source<Row> = { id: string; link: object; read(): Promise<Page<Row>> };
type Entry<Row> = { source: Source<Row>; result?: Page<Row>; pending: boolean; checked?: number; error?: "denied" | "failed" };

/** One bounded read per visible owner on entry or explicit refresh. An old
 * pairing, revoked link or dismissed page cannot publish into its successor. */
export class FactoryReads<Row = ConnectDreamingRow> {
  private readonly entries = new Map<string, Entry<Row>>();
  private readonly waiting = new Set<Entry<Row>>();
  private active = 0;

  constructor(private readonly changed: () => void) {}

  get(id: string) {
    return this.entries.get(id)?.result;
  }

  status(id: string) { return this.entries.get(id); }

  follow(sources: Source<Row>[], refresh = false, supersede = false) {
    const wanted = new Set(sources.map(source => source.id));
    for (const [id, entry] of this.entries) if (!wanted.has(id)) {
      this.entries.delete(id);
      this.waiting.delete(entry);
    }
    for (const source of sources) {
      const prior = this.entries.get(source.id);
      if (prior && prior.source.link === source.link && (!refresh || prior.pending && !supersede)) continue;
      if (prior) this.waiting.delete(prior);
      const entry: Entry<Row> = { source, pending: true };
      if (prior?.source.link === source.link) entry.result = prior.result;
      this.entries.set(source.id, entry);
      this.waiting.add(entry);
    }
    this.drain();
  }

  private drain() {
    for (const entry of this.waiting) {
      if (this.active >= 3) break;
      this.waiting.delete(entry);
      this.active++;
      void this.load(entry);
    }
  }

  private async load(entry: Entry<Row>) {
    const { source } = entry;
    let result: Entry<Row>["result"];
    try { result = await source.read(); }
    catch (error) {
      entry.error = error instanceof ReadError && error.code === WireErrorCode.ERR_SCOPE_DENIED ? "denied" : "failed";
    }
    this.active--;
    if (this.entries.get(source.id) === entry) {
      entry.result = result;
      entry.pending = false;
      if (result) entry.checked = Date.now();
      this.changed();
    }
    this.drain();
  }
}

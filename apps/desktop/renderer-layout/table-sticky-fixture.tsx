import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { AppServerThreadImagePart } from "@pwragent/shared/contracts/normalized-app-server";
import { ThreadMarkdown } from "../src/renderer/src/features/thread-detail/ThreadMarkdown";
import { TableViewerConfigContext } from "../src/renderer/src/features/thread-detail/TableDocumentModal";
import "../src/renderer/src/styles/app.css";
import type { TableStackingScenario } from "./table-stacking-oracles";

const root = createRoot(document.getElementById("root")!);

const WIDE_STRIP_SVG = [
  "data:image/svg+xml;charset=utf-8,",
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="120" viewBox="0 0 4000 120">'
    + '<rect width="4000" height="120" fill="#1c1917"/>'
    + '<rect x="12" y="12" width="3976" height="96" fill="#292524" stroke="#ff8a1f" stroke-width="4"/>'
    + "</svg>",
  ),
].join("");

const CROPPED_IMAGE_PART: AppServerThreadImagePart = {
  type: "image",
  alt: "Wide architecture strip",
  sourceUrl: "/tmp/wide-strip.svg",
  url: WIDE_STRIP_SVG,
  width: 4000,
  height: 120,
};

function buildWideLtrMarkdown(rowCount: number): string {
  const rows = Array.from({ length: rowCount }, (_, index) =>
    `| **Dimension ${index + 1}** | PwrAgent sticky header verification row ${index + 1} with long prose description so the table scrolls horizontally cleanly | t3code comparison notes for dimension ${index + 1} across transcript layout and table rendering | Additional benchmark column ${index + 1} with wide metrics and notes |`,
  );
  return [
    "## Sticky Comparison Matrix",
    "",
    "| Dimension | PwrAgent | t3code | Notes |",
    "| --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}

const wideRtlMarkdown = [
  "## جدول مقارنة التخطيط",
  "",
  "| **الميزة** | التفاصيل الكاملة للتنفيذ الحالي داخل العرض | الملاحظات الإضافية للمقارنة مع الإصدار السابق | النتيجة النهائية |",
  "| --- | --- | --- | --- |",
  ...Array.from(
    { length: 12 },
    (_, index) =>
      `| **الصف ${index + 1}** | وصف عربي طويل لاختبار التمرير الأفقي وتثبيت العمود الأول مع التمرير الرأسي | ملاحظات تقنية إضافية للتأكد من ثبات الترويسة دون اهتزاز | جاهز ${index + 1} |`,
  ),
].join("\n");

const compactNonScrollableMarkdown = [
  "| Metric | Value |",
  "| --- | --- |",
  "| Latency | 12ms |",
  "| Memory | 42MB |",
  "| Status | Ready |",
].join("\n");

function buildStackingMarkdown(scenario: TableStackingScenario): string {
  const isRtl = scenario.direction === "rtl";
  const targetCell = scenario.contentKind === "long-inline-code"
    ? (isRtl
      ? "افتراضي في `~/Library/Caches/disktree/scan-cache.redb/very/long/unbroken/segment_alpha_beta_gamma_delta.redb` مع حد مساحة 256 MiB للملفات المؤقتة"
      : "On by default (`StorageMode::Auto`) in `~/Library/Caches/disktree/scan-cache.redb` and `/var/cache/pwragent/nested_unbroken_segment_alpha_beta_gamma_delta_epsilon/store.redb`; 64 MiB raw floor, 256 MiB soft cap")
    : scenario.contentKind === "cropped-image"
      ? (isRtl
        ? "معاينة شريط عريض ![Wide architecture strip](/tmp/wide-strip.svg) مع نص إضافي لضمان التمرير الأفقي"
        : "Wide cropped preview ![Wide architecture strip](/tmp/wide-strip.svg) alongside prose so the column scrolls cleanly")
      : (isRtl
        ? "المسار الافتراضي `~/Library/Caches/disktree/scan-cache.redb` مع خيارات الضغط والتخزين المؤقت"
        : "On by default (`StorageMode::Auto`) in `~/Library/Caches/disktree/scan-cache.redb`; 64 MiB raw space floor, 256 MiB soft cap");

  const header = isRtl
    ? "| **العنصر** | التفاصيل التقنية الكاملة للنظام `header/code/path` | المقارنة مع البديل المحلي | ملاحظات إضافية |"
    : "| Aspect | Upstream engine (`tobi/disktree-scanner`) | Local spill (`StorageMode::Auto`) | Additional benchmark notes |";
  const divider = "| --- | --- | --- | --- |";

  const rows = Array.from({ length: 14 }, (_, index) => {
    const label = isRtl ? `**السياسة ${index + 1}**` : `**Policy row ${index + 1}**`;
    const col2 = index === 1
      ? targetCell
      : isRtl
        ? `وصف تقني طويل للصف ${index + 1} يذكر المسار \`crates/disktree/src/row_${index + 1}.rs\` ويشرح آلية التخزين المؤقت`
        : `Persistent cross-run cache entry ${index + 1} referencing \`crates/disktree/src/row_${index + 1}.rs\` with bounded write amplification`;
    const col3 = isRtl
      ? `تفاصيل إضافية للعمود الثالث في الصف ${index + 1} لضمان امتداد الجدول أفقياً عبر مساحة العرض`
      : `Ephemeral RAM offload via read-only \`mmap\` of unlinked scratch files for row ${index + 1} with steady RAM cap`;
    const col4 = isRtl
      ? `ملاحظة قياس الأداء رقم ${index + 1} مع التحقق من الترتيب الطبقي`
      : `Benchmark verification note ${index + 1} covering horizontal scrolling and sticky chrome`;
    return `| ${label} | ${col2} | ${col3} | ${col4} |`;
  });

  // Adjacent wrapped inline code spans to guard PR #4768 sibling elevation.
  const siblingParagraph =
    "Adjacent inline spans: `first/inline/code/span/for/sibling/elevation/check` `second/inline/code/span/on/the/next/line/for/overlap`.";

  return [
    isRtl ? "## مصفوفة التحقق من الطبقات" : "## Stacking Verification Matrix",
    "",
    header,
    divider,
    ...rows,
    "",
    siblingParagraph,
  ].join("\n");
}

function buildScalingMarkdown(rowCount: number): string {
  const rows = Array.from({ length: rowCount }, (_, index) =>
    `| **Row ${index + 1}** | Default (\`StorageMode::Auto\`) in \`~/Library/Caches/disktree/shard_${index + 1}/scan-cache.redb\`; 64 MiB floor | Ephemeral offload via \`mmap\` on scratch slab \`slab_${index + 1}.bin\` with zero leaked files | Column 4 metrics \`p99=${index + 1}ms\` and verification notes | Column 5 write amplification \`1.0x\` with bounded cap | Column 6 summary for row ${index + 1} |`,
  );
  return [
    "## Scaling Matrix",
    "",
    "| Aspect | Upstream | Local | Latency | Write Amp | Notes |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}

const outerStickyTodoMarkdown = [
  "Check `~/Library/Caches/disktree/scan-cache.redb` and verify `StorageMode::Auto` before merging.",
  "",
  "```ts",
  "export const spillLimitMiB = 256;",
  "```",
  "",
  "| Metric | Upstream (`disktree`) | Local spill | Notes |",
  "| --- | --- | --- | --- |",
  "| Policy | `~/Library/Caches/disktree/scan-cache.redb` | `SpillPolicy::Off` | Additional wide column notes |",
  "| Quota | `256 MiB` soft cap | `4 GiB` floor | Additional wide column notes |",
].join("\n");

const outerStickyCommandMarkdown = Array.from(
  { length: 16 },
  (_, index) =>
    `Line ${index + 1}: checked \`~/Library/Caches/disktree/segment_${index + 1}/scan-cache.redb\` with \`StorageMode::Auto\`.`,
).join("\n\n");

declare global {
  interface Window {
    tableStickyFixture?: {
      render: (options?: { ltrRows?: number }) => void;
      renderOuterSticky: () => void;
      renderScaling: (rowCount: number) => void;
      renderStacking: (scenario: TableStackingScenario) => void;
    };
  }
}

function renderFixture(options?: { ltrRows?: number }): void {
  const ltrRows = options?.ltrRows ?? 18;
  document.documentElement.dataset.theme = "dark";
  document.documentElement.dataset.density = "comfortable";

  flushSync(() => {
    root.render(
      <div>
        <div
          className="transcript-panel"
          style={{ height: "460px", width: "760px", display: "flex", flexDirection: "column", marginBottom: "16px" }}
        >
          <div
            className="transcript-list"
            style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
          >
            <div className="transcript-list__items" role="list">
              <div className="transcript-list__content">
                <div style={{ height: "220px", flexShrink: 0 }} data-testid="top-spacer" />
                <div className="transcript-message transcript-message--assistant transcript-message--table-wide" data-section="ltr-table">
                  <ThreadMarkdown text={buildWideLtrMarkdown(ltrRows)} />
                </div>
                <div style={{ height: "180px", flexShrink: 0 }} data-testid="mid-spacer" />
                <div
                  className="transcript-work-phase-group"
                  data-expanded="true"
                  data-section="rtl-group"
                >
                  <div className="transcript-work-phase-group__header" style={{ height: "28px" }}>
                    Expanded work phase
                  </div>
                  <div className="transcript-message transcript-message--assistant transcript-message--table-wide" data-section="rtl-table">
                    <ThreadMarkdown text={wideRtlMarkdown} />
                  </div>
                </div>
                <div style={{ height: "720px", flexShrink: 0 }} data-testid="bottom-spacer" />
              </div>
            </div>
          </div>
        </div>

        <div
          className="transcript-panel"
          data-section="non-scrollable-panel"
          style={{ height: "360px", width: "760px", display: "flex", flexDirection: "column" }}
        >
          <div
            className="transcript-list"
            style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
          >
            <div className="transcript-list__items" role="list">
              <div className="transcript-list__content">
                <div className="transcript-message transcript-message--assistant" data-section="non-scrollable-table">
                  <ThreadMarkdown text={compactNonScrollableMarkdown} />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>,
    );
  });
}

function renderStacking(scenario: TableStackingScenario): void {
  document.documentElement.dataset.theme = "dark";
  document.documentElement.dataset.density = "comfortable";

  const markdown = buildStackingMarkdown(scenario);
  const imageParts = scenario.contentKind === "cropped-image"
    ? [CROPPED_IMAGE_PART]
    : undefined;

  const viewerConfig = {
    allowPopout: false,
    pinnedFirstColumn: scenario.pinnedFirstColumn,
    rowFilterQuery: "",
    stickyHeader: scenario.stickyMode,
  };

  flushSync(() => {
    root.render(
      <div
        className="transcript-panel"
        style={{ height: "460px", width: "700px", display: "flex", flexDirection: "column" }}
      >
        <div
          className="transcript-list"
          style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
        >
          <div className="transcript-list__items" role="list">
            <div className="transcript-list__content">
              <div style={{ height: "120px", flexShrink: 0 }} />
              <div
                className={
                  scenario.stickyMode === "native"
                    ? "table-viewer-modal__markdown"
                    : "transcript-message transcript-message--assistant transcript-message--table-wide"
                }
                data-section="stacking-table"
                style={scenario.stickyMode === "native" ? { height: "320px" } : undefined}
              >
                <TableViewerConfigContext.Provider value={viewerConfig}>
                  <ThreadMarkdown
                    imageParts={imageParts}
                    text={markdown}
                  />
                </TableViewerConfigContext.Provider>
              </div>
              <div style={{ height: "640px", flexShrink: 0 }} />
            </div>
          </div>
        </div>
      </div>,
    );
  });
}

function renderOuterSticky(): void {
  document.documentElement.dataset.theme = "dark";
  document.documentElement.dataset.density = "comfortable";

  flushSync(() => {
    root.render(
      <div style={{ display: "flex", gap: "24px", padding: "16px" }}>
        <div
          className="thread-todos-panel"
          data-section="todos-sticky"
          style={{ width: "360px", height: "260px", display: "flex", flexDirection: "column", background: "var(--bg-panel)" }}
        >
          <div className="thread-todos-panel__body" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "0 12px 12px" }}>
            <div className="thread-todos-panel__group">
              <div className="thread-todos-panel__group-title">
                <button type="button" className="thread-todos-panel__group-toggle">
                  <span className="thread-todos-panel__group-name">disktree</span>
                </button>
              </div>
              <div className="thread-todos-panel__thread-title">
                <div className="thread-todos-panel__thread-heading">Wire Ephemeral Disk Spill</div>
              </div>
              <div className="thread-todo-card">
                <div className="thread-todo-card__body is-expanded">
                  <ThreadMarkdown text={outerStickyTodoMarkdown} />
                </div>
              </div>
              <div style={{ height: "480px" }} />
            </div>
          </div>
        </div>

        <div
          className="transcript-command"
          data-section="command-sticky"
          style={{ width: "420px", height: "200px", display: "flex", flexDirection: "column" }}
        >
          <div className="transcript-command__output" style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
            <ThreadMarkdown text={outerStickyCommandMarkdown} />
          </div>
        </div>
      </div>,
    );
  });
}

function renderScaling(rowCount: number): void {
  document.documentElement.dataset.theme = "dark";
  document.documentElement.dataset.density = "comfortable";

  flushSync(() => {
    root.render(
      <div
        className="transcript-panel"
        style={{ height: "520px", width: "760px", display: "flex", flexDirection: "column" }}
      >
        <div
          className="transcript-list"
          style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
        >
          <div className="transcript-list__items" role="list">
            <div className="transcript-list__content">
              <div className="transcript-message transcript-message--assistant transcript-message--table-wide" data-section="scaling-table">
                <ThreadMarkdown text={buildScalingMarkdown(rowCount)} />
              </div>
            </div>
          </div>
        </div>
      </div>,
    );
  });
}

window.tableStickyFixture = {
  render: renderFixture,
  renderOuterSticky,
  renderScaling,
  renderStacking,
};
renderFixture();

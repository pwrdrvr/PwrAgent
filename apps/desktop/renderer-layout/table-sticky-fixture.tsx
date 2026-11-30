import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ThreadMarkdown } from "../src/renderer/src/features/thread-detail/ThreadMarkdown";
import "../src/renderer/src/styles/app.css";

const root = createRoot(document.getElementById("root")!);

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

declare global {
  interface Window {
    tableStickyFixture?: {
      render: (options?: { ltrRows?: number }) => void;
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

window.tableStickyFixture = { render: renderFixture };
renderFixture();

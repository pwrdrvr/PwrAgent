import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ComposerTiptapInput } from "../src/renderer/src/features/composer/ComposerTiptapInput";
import { ThreadMarkdown } from "../src/renderer/src/features/thread-detail/ThreadMarkdown";
import { DataTooltipLayer } from "../src/renderer/src/lib/DataTooltipLayer";
import "../src/renderer/src/styles/app.css";

const root = createRoot(document.getElementById("root")!);

export type RtlFixtureTheme = "dark" | "light";

const arabicMarkdown = [
  "# تقرير التحقق من التخطيط العربي",
  "",
  "## التفاصيل الأساسية",
  "",
  "هذا نص عربي كامل يتحقق من اتجاه الفقرة وعلامات الترقيم في النهاية.[^ar1]",
  "",
  "> هذا اقتباس عربي طويل للتأكد من ظهور الشريط الجانبي على اليمين وزر النسخ على اليسار.",
  "",
  "- عنصر قائمة أول باللغة العربية",
  "- عنصر قائمة ثانٍ باللغة العربية",
  "",
  "1. الخطوة الأولى في المراجعة",
  "2. الخطوة الثانية في التحقق",
  "",
  "- [x] التحقق من المحاذاة المنطقية",
  "- [ ] مراجعة الجداول المتعددة الأعمدة",
  "",
  "```ts",
  "export function verifyRtl(value: string): boolean {",
  "  return value.length > 0;",
  "}",
  "```",
  "",
  "[^ar1]: نص الحاشية العربية مع رابط العودة.",
].join("\n");

const hebrewMarkdown = [
  "## בדיקת תצוגה בעברית",
  "",
  "זוהי פסקה בעברית לבדיקת כיוון הקריאה וסימני הפיסוק בסוף המשפט.[^he1]",
  "",
  "> ציטוט בעברית לבדיקת מיקום קו הצד וכפתור ההעתקה.",
  "",
  "- [x] בדיקת רשימת משימות בעברית",
  "- [ ] בדיקת תצוגת הערות שוליים",
  "",
  "[^he1]: הערת שוליים בעברית.",
].join("\n");

const mixedArabicCodeMarkdown = [
  "استخدم الأمر `pnpm lint:oxlint` ثم راجع الملف `apps/desktop/src/styles/app.css` قبل الدمج.",
  "",
  "`pnpm test` يفشل عند تشغيل الاختبار في البيئة المحلية.",
  "",
  "- English list item first",
  "- عنصر عربي داخل قائمة إنجليزية",
  "",
  "فقرة فاصلة بين القائمتين.",
  "",
  "- عنصر عربي أول",
  "- English item inside an Arabic list",
  "",
  "فقرة فاصلة قبل القائمة البرمجية.",
  "",
  "- ```ts",
  "  const x = 1;",
  "  ```",
  "  مرحبا بالعالم بعد الكود",
].join("\n");

const cjkMarkdown = [
  "## 日本語と中国語のテスト",
  "",
  "これは日本語の段落です。中文文本と한국어 텍스트も左から右に配置されます。",
  "",
  "> 日本語の引用ブロックは左側にボーダーを維持します。",
  "",
  "- 最初の項目",
  "- 次の項目",
].join("\n");

const wideArabicTableMarkdown = [
  "| المعرّف | الملف المصدري | الحالة الحالية | الوصف التفصيلي للتغيير المطلوب | ملاحظات المراجعة النهائية |",
  "| --- | --- | --- | --- | --- |",
  "| البند-01 | `apps/desktop/src/renderer/src/styles/app.css` | جاهز للمراجعة | تحويل خصائص الاتجاه الفيزيائية إلى خصائص منطقية لضمان التوافق الكامل | تم التحقق من الوضع الداكن والفاتح |",
  "| البند-02 | `apps/desktop/src/renderer/src/features/thread-detail/ThreadMarkdown.tsx` | قيد التنفيذ | إضافة دعم الاتجاه التلقائي للفقرات والعناوين والاقتباسات والقوائم والجداول | يشمل القوائم المتداخلة والمهام |",
].join("\n");

const multiScriptTableMarkdown = [
  "| Script | Sample | Status | Notes |",
  "| --- | --- | --- | --- |",
  "| English | Left-to-right prose check. | Ready | Standard Latin alignment |",
  "| Arabic | مرحبا بالعالم مع `pnpm test` في النص. | جاهز | محاذاة لليمين داخل الخلية |",
  "| Hebrew | שלום עולם עם `git status` במשפט. | מוכן | יישור לימין בתוך התא |",
  "| CJK | 日本語のテキストと中文示例 | 完了 | Left-to-right CJK flow |",
].join("\n");

const composerInitialValue = [
  "# عنوان المحرر",
  "",
  "استخدم `pnpm lint:oxlint` للتحقق.",
  "",
  "שלום עולם בעברית.",
  "",
  "English paragraph stays left-to-right.",
  "",
  "> اقتباس داخل المحرر العربي",
  "",
  "> ## عنوان داخل اقتباس عربي",
  "",
  "- عنصر قائمة داخل المحرر",
  "",
  "```ts",
  "const direction = \"ltr\";",
  "```",
].join("\n");

const composerMentionValue = " نفّذ خطوات الإطلاق.\n\n>  اقتباس يبدأ بمهارة";
const composerMentionDocument = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        {
          type: "mention",
          attrs: {
            id: "rtl-fixture-skill-p",
            name: "release",
            path: "/Users/example/.agents/skills/release/SKILL.md",
            description: "Release skill",
          },
        },
        { type: "text", text: " نفّذ خطوات الإطلاق." },
      ],
    },
    {
      type: "blockquote",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "mention",
              attrs: {
                id: "rtl-fixture-skill-bq",
                name: "release",
                path: "/Users/example/.agents/skills/release/SKILL.md",
                description: "Release skill",
              },
            },
            { type: "text", text: " اقتباس يبدأ بمهارة" },
          ],
        },
      ],
    },
  ],
};
const composerMentionTokens = [
  {
    id: "rtl-fixture-skill-p",
    index: 0,
    name: "release",
    path: "/Users/example/.agents/skills/release/SKILL.md",
    description: "Release skill",
  },
  {
    id: "rtl-fixture-skill-bq",
    index: composerMentionValue.indexOf(" اقتباس"),
    name: "release",
    path: "/Users/example/.agents/skills/release/SKILL.md",
    description: "Release skill",
  },
];

const desktopApi = {
  copyText: async () => undefined,
};

function renderFixture(theme: RtlFixtureTheme): void {
  document.documentElement.dataset.theme = theme;
  flushSync(() => {
    root.render(
      <div
        className="rtl-fixture-shell"
        style={{
          background: "var(--bg-app)",
          color: "var(--text-primary)",
          padding: 24,
          width: 680,
          boxSizing: "border-box",
          display: "flex",
          flexDirection: "column",
          gap: 24,
        }}
      >
        <section data-section="arabic">
          <div className="transcript-message transcript-message--assistant">
            <div className="transcript-message__text">
              <ThreadMarkdown desktopApi={desktopApi} text={arabicMarkdown} />
            </div>
          </div>
        </section>

        <section data-section="hebrew">
          <div className="transcript-message transcript-message--assistant">
            <div className="transcript-message__text">
              <ThreadMarkdown desktopApi={desktopApi} text={hebrewMarkdown} />
            </div>
          </div>
        </section>

        <section data-section="mixed">
          <div className="transcript-message transcript-message--assistant">
            <div className="transcript-message__text">
              <ThreadMarkdown desktopApi={desktopApi} text={mixedArabicCodeMarkdown} />
            </div>
          </div>
        </section>

        <section data-section="cjk">
          <div className="transcript-message transcript-message--assistant">
            <div className="transcript-message__text">
              <ThreadMarkdown desktopApi={desktopApi} text={cjkMarkdown} />
            </div>
          </div>
        </section>

        <section data-section="arabic-table">
          <div className="transcript-message transcript-message--assistant">
            <div className="transcript-message__text">
              <ThreadMarkdown desktopApi={desktopApi} text={wideArabicTableMarkdown} />
            </div>
          </div>
        </section>

        <section data-section="multi-script-table">
          <div className="transcript-message transcript-message--assistant">
            <div className="transcript-message__text">
              <ThreadMarkdown desktopApi={desktopApi} text={multiScriptTableMarkdown} />
            </div>
          </div>
        </section>

        <section data-section="composer">
          <ComposerTiptapInput
            id="rtl-composer"
            label="Reply"
            markdownConversion={true}
            onChange={() => undefined}
            placeholder="Ask anything"
            skillTokens={[]}
            value={composerInitialValue}
          />
        </section>

        <section data-section="composer-mentions">
          <ComposerTiptapInput
            editorDocument={composerMentionDocument}
            id="rtl-composer-mentions"
            label="Reply with mentions"
            markdownConversion={true}
            onChange={() => undefined}
            placeholder="Ask anything"
            skillTokens={composerMentionTokens}
            value={composerMentionValue}
          />
        </section>
        <DataTooltipLayer />
      </div>,
    );
  });
}

const rtlFixture = {
  render: renderFixture,
};

Object.assign(window, { rtlFixture });
renderFixture("dark");

declare global {
  interface Window {
    rtlFixture: typeof rtlFixture;
  }
}

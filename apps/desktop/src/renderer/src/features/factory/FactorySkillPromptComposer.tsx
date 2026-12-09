import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { FactoryProjectSkill } from "@pwragent/shared/factory-workflow";
import { formatFactoryBackendName } from "@pwragent/shared/factory-projection";
import { buildSkillMentionMarkdown, parseSkillMentionParts } from "../../lib/skill-mentions";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useDismissOnOutsidePointer } from "../../lib/useDismissOnOutsidePointer";

const HARNESS_SHORT_LABELS: Record<string, string> = {
  codex: "Cx",
  claude: "Cl",
  "acp:antigravity": "Ag",
  "acp:gemini": "Gm",
  "acp:grok": "Gk",
  "acp:kimi": "Km",
};

function harnessShortCode(harness: string): string {
  return HARNESS_SHORT_LABELS[harness] ?? (formatFactoryBackendName(harness) ?? harness).slice(0, 2);
}

function harnessDisplayName(harness: string): string {
  return formatFactoryBackendName(harness) ?? harness;
}

export interface SkillTriggerMatch {
  start: number;
  end: number;
  query: string;
}

export function findFactorySkillTrigger(text: string, cursor: number): SkillTriggerMatch | undefined {
  if (cursor < 0 || cursor > text.length) return undefined;
  const before = text.slice(0, cursor);
  const match = /(?:^|[\s(])\$([A-Za-z0-9:_-]*)$/.exec(before);
  if (!match) return undefined;
  const query = match[1] ?? "";
  const dollarIndex = cursor - query.length - 1;
  return {
    start: dollarIndex,
    end: cursor,
    query,
  };
}

function rankSkill(skill: FactoryProjectSkill, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return skill.origin === "repo" ? 0 : 1;
  const name = skill.name.toLowerCase();
  if (name.startsWith(q)) return 0;
  if (name.split(/[-_:]/).some((part) => part.startsWith(q))) return 1;
  if (name.includes(q)) return 2;
  if (skill.description?.toLowerCase().includes(q)) return 3;
  return -1;
}

export function filterFactoryProjectSkills(
  skills: readonly FactoryProjectSkill[],
  query: string,
): FactoryProjectSkill[] {
  const originOrder = { repo: 0, user: 1, builtin: 2 } as const;
  return skills
    .map((skill) => ({ skill, rank: rankSkill(skill, query) }))
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      const originDiff = originOrder[a.skill.origin] - originOrder[b.skill.origin];
      if (originDiff !== 0) return originDiff;
      return a.skill.name.localeCompare(b.skill.name);
    })
    .map((entry) => entry.skill);
}

export function summarizePromptSkillCoverage(
  text: string,
  skills: readonly FactoryProjectSkill[],
  configuredHarnesses: readonly string[],
): {
  mentionedCount: number;
  warnings: string[];
  summary: string;
} {
  const parts = parseSkillMentionParts(text);
  const byName = new Map(skills.map((skill) => [skill.name.toLowerCase(), skill]));
  const seen = new Set<string>();
  const warnings: string[] = [];

  for (const part of parts) {
    if (part.type !== "skill") continue;
    const key = part.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const skill = byName.get(key);
    if (!skill) {
      warnings.push(`$${part.name} not found in this project`);
    } else if (skill.missingHarnesses.length > 0) {
      const missing = skill.missingHarnesses.map(harnessDisplayName).join(", ");
      warnings.push(`${missing} lacks $${skill.name}`);
    }
  }

  const mentionedCount = seen.size;
  if (mentionedCount === 0) {
    return { mentionedCount: 0, warnings: [], summary: "No skills referenced" };
  }
  if (warnings.length > 0) {
    return { mentionedCount, warnings, summary: warnings[0]! };
  }
  const suffix = configuredHarnesses.length > 1 ? "runs in every harness" : "ready";
  return {
    mentionedCount,
    warnings: [],
    summary: `${mentionedCount} ${mentionedCount === 1 ? "skill" : "skills"} · ${suffix}`,
  };
}

export function FactoryPromptInlinePreview(props: {
  text: string;
  skills: readonly FactoryProjectSkill[];
}) {
  const { text, skills } = props;
  const byName = useMemo(() => new Map(skills.map((skill) => [skill.name.toLowerCase(), skill])), [skills]);
  const parts = useMemo(() => parseSkillMentionParts(text), [text]);
  if (!text.trim()) {
    return <span className="factory-prompt-preview factory-prompt-preview--empty">No prompt text yet.</span>;
  }
  return (
    <span className="factory-prompt-preview">
      {parts.map((part, index) => {
        if (part.type === "text") {
          return <span key={index}>{part.text}</span>;
        }
        if (part.type === "directory") {
          return <span key={index}>{part.label}</span>;
        }
        const match = byName.get(part.name.toLowerCase());
        const status = !match ? "missing" : match.missingHarnesses.length > 0 ? "partial" : "ok";
        const title = !match
          ? `$${part.name} not found in configured harnesses`
          : match.missingHarnesses.length > 0
            ? `Not available in ${match.missingHarnesses.map(harnessDisplayName).join(", ")}`
            : (match.path ?? `$${match.name}`);
        return (
          <span
            key={index}
            className="factory-skill-chip"
            data-status={status}
            title={title}
          >
            ${part.name}
          </span>
        );
      })}
    </span>
  );
}

function HighlightMatch({ name, query }: { name: string; query: string }) {
  const q = query.trim().toLowerCase();
  if (!q) return <>${name}</>;
  const idx = name.toLowerCase().indexOf(q);
  if (idx < 0) return <>${name}</>;
  return (
    <>
      ${name.slice(0, idx)}
      <span className="factory-skill-pop__match">{name.slice(idx, idx + q.length)}</span>
      {name.slice(idx + q.length)}
    </>
  );
}

export function FactorySkillPromptComposer(props: {
  value: string;
  onChange: (next: string) => void;
  onBlur?: () => void;
  skills: readonly FactoryProjectSkill[];
  configuredHarnesses: readonly string[];
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  id?: string;
}) {
  const {
    value,
    onChange,
    onBlur,
    skills,
    configuredHarnesses,
    disabled,
    placeholder = "Write instructions… type $ to insert a project skill",
    ariaLabel = "Workflow prompt",
    id,
  } = props;
  const listboxId = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState(value.length);
  const [dismissedKey, setDismissedKey] = useState<string | undefined>(undefined);
  const [activeIndex, setActiveIndex] = useState(0);
  const [popoverRect, setPopoverRect] = useState<{ top: number; left: number; above: boolean } | undefined>(undefined);

  const trigger = useMemo(() => findFactorySkillTrigger(value, cursor), [value, cursor]);
  const triggerKey = trigger ? `${trigger.start}:${trigger.query}` : undefined;
  const popoverOpen = Boolean(!disabled && trigger && triggerKey !== dismissedKey);

  const candidates = useMemo(
    () => (trigger ? filterFactoryProjectSkills(skills, trigger.query) : []),
    [skills, trigger],
  );
  const clampedActiveIndex = candidates.length > 0 ? Math.min(activeIndex, candidates.length - 1) : 0;

  useEffect(() => {
    setActiveIndex(0);
  }, [trigger?.query]);

  const updatePopoverPosition = useCallback(() => {
    const el = textareaRef.current;
    if (!el || !popoverOpen) return;
    const rect = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const above = spaceBelow < 260 && rect.top > spaceBelow;
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - 412));
    setPopoverRect({
      top: above ? rect.top - 6 : rect.bottom + 6,
      left,
      above,
    });
  }, [popoverOpen]);

  useEffect(() => {
    if (!popoverOpen) return;
    updatePopoverPosition();
    window.addEventListener("resize", updatePopoverPosition);
    window.addEventListener("scroll", updatePopoverPosition, true);
    return () => {
      window.removeEventListener("resize", updatePopoverPosition);
      window.removeEventListener("scroll", updatePopoverPosition, true);
    };
  }, [popoverOpen, updatePopoverPosition]);

  const dismissPopover = useCallback(() => {
    if (triggerKey) setDismissedKey(triggerKey);
  }, [triggerKey]);

  useDismissableLayer({
    open: popoverOpen,
    onDismiss: dismissPopover,
    surfaceRef: popoverRef,
    triggerRef: textareaRef,
  });
  useDismissOnOutsidePointer(popoverOpen, popoverRef, dismissPopover, textareaRef);

  const insertSkill = useCallback((skill: FactoryProjectSkill) => {
    if (!trigger) return;
    const token = buildSkillMentionMarkdown({ name: skill.name, path: skill.path });
    const nextValue = `${value.slice(0, trigger.start)}${token} ${value.slice(trigger.end)}`;
    const nextCursor = trigger.start + token.length + 1;
    onChange(nextValue);
    setCursor(nextCursor);
    setDismissedKey(undefined);
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCursor, nextCursor);
    });
  }, [onChange, trigger, value]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!popoverOpen) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (candidates.length > 0) setActiveIndex((prev) => (prev + 1) % candidates.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (candidates.length > 0) setActiveIndex((prev) => (prev - 1 + candidates.length) % candidates.length);
      return;
    }
    if ((event.key === "Enter" || event.key === "Tab") && candidates.length > 0) {
      event.preventDefault();
      const chosen = candidates[clampedActiveIndex];
      if (chosen) insertSkill(chosen);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (triggerKey) setDismissedKey(triggerKey);
    }
  };

  const coverage = useMemo(
    () => summarizePromptSkillCoverage(value, skills, configuredHarnesses),
    [value, skills, configuredHarnesses],
  );
  const activeOptionId = popoverOpen && candidates.length > 0
    ? `${listboxId}-option-${clampedActiveIndex}`
    : undefined;

  const harnessHeader = configuredHarnesses.length > 0
    ? `${configuredHarnesses.map(harnessDisplayName).join(", ")} + repo`
    : "repo";

  const popover = popoverOpen && popoverRect
    ? createPortal(
      <div
        ref={popoverRef}
        className="factory-skill-pop"
        data-above={popoverRect.above ? "true" : "false"}
        style={{
          top: `${popoverRect.top}px`,
          left: `${popoverRect.left}px`,
        }}
      >
        <div className="factory-skill-pop__head">
          <span>
            Skills{trigger?.query ? ` · matching "${trigger.query}"` : ""} · {candidates.length} from {harnessHeader}
          </span>
        </div>
        {candidates.length > 0 ? (
          <ul
            id={listboxId}
            role="listbox"
            aria-label="Project skills"
            className="factory-skill-pop__list"
          >
            {candidates.map((skill, index) => {
              const selected = index === clampedActiveIndex;
              const originLabel = skill.origin === "repo" ? "REPO" : skill.origin === "user" ? "USER" : "BUILT-IN";
              return (
                <li
                  key={skill.name}
                  id={`${listboxId}-option-${index}`}
                  role="option"
                  aria-selected={selected}
                  className="factory-skill-pop__row"
                  data-selected={selected ? "true" : "false"}
                  onMouseEnter={() => setActiveIndex(index)}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    insertSkill(skill);
                  }}
                >
                  <div className="factory-skill-pop__row-main">
                    <span className="factory-skill-pop__name factory-mono">
                      <HighlightMatch name={skill.name} query={trigger?.query ?? ""} />
                    </span>
                    <span className="factory-skill-pop__origin" title={skill.path ?? skill.name}>
                      {originLabel}{skill.sources > 1 ? ` ×${skill.sources}` : ""}
                    </span>
                  </div>
                  <div className="factory-skill-pop__harnesses">
                    {configuredHarnesses.map((harness) => {
                      const available = skill.harnesses.includes(harness);
                      return (
                        <span
                          key={harness}
                          className="factory-skill-pop__harness"
                          data-available={available ? "true" : "false"}
                          title={available ? `Available in ${harnessDisplayName(harness)}` : `Not in ${harnessDisplayName(harness)}`}
                        >
                          {harnessShortCode(harness)}
                        </span>
                      );
                    })}
                  </div>
                  {skill.description ? (
                    <div className="factory-skill-pop__desc">{skill.description}</div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="factory-skill-pop__empty" role="status">
            No skill matches &quot;{trigger?.query ?? ""}&quot;. Keep typing to leave it as text.
          </div>
        )}
        <div className="factory-skill-pop__foot">
          ↑↓ move · ↵/Tab insert · Esc close
        </div>
      </div>,
      document.body,
    )
    : null;

  return (
    <div className="factory-prompt-composer" data-testid="factory-prompt-composer">
      <textarea
        ref={textareaRef}
        id={id}
        role="combobox"
        className="factory-prompt-composer__input"
        rows={3}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        aria-label={ariaLabel}
        aria-autocomplete="list"
        aria-expanded={popoverOpen}
        aria-controls={popoverOpen ? listboxId : undefined}
        aria-activedescendant={activeOptionId}
        onChange={(event) => {
          onChange(event.target.value);
          setCursor(event.target.selectionStart ?? event.target.value.length);
          setDismissedKey(undefined);
        }}
        onClick={(event) => setCursor(event.currentTarget.selectionStart ?? value.length)}
        onKeyUp={(event) => setCursor(event.currentTarget.selectionStart ?? value.length)}
        onBlur={() => onBlur?.()}
        onKeyDown={handleKeyDown}
      />
      {value.trim() ? (
        <div className="factory-prompt-composer__preview">
          <FactoryPromptInlinePreview text={value} skills={skills} />
        </div>
      ) : null}
      <div className="factory-prompt-composer__meta" data-warn={coverage.warnings.length > 0 ? "true" : "false"}>
        <span>Type <code>$</code> for skills</span>
        <span>{coverage.summary}</span>
      </div>
      {popover}
    </div>
  );
}

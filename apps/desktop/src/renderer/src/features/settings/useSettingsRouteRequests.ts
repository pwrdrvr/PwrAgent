import { useCallback, useRef, useState } from "react";
import type { SettingsSection } from "./settings-nav";
import { createSettingsResumeMemory } from "./settings-resume";
import type { SettingsOpenRequest, SettingsSearchTarget } from "./settings-search";

/**
 * Where Settings opens, for the shell that mounts it: the section and sub
 * screen it opens at, and what the jump palette asked it to do on arrival.
 * Each open writes all three together, so a deep link never carries an
 * earlier link's sub screen into another section, and a later visit never
 * replays an earlier reveal or query. An open with no section resumes where
 * the operator left Settings in this window (`settings-resume.ts`).
 */
export function useSettingsRouteRequests(showSettings: () => void) {
  // Initial section for SettingsScreen — non-undefined when navigation
  // came from a deep-link to a specific section. The Messaging Activity
  // surface is its own dedicated BrowserWindow, NOT a settings section, so
  // it never appears through this slot.
  const [initialSection, setInitialSection] = useState<SettingsSection>();
  // Sub-screen within `initialSection` (a provider registry id under
  // "models", a platform kind under "messaging").
  const [initialSubsection, setInitialSubsection] = useState<string>();
  const [openRequest, setOpenRequest] = useState<SettingsOpenRequest>();
  const requestIdRef = useRef(0);
  // Outlives the screen, which unmounts on close.
  const [resumeMemory] = useState(createSettingsResumeMemory);

  const openSettingsSection = useCallback(
    (section: SettingsSection | undefined, subsection?: string) => {
      setInitialSection(section);
      setInitialSubsection(section ? subsection : undefined);
      setOpenRequest(undefined);
      showSettings();
    },
    [showSettings],
  );
  // A Settings result from the palette: its route, and the setting to bring
  // into view once it renders. A fresh request id means choosing the same
  // result again reveals it again.
  const openSettingsTarget = useCallback((target: SettingsSearchTarget) => {
    requestIdRef.current += 1;
    setInitialSection(target.section);
    setInitialSubsection(target.sub);
    setOpenRequest({
      id: requestIdRef.current,
      ...(target.reveal ? { reveal: target.reveal } : {}),
    });
    showSettings();
  }, [showSettings]);
  // The palette's "Show all Settings matches": Settings search, with the query.
  const openSettingsSearch = useCallback((query: string) => {
    requestIdRef.current += 1;
    setInitialSection(undefined);
    setInitialSubsection(undefined);
    setOpenRequest({ id: requestIdRef.current, query });
    showSettings();
  }, [showSettings]);

  return {
    initialSection,
    initialSubsection,
    openRequest,
    openSettingsSection,
    openSettingsTarget,
    openSettingsSearch,
    resumeMemory,
  };
}

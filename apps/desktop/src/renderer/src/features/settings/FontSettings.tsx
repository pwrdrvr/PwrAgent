import { useEffect, useMemo, useState } from "react";
import type { DesktopFontWeight } from "@pwragent/shared/contracts/settings";
import { Select, type SelectOption } from "../../components/Select";
import {
  canListInstalledFonts,
  installedFontFamilies,
} from "../../lib/local-fonts";
import type {
  AppearanceController,
  TextSizePreference,
} from "../../lib/useAppearance";
import {
  SegmentedControl,
  SettingsField,
} from "./SettingsLayout";

/* One notch scale serves every text-size axis (sidebar titles, transcript
   body, editor text, interface menus). */
const TEXT_SIZE_OPTIONS: Array<{
  label: string;
  value: TextSizePreference;
}> = [
  { label: "XS", value: "xs" },
  { label: "S", value: "sm" },
  { label: "M", value: "md" },
  { label: "L", value: "lg" },
  { label: "XL", value: "xl" },
];

/* One field per text-size axis — a shared control so a radiogroup fix
   (keyboard handling, aria, styling) lands once for every axis. */
function TextSizeField(props: {
  label: string;
  sub: string;
  value: TextSizePreference;
  onChange: (value: TextSizePreference) => void;
}) {
  return (
    <SettingsField
      layout="trailing"
      label={props.label}
      sub={props.sub}
      control={
        // No pending tracker: the appearance controller applies the axis
        // optimistically, so the surface resizes on the click and the
        // persist is fire-and-forget behind it.
        <SegmentedControl
          label={props.label}
          options={TEXT_SIZE_OPTIONS}
          value={props.value}
          onChange={props.onChange}
        />
      }
    />
  );
}

const WEIGHT_OPTIONS: Array<{ label: string; value: DesktopFontWeight }> = [
  { label: "Regular", value: "regular" },
  { label: "Bold", value: "bold" },
];

const FONT_PICKER_CLASS = "settings-select settings-select--chip";
const DEFAULT_GROUP = "PwrAgent";
const INSTALLED_GROUP = "Installed on this computer";
const MISSING_GROUP = "Not installed";

export type InstalledFonts =
  | { status: "loading" }
  | { status: "ready"; families: readonly string[] }
  | { status: "unavailable" };

/** The installed families, read once per window and shared with the
 *  terminal's Nerd Font lookup. A runtime without the API says so on the
 *  first render rather than showing a list that will never load. */
function useInstalledFonts(): InstalledFonts {
  const [state, setState] = useState<InstalledFonts>(() =>
    canListInstalledFonts() ? { status: "loading" } : { status: "unavailable" },
  );
  const asks = state.status === "loading";
  useEffect(() => {
    if (!asks) return;
    let live = true;
    void installedFontFamilies().then((families) => {
      if (!live) return;
      setState(
        families && families.length > 0
          ? { status: "ready", families }
          : { status: "unavailable" },
      );
    });
    return () => {
      live = false;
    };
  }, [asks]);
  return state;
}

/**
 * A font picker's list: the default first, then every installed family. A
 * saved family missing from a list that was read (uninstalled since it was
 * picked) stays listed, so the field still names what the config holds and
 * says why the default is drawing instead.
 */
export function fontFamilyOptions(input: {
  defaultOption: SelectOption<string>;
  installed: InstalledFonts;
  current: string;
}): SelectOption<string>[] {
  const options: SelectOption<string>[] = [
    { ...input.defaultOption, value: "", group: DEFAULT_GROUP },
  ];
  const families =
    input.installed.status === "ready" ? input.installed.families : [];
  if (input.current && !families.includes(input.current)) {
    options.push(
      input.installed.status === "ready"
        ? {
          value: input.current,
          label: input.current,
          group: MISSING_GROUP,
          description: "The default draws until this font is installed",
        }
        : { value: input.current, label: input.current, group: INSTALLED_GROUP },
    );
  }
  for (const family of families) {
    options.push({ value: family, label: family, group: INSTALLED_GROUP });
  }
  return options;
}

function installedFontsHelp(installed: InstalledFonts): string | undefined {
  switch (installed.status) {
    case "loading":
      return "Listing the fonts installed on this computer…";
    case "unavailable":
      return "This computer's fonts could not be listed, so only the default is offered.";
    case "ready":
      return undefined;
  }
}

/**
 * The Fonts group of Settings → General → Appearance: a family and weight
 * for the interface and for the editor, from the fonts installed on this
 * machine. Their sizes are in the Text size group beside it. Every change
 * applies to the open windows on the click; the controller persists only the
 * field that moved.
 */
export function FontFields(props: { appearanceController: AppearanceController }) {
  const controller = props.appearanceController;
  const fonts = controller.appearance.fonts;
  const installed = useInstalledFonts();
  const listHelp = installedFontsHelp(installed);

  const interfaceOptions = useMemo(
    () => fontFamilyOptions({
      defaultOption: {
        value: "",
        label: "Geist Sans",
        description: "PwrAgent default",
      },
      installed,
      current: fonts.interfaceFamily,
    }),
    [installed, fonts.interfaceFamily],
  );
  const editorOptions = useMemo(
    () => fontFamilyOptions({
      defaultOption: {
        value: "",
        label: "Same as interface",
        description: fonts.interfaceFamily || "Geist Sans",
      },
      installed,
      current: fonts.editorFamily,
    }),
    [installed, fonts.editorFamily, fonts.interfaceFamily],
  );

  return (
    <>
      <SettingsField
        label="Interface font"
        searchKeywords={["typeface", "font family"]}
        sub="Menus, the sidebar, Settings and transcript text. Code, paths and the terminal keep the monospace font."
        help={listHelp}
        control={
          <Select
            aria-label="Interface font"
            className={FONT_PICKER_CLASS}
            options={interfaceOptions}
            value={fonts.interfaceFamily}
            onChange={(value) => {
              controller.setFonts({ interfaceFamily: value });
            }}
          />
        }
      />
      <SettingsField
        label="Interface weight"
        searchKeywords={["bold"]}
        sub="Bold draws regular interface text heavier. Titles and labels keep their own weight, so they still stand out."
        control={
          // No pending tracker: the window redraws on the click.
          <SegmentedControl
            label="Interface weight"
            options={WEIGHT_OPTIONS}
            value={fonts.interfaceWeight}
            onChange={(value) => {
              controller.setFonts({ interfaceWeight: value });
            }}
          />
        }
      />
      <SettingsField
        label="Editor font"
        searchKeywords={["typeface", "font family", "composer"]}
        sub="The reply box and the Star Map's compact composer, where you write to a thread."
        help={listHelp}
        control={
          <Select
            aria-label="Editor font"
            className={FONT_PICKER_CLASS}
            options={editorOptions}
            value={fonts.editorFamily}
            onChange={(value) => {
              controller.setFonts({ editorFamily: value });
            }}
          />
        }
      />
      <SettingsField
        label="Editor weight"
        searchKeywords={["bold", "composer"]}
        sub="Bold draws the text you type heavier. Bold markdown still reads heavier than its line."
        control={
          <SegmentedControl
            label="Editor weight"
            options={WEIGHT_OPTIONS}
            value={fonts.editorWeight}
            onChange={(value) => {
              controller.setFonts({ editorWeight: value });
            }}
          />
        }
      />
    </>
  );
}

/**
 * The Text size group of Settings → General → Appearance: every text-size
 * axis side by side, each scaling only its own surface, and a sample of the
 * editor under its own size.
 */
export function TextSizeFields(props: { appearanceController: AppearanceController }) {
  const controller = props.appearanceController;
  const appearance = controller.appearance;
  const fonts = appearance.fonts;
  return (
    <>
      <TextSizeField
        label="Sidebar text size"
        sub="Scales the thread and directory titles in the left sidebar. M is the tuned default; each notch moves the titles one pixel."
        value={appearance.sidebarTextSize}
        onChange={(value) => {
          controller.setSidebarTextSize(value);
        }}
      />
      <TextSizeField
        label="Transcript text size"
        sub="Scales body text in the thread transcript — messages, plans, reviews, and prompts. M is the tuned default; each notch moves the text one pixel."
        value={appearance.transcriptTextSize}
        onChange={(value) => {
          controller.setTranscriptTextSize(value);
        }}
      />
      <TextSizeField
        label="Menu text size"
        sub="Menus, select lists, context menus and popovers. M is the tuned default; each notch moves their text one pixel."
        value={fonts.interfaceTextSize}
        onChange={(value) => {
          controller.setFonts({ interfaceTextSize: value });
        }}
      />
      <TextSizeField
        label="Editor text size"
        sub="The reply box. M is the tuned default; each notch moves the text one pixel. The compact composer stays two pixels smaller."
        value={fonts.editorTextSize}
        onChange={(value) => {
          controller.setFonts({ editorTextSize: value });
        }}
      />
      {/* The editor is not on screen in Settings, so this sample reads the
          same tokens the composer does and shows each choice as it lands. */}
      <figure className="font-preview">
        <figcaption className="font-preview__caption">Editor preview</figcaption>
        <p className="font-preview__sample">
          Rename the retry helper, then <strong>open a pull request</strong>{" "}
          once <code>pnpm test</code> passes.
        </p>
      </figure>
    </>
  );
}

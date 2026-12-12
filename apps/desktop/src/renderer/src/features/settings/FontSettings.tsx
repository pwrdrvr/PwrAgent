import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import type { DesktopFontWeight } from "@pwragent/shared/contracts/settings";
import { Select, type SelectOption } from "../../components/Select";
import { cssFontFamilyString } from "../../lib/appearance";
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
  SettingsGroupLabel,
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
/* A saved family while the installed list is loading or cannot be read:
   whether it is installed is not known, so it is not filed under either. */
const SAVED_GROUP = "Saved";

export type InstalledFonts =
  | { status: "loading" }
  | { status: "ready"; families: readonly string[] }
  | { status: "unavailable" };

/** The installed families, read once per window and shared by every font
 *  picker. A runtime without the API says so on the first render rather
 *  than showing a list that will never load. */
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
 * An "Ag" drawn in one family, beside its name in a font picker. The name
 * itself stays in the interface font, so a symbol font's row still says
 * what it is.
 *
 * The family is applied only once the sample nears the visible part of the
 * list. Resolving a family is the cost: with 197 families installed, giving
 * every row its face added 249ms of layout to opening the list (86ms warm),
 * against about 6ms for the dozen rows on screen. A sample out of view
 * draws in the interface font, which nobody sees.
 */
export function FontSample(props: { family: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (near) return;
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    // The viewport root still clips through the listbox's own scroller, so
    // rows scrolled out of the list do not count as near.
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true);
    }, { rootMargin: "96px 0px" });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [near]);
  const style = near
    ? ({ "--font-sample-family": props.family } as CSSProperties)
    : undefined;
  return (
    <span
      ref={ref}
      className="font-sample"
      data-font-sample-applied={near ? "" : undefined}
      style={style}
    >
      Ag
    </span>
  );
}

function installedSample(family: string) {
  const css = cssFontFamilyString(family);
  return css ? <FontSample family={css} /> : undefined;
}

const asciiLower = (value: string) =>
  value.replace(/[A-Z]/g, (char) => char.toLowerCase());

/**
 * The listed family a saved name draws, matched the way CSS matches a
 * font-family name: ASCII case-insensitively, and nothing looser (a
 * different space is a different name). The exact spelling wins when the
 * list holds several. `undefined` when the list was not read, or when
 * nothing on it matches.
 */
export function installedFamilyFor(
  installed: InstalledFonts,
  family: string,
): string | undefined {
  if (installed.status !== "ready" || family === "") return undefined;
  if (installed.families.includes(family)) return family;
  const folded = asciiLower(family);
  return installed.families.find((listed) => asciiLower(listed) === folded);
}

/**
 * A font picker's list: the default first, then every installed family,
 * each with a sample of its face. A saved family missing from a list that
 * was read (uninstalled since it was picked) stays listed, so the field
 * still names what the config holds and says why the default is drawing
 * instead; it has no face to sample.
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
  // A saved name in another case draws the listed family, so that row
  // holds the saved value and shows as chosen.
  const match = installedFamilyFor(input.installed, input.current);
  if (input.current && !match) {
    options.push(
      input.installed.status === "ready"
        ? {
          value: input.current,
          label: input.current,
          group: MISSING_GROUP,
          description: "The default draws until this font is installed",
          // No face to sample; the dash holds the column so names align.
          leading: <span className="font-sample font-sample--missing">–</span>,
        }
        : {
          value: input.current,
          label: input.current,
          group: SAVED_GROUP,
          leading: installedSample(input.current),
        },
    );
  }
  for (const family of families) {
    options.push({
      value: family === match ? input.current : family,
      label: family,
      group: INSTALLED_GROUP,
      leading: installedSample(family),
    });
  }
  return options;
}

const DEFAULT_FAMILY = "Geist Sans";

function installedFontsHelp(
  installed: InstalledFonts,
  family: string,
): string | undefined {
  switch (installed.status) {
    case "loading":
      return "Listing the fonts installed on this computer…";
    case "unavailable":
      return family
        ? "This computer's fonts could not be listed, so only the default and the saved font are offered."
        : "This computer's fonts could not be listed, so only the default is offered.";
    case "ready":
      return undefined;
  }
}

/** Whether a saved family is known to be missing: the list was read and it
 *  is not on it. While the list loads or cannot be read, nothing is known. */
function isMissing(installed: InstalledFonts, family: string): boolean {
  return (
    family !== ""
    && installed.status === "ready"
    && installedFamilyFor(installed, family) === undefined
  );
}

/**
 * The note under a font picker: why the list is short, or, when the saved
 * family is not installed, which font draws in its place. The closed picker
 * still names the saved family, so without this note nothing on screen says
 * the default is drawing instead.
 */
function fontFieldHelp(input: {
  installed: InstalledFonts;
  family: string;
  fallback: string;
}): string | undefined {
  const listHelp = installedFontsHelp(input.installed, input.family);
  if (listHelp) return listHelp;
  if (isMissing(input.installed, input.family)) {
    return `${input.family} isn't installed on this computer, so ${input.fallback} draws instead.`;
  }
  return undefined;
}

/**
 * The Interface group of Settings → General → Appearance: the family and
 * weight of the interface font, then each interface surface's text size,
 * each scaling only its own surface. Every change applies to the open
 * windows on the click; the controller persists only the field that moved.
 */
export function InterfaceTypeFields(props: {
  appearanceController: AppearanceController;
  installed: InstalledFonts;
}) {
  const controller = props.appearanceController;
  const appearance = controller.appearance;
  const fonts = appearance.fonts;
  const installed = props.installed;

  const options = useMemo(
    () => fontFamilyOptions({
      defaultOption: {
        value: "",
        label: DEFAULT_FAMILY,
        description: "PwrAgent default",
        // Named outright: `--font-sans` is the picked family once one is.
        leading: <FontSample family={`"${DEFAULT_FAMILY}"`} />,
      },
      installed,
      current: fonts.interfaceFamily,
    }),
    [installed, fonts.interfaceFamily],
  );

  return (
    <>
      <SettingsField
        layout="trailing"
        label="Interface font"
        searchKeywords={["typeface", "font family"]}
        sub="Menus, the sidebar, Settings and transcript text. Code, paths and the terminal keep the monospace font."
        help={fontFieldHelp({
          installed,
          family: fonts.interfaceFamily,
          fallback: DEFAULT_FAMILY,
        })}
        control={
          <Select
            aria-label="Interface font"
            className={FONT_PICKER_CLASS}
            options={options}
            value={fonts.interfaceFamily}
            onChange={(value) => {
              controller.setFonts({ interfaceFamily: value });
            }}
          />
        }
      />
      <SettingsField
        layout="trailing"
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
    </>
  );
}

/**
 * The Editor group of Settings → General → Appearance: the family, weight
 * and size of the text you write to a thread, with a sample under all three
 * so each choice shows as it lands.
 */
export function EditorTypeFields(props: {
  appearanceController: AppearanceController;
  installed: InstalledFonts;
}) {
  const controller = props.appearanceController;
  const fonts = controller.appearance.fonts;
  const installed = props.installed;
  // What the editor draws when it follows the interface: the interface
  // family, unless that one is missing too.
  const interfaceDraws = fonts.interfaceFamily
    && !isMissing(installed, fonts.interfaceFamily)
    ? fonts.interfaceFamily
    : DEFAULT_FAMILY;

  const options = useMemo(
    () => fontFamilyOptions({
      defaultOption: {
        value: "",
        label: "Same as interface",
        description: interfaceDraws,
        leading: <FontSample family="var(--font-sans)" />,
      },
      installed,
      current: fonts.editorFamily,
    }),
    [installed, fonts.editorFamily, interfaceDraws],
  );

  return (
    <>
      <SettingsField
        layout="trailing"
        label="Editor font"
        searchKeywords={["typeface", "font family", "composer"]}
        sub="The reply box and the Star Map's compact composer, where you write to a thread."
        help={fontFieldHelp({
          installed,
          family: fonts.editorFamily,
          fallback: interfaceDraws,
        })}
        control={
          <Select
            aria-label="Editor font"
            className={FONT_PICKER_CLASS}
            options={options}
            value={fonts.editorFamily}
            onChange={(value) => {
              controller.setFonts({ editorFamily: value });
            }}
          />
        }
      />
      <SettingsField
        layout="trailing"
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

/**
 * The Interface and Editor groups of Settings → General → Appearance, from
 * one read of the installed fonts. PwrAgent ships no extra fonts: the pickers
 * offer what is installed on this machine.
 */
export function TypeSettingsGroups(props: {
  appearanceController: AppearanceController;
}) {
  const installed = useInstalledFonts();
  return (
    <>
      <SettingsGroupLabel>Interface</SettingsGroupLabel>
      <InterfaceTypeFields
        appearanceController={props.appearanceController}
        installed={installed}
      />
      <SettingsGroupLabel>Editor</SettingsGroupLabel>
      <EditorTypeFields
        appearanceController={props.appearanceController}
        installed={installed}
      />
    </>
  );
}

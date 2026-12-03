import type { AppServerThreadImagePart } from "@pwragent/shared/contracts/normalized-app-server";

export type Placement = "paragraph" | "table" | "list" | "link" | "code";

export const PLACED: ReadonlySet<Placement> = new Set(["paragraph", "table", "list"]);

export function imagePath(index: number): string {
  return `/work/.local/shot-${index}.png`;
}

export function materializedPart(index: number): AppServerThreadImagePart {
  return {
    type: "image",
    url: `pwragent-image://file/shot-${index}`,
    sourceUrl: `file://${imagePath(index)}`,
    alt: `shot-${index}`,
  };
}

export const TOOL_IMAGE: AppServerThreadImagePart = {
  type: "image",
  url: "pwragent-image://file/tool-capture",
  alt: "tool-capture",
};

export function markdownFor(placements: readonly Placement[]): string {
  const blocks = placements.map((placement, index) => {
    const image = `![shot-${index}](${imagePath(index)})`;
    switch (placement) {
      case "paragraph":
        return `Here is shot ${index}:\n\n${image}`;
      case "table":
        return `| Shot | Note |\n|---|---|\n| ${image} | number ${index} |`;
      case "list":
        return `- first\n- ${image}`;
      case "link":
        return `See [shot ${index}](${imagePath(index)}).`;
      case "code":
        return `\`${image}\``;
    }
  });
  return blocks.join("\n\n");
}

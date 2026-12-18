const projectRuleBytes = 256;
export function projectInstructionFile(scope: "root" | "child") {
  const prose = "Keep this example record in its assigned project directory. ";
  return Array.from({ length: 80 }, (_, index) => {
    const label = `Fixture ${scope} rule ${String(index).padStart(3, "0")}. `;
    return (label + prose.repeat(5)).slice(0, projectRuleBytes - 2) + (index === 79 ? ".." : ".\n");
  }).join("");
}

// Read the text payloads of Responses, Messages, and Gemini in block order.
// Block metadata and tool declarations do not contribute instruction bytes.
export function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(contentText).join("");
  if (value && typeof value === "object") {
    if ("text" in value) return contentText(value.text);
    if ("content" in value) return contentText(value.content);
    if ("parts" in value) return contentText(value.parts);
  }
  return "";
}

export function deliveredProjectRules(content: string, files: { root: string; child: string }) {
  const delivered = { root: "", child: "" };
  for (const match of content.matchAll(/Fixture (root|child) rule (\d{3})\./g)) {
    const scope = match[1] as keyof typeof files;
    const offset = Number(match[2]) * projectRuleBytes;
    const rule = files[scope].slice(offset, offset + projectRuleBytes);
    if (!rule.startsWith(match[0])) throw new Error(`Unexpected fixture label: ${match[0]}`);
    let length = match[0].length;
    while (length < rule.length && content[match.index + length] === rule[length]) length++;
    delivered[scope] += rule.slice(0, length);
  }
  return delivered;
}

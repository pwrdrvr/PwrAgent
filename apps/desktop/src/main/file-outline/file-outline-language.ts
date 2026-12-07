import path from "node:path";

export function outlineLanguage(file: string): "typescript" | "python" | "go" | "rust" {
  const extension = path.extname(file).toLowerCase();
  if (/^\.(?:[cm]?[jt]s|[jt]sx)$/.test(extension)) return "typescript";
  if (extension === ".py" || extension === ".pyi") return "python";
  if (extension === ".go") return "go";
  if (extension === ".rs") return "rust";
  throw new Error("Expected a JavaScript, TypeScript, Python, Go, or Rust source file.");
}

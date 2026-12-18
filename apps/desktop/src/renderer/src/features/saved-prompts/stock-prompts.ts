import { factoryPrompts } from "@pwragent/shared/factory-prompts";
import type { PromptVariable } from "@pwragent/shared/prompt-template";
import type { SavedPrompt } from "@pwragent/shared/saved-prompts";

/** A prompt the Forge workflows ship with. */
export type StockPrompt = {
  name: string;
  description: string;
  body: string;
  variables: PromptVariable[];
};

export type StockPromptRow = {
  stock: StockPrompt;
  /** Your prompt that replaces it in stock automation, if you have one. */
  override?: SavedPrompt;
};

export const stockPrompts: readonly StockPrompt[] = factoryPrompts.map((prompt) => ({
  name: prompt.name,
  description: prompt.description,
  body: prompt.body,
  variables: prompt.variables.map((variable) => ({ ...variable })),
}));

const stockNames = new Set(stockPrompts.map((prompt) => prompt.name));

/**
 * Only a personal prompt offered in every project replaces a stock prompt.
 * A repository's same-named file, or one of yours kept to one project, does
 * not: a checkout cannot change the instructions stock automation runs.
 */
export function isStockOverride(prompt: SavedPrompt): boolean {
  return prompt.source === "personal" && !prompt.projectPath && stockNames.has(prompt.name);
}

/** Every stock prompt, in shipped order, with your override when you have one. */
export function stockPromptRows(prompts: readonly SavedPrompt[]): StockPromptRow[] {
  return stockPrompts.map((stock) => {
    const override = prompts.find((prompt) => isStockOverride(prompt) && prompt.name === stock.name);
    return override ? { stock, override } : { stock };
  });
}

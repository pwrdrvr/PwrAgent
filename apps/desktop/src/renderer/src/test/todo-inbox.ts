import { fireEvent, screen } from "@testing-library/react";
import { chooseSelectOption } from "./select";

/** Opens the To-dos panel's All list in one of its orders. */
export function showAllTodos(order: "Newest first" | "Oldest first" | "By project"): void {
  fireEvent.click(screen.getByRole("tab", { name: /^All/ }));
  // An empty list has nothing to order.
  const trigger = screen.queryByRole("combobox", { name: "Order" });
  if (trigger) chooseSelectOption(trigger, order);
}

import { cleanup, fireEvent, render, screen } from "../../test/phase-probes";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkflowPreview } from "@pwragent/shared/workflow-setup";
import { SetupForm } from "./WorkflowForms";

afterEach(cleanup);

it("retains the operator draft when the owner returns a newer Agent revision", () => {
  const setup: WorkflowPreview = {
    scope: "agent", revision: 2, version: 1, history: [], valid: true, missing: [],
    schema: { size: { type: "integer", label: "Batch size", default: 1 } },
    values: { size: 2 }, effective: { size: 2 },
    availability: { schedule: false, scriptPins: false, turn_completed: false },
  };
  const save = vi.fn(async () => undefined);
  const { rerender } = render(<SetupForm setup={setup} save={save} busy={false} />);
  const control = screen.getByLabelText("Batch size") as HTMLInputElement;
  fireEvent.change(control, { target: { value: "0" } });
  const next = { ...setup, revision: 3, values: { size: 4 }, effective: { size: 4 } };
  rerender(<SetupForm setup={next} save={save} busy={false} />);
  expect(control.value).toBe("0");
  const submit = screen.getByRole("button", { name: "Save setup" });
  fireEvent.click(submit);
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Keep edits on revision 3" }));
  fireEvent.click(submit);
  expect(save).toHaveBeenCalledWith({ action: "patch", revision: 3, values: { size: 0 } });
});

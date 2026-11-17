import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { LeverageInput } from "@/components/leverage-input";

function setup(max: number | null, disabled = false) {
  const onSubmit = vi.fn();
  render(<LeverageInput max={max} disabled={disabled} onSubmit={onSubmit} testId="lev" />);
  const field = screen.getByTestId("lev-field") as HTMLInputElement;
  const apply = screen.getByTestId("lev-apply") as HTMLButtonElement;
  return { onSubmit, field, apply };
}

afterEach(cleanup);

describe("typed leverage", () => {
  it("sends a whole number inside the ceiling and clears the box", () => {
    const { onSubmit, field, apply } = setup(75);
    fireEvent.change(field, { target: { value: "7" } });
    fireEvent.click(apply);
    expect(onSubmit).toHaveBeenCalledWith(7);
    expect(field.value).toBe("");
  });

  it("refuses a value above the ceiling, a fraction and zero", () => {
    const { onSubmit, field, apply } = setup(20);
    for (const value of ["25", "2.5", "0"]) {
      fireEvent.change(field, { target: { value } });
      expect(apply.disabled).toBe(true);
      expect(screen.getByTestId("lev-hint")).toBeTruthy();
      fireEvent.submit(screen.getByTestId("lev"));
    }
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("sends nothing while disabled (busy or holding a position)", () => {
    const { onSubmit, field } = setup(100, true);
    expect(field.disabled).toBe(true);
    fireEvent.submit(screen.getByTestId("lev"));
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("a setting no step button shows", () => {
  it("is named beside the box", () => {
    render(<LeverageInput max={100} custom={7} onSubmit={vi.fn()} testId="lev" />);
    expect(screen.getByTestId("lev-current").textContent).toBe("현재 7x");
    cleanup();
    render(<LeverageInput max={100} custom={null} onSubmit={vi.fn()} testId="lev" />);
    expect(screen.queryByTestId("lev-current")).toBeNull();
  });
});

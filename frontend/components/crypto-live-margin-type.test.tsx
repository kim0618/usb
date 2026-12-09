import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { LiveLeveragePanel } from "@/components/crypto-live-terminal";

const account = (marginType: string, flat = true) => ({
  symbol: "BTCUSDT",
  symbol_config: { symbol: "BTCUSDT", margin_type: marginType, leverage: "5", max_notional: null,
                   is_auto_add_margin: false },
  position: { is_flat: flat, side: flat ? "FLAT" : "LONG" },
}) as never;

afterEach(cleanup);

describe("LIVE margin type switch", () => {
  it("marks the current mode and sends the other one", () => {
    const onMarginType = vi.fn();
    render(<LiveLeveragePanel account={account("CROSSED")} options={null} onSelect={() => {}}
      onMarginType={onMarginType} compact />);
    const cross = screen.getByTestId("live-margin-crossed");
    const isolated = screen.getByTestId("live-margin-isolated");
    expect(cross.getAttribute("aria-pressed")).toBe("true");
    expect(cross).not.toBeDisabled();
    fireEvent.click(isolated);
    expect(onMarginType).toHaveBeenCalledWith("ISOLATED");
  });

  it("is locked while a position is held", () => {
    const onMarginType = vi.fn();
    render(<LiveLeveragePanel account={account("CROSSED", false)} options={null} onSelect={() => {}}
      onMarginType={onMarginType} compact />);
    expect(screen.getByTestId("live-margin-isolated")).toBeDisabled();
    expect(screen.getByTestId("live-leverage-locked").textContent).toContain("마진 모드");
  });

  it("is locked and says why while an order is open", () => {
    render(<LiveLeveragePanel account={account("ISOLATED")} options={null} onSelect={() => {}}
      onMarginType={() => {}} openOrders={2} compact />);
    expect(screen.getByTestId("live-margin-crossed")).toBeDisabled();
    expect(screen.getByTestId("live-margin-locked")).toBeInTheDocument();
  });

  it("is not drawn where no handler is given", () => {
    render(<LiveLeveragePanel account={account("CROSSED")} options={null} onSelect={() => {}} compact />);
    expect(screen.queryByTestId("live-margin-type")).toBeNull();
  });
});

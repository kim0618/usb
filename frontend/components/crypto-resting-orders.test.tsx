import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { RestingOrdersPanel } from "@/components/crypto-resting-orders";
import {
  limitProblem, liveRestingRows, paperRestingRows, protectedSide, restingOverlays, triggerProblem,
} from "@/lib/crypto-resting";
import type { RestingRow } from "@/lib/crypto-resting";

afterEach(cleanup);

const entry = (id: string, price: number, side: "LONG" | "SHORT" = "SHORT"): RestingRow =>
  ({ id, kind: "LIMIT", side, price, qty: 0.002, ours: true });

function panel(overrides: Partial<Parameters<typeof RestingOrdersPanel>[0]> = {}) {
  const onPlace = vi.fn();
  const onCancel = vi.fn();
  render(<RestingOrdersPanel mode="PAPER" rows={[]} positionSide={null} mark={64000} bid={63999.9}
    ask={64000.1} busy={false} error={null} onPlace={onPlace} onCancel={onCancel} {...overrides} />);
  return { onPlace, onCancel };
}

describe("resting order rules on screen", () => {
  it("a limit through the book is flagged, one beyond it is not", () => {
    expect(limitProblem("LONG", 64000.1, 63999.9, 64000.1)).toMatch(/낮아야/);
    expect(limitProblem("SHORT", 63999.9, 63999.9, 64000.1)).toMatch(/높아야/);
    expect(limitProblem("SHORT", 68000, 63999.9, 64000.1)).toBeNull();
  });

  it("each trigger has to be on its own side of the mark", () => {
    expect(triggerProblem("STOP_LOSS", "SHORT", 75000, 64000)).toBeNull();
    expect(triggerProblem("STOP_LOSS", "SHORT", 60000, 64000)).toMatch(/높아야/);
    expect(triggerProblem("TAKE_PROFIT", "SHORT", 60000, 64000)).toBeNull();
    expect(triggerProblem("TAKE_PROFIT", "LONG", 60000, 64000)).toMatch(/높아야/);
    expect(triggerProblem("STOP_LOSS", "LONG", 60000, 64000)).toBeNull();
    expect(triggerProblem("STOP_LOSS", "LONG", 64000, 64000)).toMatch(/낮아야/);
  });

  it("the protected side is the position, else the resting entries, else the pick", () => {
    expect(protectedSide("LONG", [entry("a", 68000)], "SHORT")).toBe("LONG");
    expect(protectedSide(null, [entry("a", 68000)], "LONG")).toBe("SHORT");
    expect(protectedSide(null, [], "LONG")).toBe("LONG");
  });

  it("chart lines: one dashed line per resting price, Binance app orders included", () => {
    const rows = liveRestingRows({
      symbol: "BTCUSDT", ours: 1, others: 1, last_cleanup: null, read_at_ms: 0,
      orders: [
        { source: "ORDER", id: "1", client_id: "usbm-limit-1", ours: true, kind: "LIMIT", type: "LIMIT",
          side: "SHORT", order_side: "SELL", price: "68000.00", qty: "0.002", status: "NEW", close_position: false },
        { source: "ALGO", id: "9", client_id: "web", ours: false, kind: "STOP_LOSS", type: "STOP_MARKET",
          side: "SHORT", order_side: "BUY", price: "75000.00", qty: null, status: "NEW", close_position: true },
      ],
    });
    expect(restingOverlays(rows).map(line => [line.kind, line.price])).toEqual(
      [["LIMIT_ENTRY", 68000], ["STOP_LOSS", 75000]]);
    expect(paperRestingRows([{ order_id: "p", kind: "TAKE_PROFIT", side: "LONG", price: "70000",
      qty: null, created_ts_ms: 1 }])[0]).toMatchObject({ id: "p", kind: "TAKE_PROFIT", ours: true });
  });
});

describe("resting orders panel", () => {
  it("places a short limit entry at a typed price and size", () => {
    const { onPlace } = panel();
    fireEvent.click(screen.getByTestId("resting-side-short"));
    fireEvent.change(screen.getByTestId("resting-limit-price"), { target: { value: "68000" } });
    fireEvent.change(screen.getByTestId("resting-limit-qty"), { target: { value: "0.002" } });
    fireEvent.click(screen.getByTestId("resting-limit-submit"));
    expect(onPlace).toHaveBeenCalledWith({ kind: "LIMIT", side: "SHORT", price: "68000", qty: "0.002" });
  });

  it("a long limit above the ask cannot be sent", () => {
    const { onPlace } = panel();
    fireEvent.change(screen.getByTestId("resting-limit-price"), { target: { value: "65000" } });
    fireEvent.change(screen.getByTestId("resting-limit-qty"), { target: { value: "0.002" } });
    expect(screen.getByTestId("resting-limit-hint").textContent).toMatch(/낮아야/);
    expect((screen.getByTestId("resting-limit-submit") as HTMLButtonElement).disabled).toBe(true);
    expect(onPlace).not.toHaveBeenCalled();
  });

  it("take profit and stop loss wait for something to protect, then follow its side", () => {
    panel();
    expect((screen.getByTestId("resting-sl-price") as HTMLInputElement).disabled).toBe(true);
  });

  it("with resting short entries the stop goes on the short side", () => {
    const { onPlace } = panel({ rows: [entry("a", 68000), entry("b", 72000)] });
    fireEvent.change(screen.getByTestId("resting-sl-price"), { target: { value: "75000" } });
    fireEvent.click(screen.getByTestId("resting-sl-submit"));
    expect(onPlace).toHaveBeenCalledWith({ kind: "STOP_LOSS", side: "SHORT", price: "75000" });
    expect(screen.getAllByTestId("resting-row")).toHaveLength(2);
  });

  it("only this terminal's orders get a cancel button", () => {
    const app: RestingRow = { id: "x", source: "ALGO", kind: "STOP_LOSS", side: "LONG", price: 60000, qty: null, ours: false };
    const { onCancel } = panel({ mode: "LIVE", positionSide: "LONG", rows: [entry("a", 62000, "LONG"), app] });
    const buttons = screen.getAllByTestId("resting-cancel");
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(onCancel).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }));
    expect(screen.getByText("앱 주문")).toBeTruthy();
  });

  it("an unarmed LIVE screen keeps the buttons shut and says why", () => {
    panel({ mode: "LIVE", positionSide: "LONG", disabled: true, disabledNote: "활성화하세요",
      rows: [entry("a", 62000, "LONG")] });
    expect((screen.getByTestId("resting-cancel") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("활성화하세요")).toBeTruthy();
  });
});

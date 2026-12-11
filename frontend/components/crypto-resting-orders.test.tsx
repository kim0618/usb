import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { RestingOrdersPanel } from "@/components/crypto-resting-orders";
import {
  limitProblem, liveRestingRows, paperRestingRows, pendingTriggerProblem, protectedSide,
  restingOverlays, restingPlan, triggerProblem,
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
    fireEvent.click(screen.getByTestId("resting-submit"));
    expect(onPlace).toHaveBeenCalledWith({ kind: "LIMIT", side: "SHORT", price: "68000", qty: "0.002" });
  });

  it("a long limit above the ask cannot be sent", () => {
    const { onPlace } = panel();
    fireEvent.change(screen.getByTestId("resting-limit-price"), { target: { value: "65000" } });
    fireEvent.change(screen.getByTestId("resting-limit-qty"), { target: { value: "0.002" } });
    expect(screen.getByTestId("resting-limit-hint").textContent).toMatch(/낮아야/);
    expect((screen.getByTestId("resting-submit") as HTMLButtonElement).disabled).toBe(true);
    expect(onPlace).not.toHaveBeenCalled();
  });

  it("take profit and stop loss alone wait for something to protect", () => {
    const { onPlace } = panel();
    fireEvent.change(screen.getByTestId("resting-sl-price"), { target: { value: "60000" } });
    expect(screen.getByText(/있어야 걸 수 있습니다/)).toBeTruthy();
    expect(screen.getByTestId("resting-trigger-submit")).toBeDisabled();
    expect(onPlace).not.toHaveBeenCalled();
  });

  it("an entry with no take profit or stop loss is sent alone", () => {
    const onSubmit = vi.fn();
    panel({ onSubmit });
    fireEvent.change(screen.getByTestId("resting-limit-price"), { target: { value: "62000" } });
    fireEvent.change(screen.getByTestId("resting-limit-qty"), { target: { value: "0.002" } });
    fireEvent.click(screen.getByTestId("resting-submit"));
    expect(onSubmit).toHaveBeenCalledWith([{ kind: "LIMIT", side: "LONG", price: "62000", qty: "0.002" }]);
  });

  it("the entry and the triggers are separate presses", () => {
    const onSubmit = vi.fn();
    panel({ onSubmit, tick: 0.1, rows: [entry("a", 62000, "LONG")] });
    fireEvent.change(screen.getByTestId("resting-limit-price"), { target: { value: "61000" } });
    fireEvent.change(screen.getByTestId("resting-limit-qty"), { target: { value: "0.002" } });
    fireEvent.click(screen.getByTestId("resting-tp-10"));
    fireEvent.click(screen.getByTestId("resting-sl-5"));
    expect(screen.getByTestId("resting-submit").textContent).toBe("지정가 주문");
    expect(screen.getByTestId("resting-trigger-submit").textContent).toBe("익절 걸기 · 손절 걸기");
    fireEvent.click(screen.getByTestId("resting-submit"));
    expect(onSubmit).toHaveBeenLastCalledWith([{ kind: "LIMIT", side: "LONG", price: "61000", qty: "0.002" }]);
    expect(screen.getByTestId("resting-sl-price")).toHaveValue("58900.0");
    fireEvent.click(screen.getByTestId("resting-trigger-submit"));
    expect(onSubmit).toHaveBeenLastCalledWith([
      { kind: "TAKE_PROFIT", side: "LONG", price: "68200.0" },
      { kind: "STOP_LOSS", side: "LONG", price: "58900.0" },
    ]);
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it("a trigger of a kind already placed is offered as a change", () => {
    const stop: RestingRow = { id: "s", source: "ALGO", kind: "STOP_LOSS", side: "LONG", price: 43900, qty: null, ours: true };
    panel({ mode: "LIVE", positionSide: "LONG", entry: 47000, positionQty: 0.026, mark: 47500,
      rows: [entry("a", 45000, "LONG"), stop] });
    fireEvent.change(screen.getByTestId("resting-sl-price"), { target: { value: "46000" } });
    expect(screen.getByTestId("resting-trigger-submit").textContent).toBe("손절 바꾸기");
  });

  it("a price without a size is not sent and says what is missing", () => {
    panel();
    fireEvent.change(screen.getByTestId("resting-limit-price"), { target: { value: "62000" } });
    expect(screen.getByTestId("resting-limit-hint").textContent).toBe("수량을 정하세요.");
    expect(screen.getByTestId("resting-submit")).toBeDisabled();
  });

  it("with resting short entries the stop goes on the short side", () => {
    const { onPlace } = panel({ rows: [entry("a", 68000), entry("b", 72000)] });
    fireEvent.change(screen.getByTestId("resting-sl-price"), { target: { value: "75000" } });
    fireEvent.click(screen.getByTestId("resting-trigger-submit"));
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

describe("LIVE stop loss / take profit before the entry fills", () => {
  it("is checked against the entries, not the mark", () => {
    expect(pendingTriggerProblem("STOP_LOSS", "LONG", 42200, [44000, 43000])).toBeNull();
    expect(pendingTriggerProblem("STOP_LOSS", "LONG", 43500, [44000, 43000])).toMatch(/43,000보다 낮아야/);
    expect(pendingTriggerProblem("TAKE_PROFIT", "LONG", 46000, [44000])).toBeNull();
    expect(pendingTriggerProblem("TAKE_PROFIT", "LONG", 44000, [44000])).toMatch(/44,000보다 높아야/);
    expect(pendingTriggerProblem("STOP_LOSS", "SHORT", 50000, [48000])).toBeNull();
  });

  it("a long's take profit below the current mark is fine when it is above the entry", () => {
    const onSubmit = vi.fn();
    panel({ mode: "LIVE", onSubmit, mark: 47500, bid: 47499.9, ask: 47500.1, tick: 0.1,
      rows: [{ ...entry("a", 44000, "LONG"), qty: 0.037 }] });
    fireEvent.change(screen.getByTestId("resting-tp-price"), { target: { value: "46000" } });
    fireEvent.change(screen.getByTestId("resting-sl-price"), { target: { value: "42200" } });
    expect(screen.getByTestId("resting-trigger-submit")).not.toBeDisabled();
    fireEvent.click(screen.getByTestId("resting-trigger-submit"));
    expect(onSubmit).toHaveBeenCalledWith([
      { kind: "TAKE_PROFIT", side: "LONG", price: "46000" },
      { kind: "STOP_LOSS", side: "LONG", price: "42200" },
    ]);
  });

  it("PAPER keeps the mark rule", () => {
    panel({ mode: "PAPER", mark: 47500, bid: 47499.9, ask: 47500.1, rows: [entry("a", 44000, "LONG")] });
    fireEvent.change(screen.getByTestId("resting-tp-price"), { target: { value: "46000" } });
    expect(screen.getByTestId("resting-trigger-submit")).toBeDisabled();
  });

  it("a waiting stop shows as waiting, with its retry error, and can be cancelled", () => {
    const rows = liveRestingRows({
      symbol: "BTCUSDT", ours: 1, others: 0, last_cleanup: null, read_at_ms: 0,
      orders: [
        { source: "ORDER", id: "1", client_id: "usbm-limit-1", ours: true, kind: "LIMIT", type: "LIMIT",
          side: "LONG", order_side: "BUY", price: "44000.00", qty: "0.037", status: "NEW", close_position: false },
        { source: "PENDING", id: "STOP_LOSS", client_id: null, ours: true, kind: "STOP_LOSS",
          type: "STOP_MARKET", side: "LONG", order_side: "SELL", price: "42200.0", qty: null,
          status: "PENDING", close_position: true, pending: true, last_error: "Internal error" },
      ],
    });
    expect(restingOverlays(rows).map(line => line.label)).toEqual(["예약 롱 0.037", "손절(대기)"]);
    const { onCancel } = panel({ mode: "LIVE", rows });
    expect(screen.getByTestId("resting-pending-note").textContent).toMatch(/체결되면 걸림/);
    expect(screen.getByTestId("resting-pending-error").textContent).toMatch(/Internal error/);
    fireEvent.click(screen.getAllByTestId("resting-cancel")[1]);
    expect(onCancel).toHaveBeenCalledWith(expect.objectContaining({ source: "PENDING", id: "STOP_LOSS" }));
  });
});

describe("what the resting plan makes or loses as it fills", () => {
  const rows: RestingRow[] = [
    { id: "2", source: "ORDER", kind: "LIMIT", side: "LONG", price: 43000, qty: 0.039, ours: true },
    { id: "1", source: "ORDER", kind: "LIMIT", side: "LONG", price: 44000, qty: 0.037, ours: true },
    { id: "STOP_LOSS", source: "PENDING", kind: "STOP_LOSS", side: "LONG", price: 42000, qty: null,
      ours: true, pending: true },
  ];

  it("adds the entries in the order the price reaches them, stop on the whole size", () => {
    const plan = restingPlan(rows, null, null, null)!;
    expect(plan.stages.map(stage => stage.price)).toEqual([44000, 43000]);
    // The stop sits below both entries, so it only ever closes the full size.
    expect(plan.stages[0].stopPnl).toBeNull();
    expect(plan.stages[1].qty).toBeCloseTo(0.076, 9);
    expect(plan.stages[1].stopPnl).toBeCloseTo(-113, 6);
    expect(plan.stages[1].takePnl).toBeNull();
  });

  it("starts from the held position when there is one, and is absent with no trigger", () => {
    const held = restingPlan([rows[0], { ...rows[2], pending: false, source: "ALGO" }], "LONG", 44000, 0.037)!;
    expect(held.stages[0].stopPnl).toBeNull();
    expect(held.stages[1].price).toBe(43000);
    expect(held.stages[1].stopPnl).toBeCloseTo(-113, 6);
    expect(restingPlan(rows.slice(0, 2), null, null, null)).toBeNull();
  });

  it("puts the stop amount on the stage the stop closes when an entry sits past the stop", () => {
    const held = restingPlan([rows[0], { ...rows[2], price: 43500, pending: false, source: "ALGO" }],
      "LONG", 44000, 0.037)!;
    expect(held.stages[0].stopPnl).toBeCloseTo(-18.5, 6);
    expect(held.stages[1].stopPnl).toBeNull();
  });

  it("is shown under the list, in won", () => {
    panel({ mode: "LIVE", rows, krwPerUsdt: 1341 });
    const stages = screen.getAllByTestId("resting-plan-stage").map(el => el.textContent);
    expect(stages[0]).toMatch(/44,000 체결/);
    expect(stages[0]).not.toMatch(/손절/);
    expect(screen.getAllByTestId("resting-plan-stop")).toHaveLength(1);
    expect(stages[1]).toMatch(/43,000까지 체결.*평균 43,486.84.*손절 -₩151,533/);
  });
});

describe("quick fill buttons", () => {
  const sizes = {
    LONG: [{ label: "25%", qty: "0.004", feasible: true }, { label: "HALF", qty: "0.008", feasible: true },
           { label: "75%", qty: "0.012", feasible: true }, { label: "MAX", qty: "0.016", feasible: false }],
    SHORT: [{ label: "25%", qty: "0.003", feasible: true }],
  };

  it("fills a long's price below the market on the tick and its size from the server ladder", () => {
    const { onPlace } = panel({ tick: 0.1, sizes });
    fireEvent.click(screen.getByTestId("resting-price-3"));
    expect(screen.getByTestId("resting-limit-price")).toHaveValue("62080.0");
    fireEvent.click(screen.getByTestId("resting-price-0"));
    expect(screen.getByTestId("resting-limit-price")).toHaveValue("63999.9");
    fireEvent.click(screen.getByTestId("resting-qty-50"));
    expect(screen.getByTestId("resting-limit-qty")).toHaveValue("0.008");
    expect(screen.getByTestId("resting-qty-MAX")).toBeDisabled();
    fireEvent.click(screen.getByTestId("resting-price-10"));
    const submit = screen.getByTestId("resting-submit");
    expect(submit.textContent).toBe("지정가 주문");
    expect(submit.className).toContain("bg-danger");
    fireEvent.click(submit);
    expect(onPlace).toHaveBeenCalledWith({ kind: "LIMIT", side: "LONG", price: "57600.0", qty: "0.008" });
  });

  it("a typed percentage fills the price the same way, in the order's direction", () => {
    panel({ tick: 0.1, sizes });
    fireEvent.change(screen.getByTestId("resting-price-pct"), { target: { value: "4" } });
    expect(screen.getByTestId("resting-limit-price")).toHaveValue("61440.0");
    fireEvent.click(screen.getByTestId("resting-side-short"));
    fireEvent.change(screen.getByTestId("resting-price-pct"), { target: { value: "2.5" } });
    expect(screen.getByTestId("resting-limit-price")).toHaveValue("65600.0");
  });

  it("a short's offsets go above the market", () => {
    panel({ tick: 0.1, sizes });
    fireEvent.click(screen.getByTestId("resting-side-short"));
    expect(screen.getByTestId("resting-price-5").textContent).toBe("+5%");
    fireEvent.click(screen.getByTestId("resting-price-5"));
    expect(screen.getByTestId("resting-limit-price")).toHaveValue("67200.0");
    fireEvent.click(screen.getByTestId("resting-qty-25"));
    expect(screen.getByTestId("resting-limit-qty")).toHaveValue("0.003");
  });

  it("take profit and stop loss count from the held entry, by button or typed", () => {
    const { onPlace } = panel({ positionSide: "LONG", entry: 60000, tick: 0.1 });
    fireEvent.click(screen.getByTestId("resting-tp-10"));
    expect(screen.getByTestId("resting-tp-price")).toHaveValue("66000.0");
    fireEvent.click(screen.getByTestId("resting-sl-3"));
    expect(screen.getByTestId("resting-sl-price")).toHaveValue("58200.0");
    fireEvent.change(screen.getByTestId("resting-sl-pct"), { target: { value: "7" } });
    expect(screen.getByTestId("resting-sl-price")).toHaveValue("55800.0");
    fireEvent.click(screen.getByTestId("resting-trigger-submit"));
    expect(onPlace).toHaveBeenCalledWith({ kind: "TAKE_PROFIT", side: "LONG", price: "66000.0" });
  });

  it("with only a resting long entry, the triggers count from that entry", () => {
    panel({ rows: [entry("a", 46000, "LONG")], tick: 0.1 });
    fireEvent.click(screen.getByTestId("resting-tp-10"));
    expect(screen.getByTestId("resting-tp-price")).toHaveValue("50600.0");
  });

  it("trigger % buttons stay shut until there is a price to count from", () => {
    panel({ tick: 0.1 });
    expect(screen.getByTestId("resting-tp-10")).toBeDisabled();
    expect(screen.getByTestId("resting-sl-pct")).toBeDisabled();
  });

  it("shows the margin of the entry being typed, in won, and the loss with the stop already set", () => {
    const stop: RestingRow = { id: "s", source: "PENDING", kind: "STOP_LOSS", side: "LONG", price: 43900,
      qty: null, ours: true, pending: true };
    panel({ mode: "LIVE", tick: 0.1, leverage: 10, krwPerUsdt: 1341, mark: 48900, bid: 48899.9, ask: 48900.1,
      rows: [{ ...entry("a", 47000, "LONG"), qty: 0.026 }, stop] });
    fireEvent.change(screen.getByTestId("resting-limit-price"), { target: { value: "45000" } });
    fireEvent.change(screen.getByTestId("resting-limit-qty"), { target: { value: "0.028" } });
    expect(screen.getByTestId("resting-cost").textContent).toContain("126 USDT");
    expect(screen.getByTestId("resting-summary").textContent).toContain("1,260 USDT");
    expect(screen.getByTestId("resting-entry-stop").textContent).toMatch(/다 체결 후 손절 43,900 시.*-₩149,387/);
  });

  it("previews the typed triggers stage by stage: take profit on every stage, stop on the full size", () => {
    panel({ mode: "LIVE", tick: 0.1, krwPerUsdt: 1341, positionSide: "LONG", entry: 47000, positionQty: 0.026,
      mark: 46900, rows: [{ ...entry("a", 45000, "LONG"), qty: 0.028 }] });
    fireEvent.change(screen.getByTestId("resting-tp-price"), { target: { value: "50800" } });
    fireEvent.change(screen.getByTestId("resting-sl-price"), { target: { value: "43900" } });
    const stages = screen.getAllByTestId("resting-preview-stage").map(el => el.textContent);
    expect(stages[0]).toMatch(/지금 보유.*0\.026.*익절 \+₩132,491/);
    expect(stages[0]).not.toMatch(/손절/);
    expect(stages[1]).toMatch(/45,000까지 체결.*0\.054.*익절 \+₩3\d\d,\d{3}.*손절 -₩149,387/);
  });

  it("each trigger has a clear button", () => {
    const onSubmit = vi.fn();
    panel({ tick: 0.1, onSubmit, positionSide: "LONG", entry: 50000, positionQty: 0.02, mark: 50000 });
    fireEvent.click(screen.getByTestId("resting-sl-5"));
    fireEvent.click(screen.getByTestId("resting-tp-10"));
    fireEvent.click(screen.getByTestId("resting-sl-clear"));
    expect(screen.getByTestId("resting-sl-price")).toHaveValue("");
    fireEvent.click(screen.getByTestId("resting-trigger-submit"));
    expect(onSubmit).toHaveBeenCalledWith([{ kind: "TAKE_PROFIT", side: "LONG", price: "55000.0" }]);
  });

  it("leverage is chosen here and locked while a position is held", () => {
    const onLeverage = vi.fn();
    panel({ leverage: 10, onLeverage });
    expect(screen.getByTestId("resting-leverage-10")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByTestId("resting-leverage-5"));
    expect(onLeverage).toHaveBeenCalledWith(5);
    expect(screen.queryByTestId("resting-leverage-3")).toBeNull();
    const typed = screen.getByTestId("resting-leverage-input");
    fireEvent.change(typed, { target: { value: "7" } });
    fireEvent.keyDown(typed, { key: "Enter" });
    expect(onLeverage).toHaveBeenCalledWith(7);
    cleanup();
    panel({ leverage: 10, onLeverage, leverageLocked: true, positionSide: "LONG" });
    expect(screen.getByTestId("resting-leverage-5")).toBeDisabled();
  });
});

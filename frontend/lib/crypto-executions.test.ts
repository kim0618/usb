import { describe, expect, it } from "vitest";
import { currentPositionExecutions } from "@/lib/crypto-executions";
import type { Execution, ExecutionEventType } from "@/lib/crypto-executions";

const fill = (seq: number, event_type: ExecutionEventType, side: "LONG" | "SHORT" = "LONG"): Execution => ({
  seq, ts_ms: seq * 1000, mode: "PAPER", symbol: "BTCUSDT", account: "run", side, event_type,
  price: "70000", qty: "0.01", leverage: "20",
});

const seqs = (rows: Execution[]) => rows.map(row => row.seq);

describe("chart markers show the open position only", () => {
  it("drops every fill up to the last full close", () => {
    const rows = [fill(1, "INITIAL_ENTRY"), fill(2, "ADD_ENTRY"), fill(3, "FULL_CLOSE"),
      fill(4, "INITIAL_ENTRY", "SHORT"), fill(5, "PARTIAL_CLOSE", "SHORT"), fill(6, "ADD_ENTRY", "SHORT")];
    expect(seqs(currentPositionExecutions(rows))).toEqual([4, 5, 6]);
  });

  it("starts a flipped position at the flip", () => {
    const rows = [fill(1, "INITIAL_ENTRY"), fill(2, "POSITION_FLIP", "SHORT"), fill(3, "ADD_ENTRY", "SHORT")];
    expect(seqs(currentPositionExecutions(rows))).toEqual([2, 3]);
  });

  it("shows nothing when flat", () => {
    expect(currentPositionExecutions([fill(1, "INITIAL_ENTRY"), fill(2, "FULL_CLOSE")])).toEqual([]);
    expect(currentPositionExecutions([])).toEqual([]);
  });

  it("keeps the whole record when nothing has been closed yet", () => {
    const rows = [fill(1, "INITIAL_ENTRY"), fill(2, "ADD_ENTRY")];
    expect(seqs(currentPositionExecutions(rows))).toEqual([1, 2]);
  });
});

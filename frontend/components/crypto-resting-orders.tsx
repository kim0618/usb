"use client";

import { useState } from "react";
import { KIND_LABEL, limitProblem, protectedSide, triggerProblem } from "@/lib/crypto-resting";
import type { RestingRow, RestingSide } from "@/lib/crypto-resting";
import type { RestingKind } from "@/lib/crypto-paper";

const fmt = (value: number | null, digits = 2) =>
  value == null ? "-" : value.toLocaleString("en-US", { maximumFractionDigits: digits });

/** Limit entries, take profit and stop loss for the symbol on screen, and the list of what is
 *  resting with a cancel button each. One panel for both accounts: PAPER practises exactly what
 *  LIVE sends Binance. Every check here is a convenience; the server checks again and its answer
 *  is what is shown. */
export function RestingOrdersPanel({ mode, rows, positionSide, mark, bid, ask, busy, error,
  disabled, disabledNote, onPlace, onCancel }: {
  mode: "PAPER" | "LIVE";
  rows: RestingRow[];
  positionSide: RestingSide | null;
  mark: number | null;
  bid: number | null;
  ask: number | null;
  busy: boolean;
  error: string | null;
  /** True while a write cannot go (LIVE not armed): inputs stay usable, the buttons do not. */
  disabled?: boolean;
  disabledNote?: string | null;
  onPlace: (order: { kind: RestingKind; side: RestingSide; price: string; qty?: string }) => void;
  onCancel: (row: RestingRow) => void;
}) {
  const [side, setSide] = useState<RestingSide>("LONG");
  const [price, setPrice] = useState("");
  const [qty, setQty] = useState("");
  const [takeProfit, setTakeProfit] = useState("");
  const [stopLoss, setStopLoss] = useState("");

  const entrySide: RestingSide = positionSide ?? side;
  const guard = protectedSide(positionSide, rows, side);
  const hasTarget = positionSide != null || rows.some(row => row.kind === "LIMIT" && row.ours);
  const limitIssue = price.trim() === "" ? null : limitProblem(entrySide, Number(price), bid, ask);
  const limitReady = price.trim() !== "" && qty.trim() !== "" && Number(qty) > 0 && limitIssue == null;
  const tpIssue = takeProfit.trim() === "" ? null : triggerProblem("TAKE_PROFIT", guard, Number(takeProfit), mark);
  const slIssue = stopLoss.trim() === "" ? null : triggerProblem("STOP_LOSS", guard, Number(stopLoss), mark);
  const locked = busy || Boolean(disabled);

  const placeLimit = () => {
    if (!limitReady || locked) return;
    onPlace({ kind: "LIMIT", side: entrySide, price: price.trim(), qty: qty.trim() });
    setPrice("");
  };
  const placeTrigger = (kind: "TAKE_PROFIT" | "STOP_LOSS", value: string, reset: () => void) => {
    if (value.trim() === "" || locked || !hasTarget) return;
    onPlace({ kind, side: guard, price: value.trim() });
    reset();
  };

  const input = "h-8 min-w-0 flex-1 rounded-md border border-line bg-transparent px-2 text-xs tabular-nums text-foreground";
  const button = "h-8 shrink-0 rounded-md border border-line px-2.5 text-xs font-bold text-foreground hover:bg-surface disabled:cursor-not-allowed disabled:opacity-40";

  return (
    <section className="panel p-4" aria-label="예약 주문" data-testid={`resting-panel-${mode.toLowerCase()}`}>
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-bold">예약 주문</h3>
        <span className="text-[10px] text-muted">{mode === "PAPER" ? "PAPER 연습" : "Binance 실주문"}</span>
      </div>

      {/* Limit entry */}
      <div className="mt-3">
        <div className="flex items-center gap-1.5">
          {positionSide == null ? (
            (["LONG", "SHORT"] as const).map(value => (
              <button key={value} type="button" onClick={() => setSide(value)}
                aria-pressed={side === value} data-testid={`resting-side-${value.toLowerCase()}`}
                className={`h-8 rounded-md border px-2.5 text-xs font-bold ${side === value
                  ? (value === "LONG" ? "border-success bg-success-soft text-success" : "border-danger bg-danger-soft text-danger")
                  : "border-line text-muted"}`}>
                {value === "LONG" ? "롱" : "숏"}
              </button>
            ))
          ) : (
            <span className={`rounded-md px-2 py-1 text-xs font-bold ${positionSide === "LONG"
              ? "bg-success-soft text-success" : "bg-danger-soft text-danger"}`}
              data-testid="resting-side-held">{positionSide === "LONG" ? "롱 추가" : "숏 추가"}</span>
          )}
          <span className="text-[11px] text-muted">지정가 진입</span>
        </div>
        <form className="mt-1.5 flex items-center gap-1.5" onSubmit={event => { event.preventDefault(); placeLimit(); }}>
          <input aria-label="예약 가격" placeholder="가격" inputMode="decimal" value={price}
            onChange={event => setPrice(event.target.value)} className={input} data-testid="resting-limit-price" />
          <input aria-label="예약 수량" placeholder="수량" inputMode="decimal" value={qty}
            onChange={event => setQty(event.target.value)} className={`${input} max-w-[88px]`}
            data-testid="resting-limit-qty" />
          <button type="submit" className={button} disabled={locked || !limitReady}
            data-testid="resting-limit-submit">걸기</button>
        </form>
        {limitIssue && <p className="mt-1 text-[11px] text-warning" data-testid="resting-limit-hint">{limitIssue}</p>}
      </div>

      {/* Take profit / stop loss */}
      <div className="mt-3 space-y-1.5">
        <p className="text-[11px] text-muted">
          익절·손절{hasTarget ? ` (${guard === "LONG" ? "롱" : "숏"} 전량, 마크 가격 기준)` : " · 포지션이나 예약 진입이 있어야 걸 수 있습니다"}
        </p>
        {([["TAKE_PROFIT", takeProfit, setTakeProfit, tpIssue],
           ["STOP_LOSS", stopLoss, setStopLoss, slIssue]] as const).map(([kind, value, setValue, issue]) => (
          <div key={kind}>
            <form className="flex items-center gap-1.5"
              onSubmit={event => { event.preventDefault(); if (!issue) placeTrigger(kind, value, () => setValue("")); }}>
              <span className={`w-8 shrink-0 text-xs font-bold ${kind === "TAKE_PROFIT" ? "text-success" : "text-danger"}`}>
                {KIND_LABEL[kind]}
              </span>
              <input aria-label={`${KIND_LABEL[kind]} 가격`} placeholder="발동 가격" inputMode="decimal"
                value={value} onChange={event => setValue(event.target.value)} className={input}
                disabled={!hasTarget} data-testid={`resting-${kind === "TAKE_PROFIT" ? "tp" : "sl"}-price`} />
              <button type="submit" className={button}
                disabled={locked || !hasTarget || value.trim() === "" || issue != null}
                data-testid={`resting-${kind === "TAKE_PROFIT" ? "tp" : "sl"}-submit`}>걸기</button>
            </form>
            {issue && <p className="mt-1 text-[11px] text-warning">{issue}</p>}
          </div>
        ))}
      </div>

      {disabled && disabledNote && (
        <p className="mt-2 text-[11px] text-warning" role="status">{disabledNote}</p>
      )}
      {error && (
        <p className="mt-2 rounded-lg bg-danger-soft px-3 py-2 text-xs text-danger" role="alert"
          data-testid="resting-error">{error}</p>
      )}

      {/* What is resting */}
      <div className="mt-3 border-t border-line pt-2">
        {rows.length === 0 ? (
          <p className="text-[11px] text-muted" data-testid="resting-empty">걸린 예약 주문 없음</p>
        ) : (
          <ul className="space-y-1" data-testid="resting-list">
            {rows.map(row => (
              <li key={`${row.source ?? "P"}-${row.id}`} className="flex items-center gap-2 text-xs"
                data-testid="resting-row">
                <span className={`w-16 shrink-0 font-bold ${row.kind === "TAKE_PROFIT" ? "text-success"
                  : row.kind === "STOP_LOSS" ? "text-danger" : "text-foreground"}`}>{KIND_LABEL[row.kind]}</span>
                <span className="w-6 shrink-0 text-muted">{row.side === "LONG" ? "롱" : "숏"}</span>
                <span className="min-w-0 flex-1 tabular-nums">
                  {fmt(row.price)}{row.kind === "LIMIT" && row.qty != null ? ` · ${row.qty}` : ""}
                  {row.kind !== "LIMIT" && row.kind !== "OTHER" ? " · 전량" : ""}
                </span>
                {row.ours ? (
                  <button type="button" className="shrink-0 rounded border border-line px-2 py-0.5 text-[11px] text-muted hover:text-foreground disabled:opacity-40"
                    disabled={locked} onClick={() => onCancel(row)} data-testid="resting-cancel">취소</button>
                ) : (
                  <span className="shrink-0 text-[10px] text-muted" title="Binance 앱에서 건 주문은 앱에서 취소하세요.">앱 주문</span>
                )}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-[10px] leading-relaxed text-muted">
          포지션이 전부 청산되면 이 화면에서 건 예약 진입과 익절·손절은 자동으로 취소됩니다.
        </p>
      </div>
    </section>
  );
}

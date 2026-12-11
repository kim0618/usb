"use client";

import { useState } from "react";
import type { ReactNode } from "react";
import { KIND_LABEL, limitProblem, pendingTriggerProblem, protectedSide, restingPlan, triggerProblem } from "@/lib/crypto-resting";
import type { RestingRow, RestingSide } from "@/lib/crypto-resting";
import type { RestingKind } from "@/lib/crypto-paper";

const fmt = (value: number | null, digits = 2) =>
  value == null ? "-" : value.toLocaleString("en-US", { maximumFractionDigits: digits });

/** A size the server already priced for this side (the order ticket's quick-size ladder). */
export type RestingSizeChip = { label: string; qty: string; feasible: boolean };

const SIZE_LABELS: Record<string, string> = { "25%": "25%", HALF: "50%", "75%": "75%", MAX: "MAX" };

/** Rounds a price onto the instrument's tick, in the direction that keeps the order on the
 *  side it was asked for. With no tick known the price keeps two decimals. */
export function onTick(price: number, tick: number | null, direction: "down" | "up"): string {
  if (!(price > 0)) return "";
  if (tick == null || !(tick > 0)) return price.toFixed(2);
  const steps = direction === "down" ? Math.floor(price / tick + 1e-9) : Math.ceil(price / tick - 1e-9);
  const decimals = Math.max(0, Math.min(8, Math.round(-Math.log10(tick))));
  return (steps * tick).toFixed(decimals);
}

const OFFSETS = [3, 5, 10];
const LEVERAGE_STEPS = [5, 10, 20, 50];

/** A typed percentage, as a positive magnitude; the direction comes from the order. */
const typedPct = (raw: string): number | null => {
  const value = Number(raw.replace("%", "").replace("-", "").replace("+", "").trim());
  return raw.trim() !== "" && Number.isFinite(value) && value > 0 && value < 100 ? value : null;
};

/** Limit entries, take profit and stop loss for the symbol on screen, and the list of what is
 *  resting with a cancel button each. One panel for both accounts: PAPER practises exactly what
 *  LIVE sends Binance. Every check here is a convenience; the server checks again and its answer
 *  is what is shown. */
/** One labelled row: the label column is the same width everywhere, so inputs and button grids
 *  start at the same x and end at the panel's edge. */
function Row({ label, labelClass = "text-foreground-secondary", children }: {
  label: string; labelClass?: string; children: ReactNode;
}) {
  return (
    <div className="flex gap-2">
      <span className={`w-14 shrink-0 pt-2 text-xs ${labelClass}`}>{label}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

export type RestingOrder = { kind: RestingKind; side: RestingSide; price: string; qty?: string };

export function RestingOrdersPanel({ mode, rows, positionSide, mark, bid, ask, busy, error,
  disabled, disabledNote, onPlace, onSubmit, onCancel, tick = null, sizes = null, entry = null,
  positionQty = null, leverage = null, onLeverage, leverageLocked = false, krwPerUsdt = null }: {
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
  /** One order. Used for each order in turn when `onSubmit` is not given. */
  onPlace: (order: RestingOrder) => void;
  /** Everything the one 주문 button sends, entry first: the caller places them in this order so
   *  a take profit never reaches the server before the entry it protects. */
  onSubmit?: (orders: RestingOrder[]) => void;
  onCancel: (row: RestingRow) => void;
  /** The instrument's price tick, so a button never fills in a price the exchange refuses. */
  tick?: number | null;
  /** The server's quick sizes per side. Absent: the quantity buttons are not drawn. */
  sizes?: Partial<Record<RestingSide, RestingSizeChip[]>> | null;
  /** The held position's average entry, the base the 익절·손절 % buttons count from. */
  entry?: number | null;
  /** The held quantity, for the 익절·손절 amount when no entry is being typed. */
  positionQty?: number | null;
  /** The symbol's current leverage and the setter the order ticket uses. Absent: no row. */
  leverage?: number | null;
  onLeverage?: (value: number) => void;
  /** Leverage cannot change while a position is held. */
  leverageLocked?: boolean;
  krwPerUsdt?: number | null;
}) {
  const [side, setSide] = useState<RestingSide>("LONG");
  const [price, setPrice] = useState("");
  const [qty, setQty] = useState("");
  const [takeProfit, setTakeProfit] = useState("");
  const [stopLoss, setStopLoss] = useState("");
  const [entryPct, setEntryPct] = useState("");
  const [tpPct, setTpPct] = useState("");
  const [slPct, setSlPct] = useState("");
  // A trigger chosen as a percentage stays a percentage: when the entry price changes, the
  // trigger price follows it instead of keeping a number computed from the old entry.
  const [tpPick, setTpPick] = useState<number | null>(null);
  const [slPick, setSlPick] = useState<number | null>(null);
  const [leverageTyped, setLeverageTyped] = useState("");

  const entrySide: RestingSide = positionSide ?? side;
  const entering = price.trim() !== "" || qty.trim() !== "";

  // ---- the limit entry: its own press ----
  const limitIssue = price.trim() === "" ? null : limitProblem(entrySide, Number(price), bid, ask);
  const limitReady = price.trim() !== "" && qty.trim() !== "" && Number(qty) > 0 && limitIssue == null;
  const limitIncomplete = entering && !limitReady && limitIssue == null
    ? (price.trim() === "" ? "가격을 정하세요." : "수량을 정하세요.") : null;
  const limitOrder: RestingOrder | null = limitReady
    ? { kind: "LIMIT", side: entrySide, price: price.trim(), qty: qty.trim() } : null;

  // ---- take profit / stop loss: a separate press, on what is already held or resting ----
  // What the triggers protect: the position; else the resting entries; else the side picked.
  const guard: RestingSide = positionSide ?? protectedSide(null, rows, side);
  const restingEntry = rows.filter(row => row.kind === "LIMIT" && row.ours && row.side === guard)
    .map(row => row.price).filter((value): value is number => value != null);
  const triggerBase = entry ?? (restingEntry.length
    ? (guard === "LONG" ? Math.min(...restingEntry) : Math.max(...restingEntry)) : null);

  const triggerPrice = (kind: "TAKE_PROFIT" | "STOP_LOSS", pct: number) => {
    const up = (kind === "TAKE_PROFIT") === (guard === "LONG");
    return triggerBase == null ? ""
      : onTick(triggerBase * (1 + (up ? pct : -pct) / 100), tick, up ? "up" : "down");
  };
  const tpValue = tpPick != null ? triggerPrice("TAKE_PROFIT", tpPick) : takeProfit;
  const slValue = slPick != null ? triggerPrice("STOP_LOSS", slPick) : stopLoss;

  const hasTarget = positionSide != null || restingEntry.length > 0;
  // LIVE and flat: the trigger waits on the server for the fill, so the entries are the line.
  const waitsForFill = mode === "LIVE" && positionSide == null;
  const checkTrigger = (kind: "TAKE_PROFIT" | "STOP_LOSS", value: string) => value.trim() === "" ? null
    : waitsForFill ? pendingTriggerProblem(kind, guard, Number(value), restingEntry)
      : triggerProblem(kind, guard, Number(value), mark);
  const tpIssue = checkTrigger("TAKE_PROFIT", tpValue);
  const slIssue = checkTrigger("STOP_LOSS", slValue);
  const triggersWanted = tpValue.trim() !== "" || slValue.trim() !== "";
  const triggerNoTarget = triggersWanted && !hasTarget
    ? "익절·손절은 포지션이나 걸려 있는 지정가 진입이 있어야 걸 수 있습니다. 지정가 주문부터 넣으세요." : null;
  const locked = busy || Boolean(disabled);

  const triggerOrders: RestingOrder[] = [];
  if (tpValue.trim() !== "") triggerOrders.push({ kind: "TAKE_PROFIT", side: guard, price: tpValue.trim() });
  if (slValue.trim() !== "") triggerOrders.push({ kind: "STOP_LOSS", side: guard, price: slValue.trim() });
  const triggersReady = triggerOrders.length > 0 && tpIssue == null && slIssue == null && triggerNoTarget == null;
  // A new trigger of a kind this terminal already placed replaces it (the server swaps them).
  const replaces = (kind: RestingKind) => rows.some(row => row.kind === kind && row.ours && row.side === guard);
  const triggerLabel = triggerOrders.length === 0 ? "익절·손절 걸기" : triggerOrders.map(order =>
    `${KIND_LABEL[order.kind]} ${replaces(order.kind) ? "바꾸기" : "걸기"}`).join(" · ");

  // What a press commits, in the operator's units. Rough on purpose: margin is size over
  // leverage and the amounts leave fees out; the server's own check is what decides.
  const usd = (value: number) => `${fmt(value, 2)} USDT`;
  const krw = (value: number) => krwPerUsdt ? `₩${Math.round(value * krwPerUsdt).toLocaleString("en-US")}` : null;
  const signed = (value: number) => (value >= 0 ? "+" : "-") + (krw(Math.abs(value)) ?? usd(Math.abs(value)));
  const plan = restingPlan(rows, positionSide, entry, positionQty);
  const entryNotional = limitReady ? Number(price) * Number(qty) : null;
  const entryMargin = entryNotional != null && leverage ? entryNotional / leverage : null;
  // The typed entry against the stop already registered: the loss if everything fills and stops.
  const withEntry = limitReady ? restingPlan([...rows, { id: "typed", kind: "LIMIT", side: entrySide,
    price: Number(price), qty: Number(qty), ours: true }], positionSide, entry, positionQty) : null;
  const withEntryStop = withEntry && withEntry.side === entrySide
    ? withEntry.stages[withEntry.stages.length - 1]?.stopPnl ?? null : null;
  // The typed triggers in place of the registered ones, stage by stage.
  const preview = triggersWanted && hasTarget ? restingPlan([
    ...rows.filter(row => !((row.kind === "TAKE_PROFIT" && tpValue.trim() !== "")
      || (row.kind === "STOP_LOSS" && slValue.trim() !== ""))),
    ...triggerOrders.map((order): RestingRow => ({ id: `typed-${order.kind}`, kind: order.kind,
      side: order.side, price: Number(order.price), qty: null, ours: true })),
  ], positionSide, entry, positionQty) : null;

  // Entry: a long rests below the market and a short above it, so the offsets go that way and
  // "현재가" is the best price that still rests (bid for a long, ask for a short).
  const below = entrySide === "LONG";
  const entryBase = mark;
  const entryChips = entryBase == null ? [] : [
    { label: "현재가", value: below ? bid : ask, offset: 0 },
    ...OFFSETS.map(pct => ({ label: `${below ? "-" : "+"}${pct}%`,
                             value: entryBase * (1 + (below ? -pct : pct) / 100), offset: pct })),
  ].filter(item => item.value != null && item.value > 0);
  const sizeChips = (sizes?.[entrySide] ?? []).filter(item => SIZE_LABELS[item.label] != null);
  const chip = (active: boolean) =>
    `h-8 w-full rounded-md border px-1 text-center text-[11px] font-semibold tabular-nums disabled:cursor-not-allowed disabled:opacity-40 ${
      active ? "border-primary bg-primary-soft text-primary" : "border-line text-foreground-secondary hover:text-foreground"}`;
  const pctInput = "h-8 w-full min-w-0 rounded-md border border-line bg-transparent px-1 text-center text-[11px] tabular-nums text-foreground placeholder:text-foreground-secondary disabled:opacity-40";
  const entryFromPct = (raw: string) => {
    setEntryPct(raw);
    const pct = typedPct(raw);
    if (pct != null && entryBase != null) {
      setPrice(onTick(entryBase * (1 + (below ? -pct : pct) / 100), tick, below ? "down" : "up"));
    }
  };

  const send = (orders: RestingOrder[]) => {
    if (onSubmit) onSubmit(orders); else orders.forEach(order => onPlace(order));
  };
  const submitEntry = () => {
    if (!limitOrder || locked) return;
    send([limitOrder]);
    setPrice(""); setEntryPct("");
  };
  const submitTriggers = () => {
    if (!triggersReady || locked) return;
    send(triggerOrders);
    setTakeProfit(""); setTpPct(""); setTpPick(null);
    setStopLoss(""); setSlPct(""); setSlPick(null);
  };

  const input = "h-9 w-full min-w-0 rounded-md border border-line bg-transparent px-2.5 text-sm tabular-nums text-foreground placeholder:text-muted disabled:opacity-40";

  return (
    <section className="panel p-4" aria-label="예약 주문" data-testid={`resting-panel-${mode.toLowerCase()}`}>
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-bold">예약 주문</h3>
        <span className="text-[10px] text-muted">{mode === "PAPER" ? "PAPER 연습" : "Binance 실주문"}</span>
      </div>

      <form onSubmit={event => { event.preventDefault(); submitEntry(); }}>
      {/* Every row: a fixed label column on the left, and on the right either one full-width
          input or a five-cell button grid, so the buttons line up from row to row. */}
      <div className="mt-3 space-y-2">
        <Row label="방향">
          {positionSide == null ? (
            <div className="grid grid-cols-2 gap-1">
              {(["LONG", "SHORT"] as const).map(value => (
                <button key={value} type="button" onClick={() => setSide(value)}
                  aria-pressed={side === value} data-testid={`resting-side-${value.toLowerCase()}`}
                  className={`h-8 rounded-md border text-xs font-bold ${side === value
                    ? (value === "LONG" ? "border-success bg-success-soft text-success" : "border-danger bg-danger-soft text-danger")
                    : "border-line text-foreground-secondary"}`}>
                  {value === "LONG" ? "롱 (지정가)" : "숏 (지정가)"}
                </button>
              ))}
            </div>
          ) : (
            <span className={`flex h-8 items-center justify-center rounded-md text-xs font-bold ${positionSide === "LONG"
              ? "bg-success-soft text-success" : "bg-danger-soft text-danger"}`}
              data-testid="resting-side-held">{positionSide === "LONG" ? "롱 추가 (지정가)" : "숏 추가 (지정가)"}</span>
          )}
        </Row>

        {onLeverage && (
          <Row label="레버리지">
            <div className="grid grid-cols-5 gap-1" role="group" aria-label="레버리지" data-testid="resting-leverage">
              {LEVERAGE_STEPS.map(value => (
                <button key={value} type="button" className={chip(leverage === value)}
                  aria-pressed={leverage === value} disabled={busy || leverageLocked}
                  title={leverageLocked ? "보유 중 변경 불가" : undefined}
                  onClick={() => { if (leverage !== value) onLeverage(value); }}
                  data-testid={`resting-leverage-${value}`}>{value}x</button>
              ))}
              <input aria-label="레버리지 직접 입력" inputMode="numeric" data-testid="resting-leverage-input"
                placeholder={leverage != null && !LEVERAGE_STEPS.includes(leverage) ? `${leverage}x` : "입력"}
                value={leverageTyped} disabled={busy || leverageLocked}
                className={`${pctInput} ${leverage != null && !LEVERAGE_STEPS.includes(leverage) ? "border-primary placeholder:text-primary" : ""}`}
                onChange={event => setLeverageTyped(event.target.value.replace(/[^0-9]/g, ""))}
                onKeyDown={event => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  const value = Number(leverageTyped);
                  if (Number.isInteger(value) && value >= 1 && value <= 125 && value !== leverage) onLeverage(value);
                  setLeverageTyped("");
                }} />
            </div>
          </Row>
        )}

        <Row label="가격">
          <input aria-label="예약 가격" placeholder="진입 가격" inputMode="decimal" value={price}
            onChange={event => { setPrice(event.target.value); setEntryPct(""); }} className={input}
            data-testid="resting-limit-price" />
          {entryChips.length > 0 && (
            <div className="mt-1 grid grid-cols-5 gap-1" role="group" aria-label="예약 가격 빠른 선택"
              data-testid="resting-price-chips">
              {entryChips.map(item => {
                const value = onTick(item.value!, tick, below ? "down" : "up");
                return (
                  <button key={item.label} type="button" className={chip(price === value)}
                    title={value} onClick={() => { setPrice(value); setEntryPct(""); }}
                    data-testid={`resting-price-${item.offset}`}>{item.label}</button>
                );
              })}
              <input aria-label="예약 가격 % 직접 입력" placeholder={below ? "-%" : "+%"} inputMode="decimal"
                value={entryPct} onChange={event => entryFromPct(event.target.value)} className={pctInput}
                data-testid="resting-price-pct" />
            </div>
          )}
        </Row>

        <Row label="수량">
          <input aria-label="예약 수량" placeholder="수량" inputMode="decimal" value={qty}
            onChange={event => setQty(event.target.value)} className={input}
            data-testid="resting-limit-qty" />
          {sizeChips.length > 0 && (
            <div className="mt-1 grid grid-cols-5 gap-1" role="group" aria-label="예약 수량 빠른 선택"
              data-testid="resting-qty-chips">
              {sizeChips.map(item => (
                <button key={item.label} type="button" className={chip(qty === item.qty)}
                  disabled={!item.feasible || !(Number(item.qty) > 0)} title={item.qty}
                  onClick={() => setQty(item.qty)}
                  data-testid={`resting-qty-${SIZE_LABELS[item.label].replace("%", "")}`}>
                  {SIZE_LABELS[item.label]}
                </button>
              ))}
            </div>
          )}
          {(limitIssue ?? limitIncomplete) && (
            <p className="mt-1 text-[11px] text-warning" data-testid="resting-limit-hint">{limitIssue ?? limitIncomplete}</p>
          )}
        </Row>
      </div>

      {entryNotional != null && (
        <div className="mt-3 rounded-lg border border-line px-3 py-2" data-testid="resting-summary">
          <div className="flex items-baseline justify-between gap-2" data-testid="resting-cost">
            <span className="text-[11px] text-muted">내가 거는 금액{leverage ? ` (${leverage}x)` : ""}</span>
            <span className="text-right">
              <span className="text-base font-bold tabular-nums text-foreground">
                {krw(entryMargin ?? entryNotional) ?? usd(entryMargin ?? entryNotional)}</span>
              {krwPerUsdt ? <span className="ml-1 text-[11px] tabular-nums text-muted">
                {usd(entryMargin ?? entryNotional)}</span> : null}
            </span>
          </div>
          <div className="mt-1 flex items-baseline justify-between gap-2">
            <span className="text-[11px] text-muted">주문 규모</span>
            <span className="text-xs font-semibold tabular-nums text-foreground">
              {krw(entryNotional) ?? usd(entryNotional)}
              {krwPerUsdt ? <span className="ml-1 text-[11px] font-normal text-muted">{usd(entryNotional)}</span> : null}
            </span>
          </div>
          {withEntryStop != null && withEntry?.stop != null && (
            <div className="mt-1 flex items-baseline justify-between gap-2" data-testid="resting-entry-stop">
              <span className="text-[11px] text-muted">다 체결 후 손절 {fmt(withEntry.stop)} 시</span>
              <span className={`text-sm font-bold tabular-nums ${withEntryStop >= 0 ? "text-success" : "text-danger"}`}>
                {signed(withEntryStop)}</span>
            </div>
          )}
        </div>
      )}

      <button type="submit" disabled={locked || !limitOrder} data-testid="resting-submit"
        className="mt-3 h-10 w-full rounded-md border border-danger bg-danger text-sm font-bold text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40">
        지정가 주문
      </button>
      </form>

      {/* Take profit / stop loss: their own press, on the position or the resting entries */}
      <form className="mt-4 border-t border-line pt-3" data-testid="resting-trigger-form"
        onSubmit={event => { event.preventDefault(); submitTriggers(); }}>
      <div className="space-y-2">
        <p className="text-xs font-bold">익절·손절</p>
        <p className="text-[11px] text-muted">
          {hasTarget ? `${guard === "LONG" ? "롱" : "숏"} 전량${triggerBase != null ? ` · ${fmt(triggerBase, 4)} 기준 %` : ""}`
            : "지정가 주문을 넣거나 포지션이 생기면 걸 수 있습니다."}
        </p>
        {([["TAKE_PROFIT", tpValue, setTakeProfit, tpIssue, tpPct, setTpPct, setTpPick],
           ["STOP_LOSS", slValue, setStopLoss, slIssue, slPct, setSlPct, setSlPick]] as const).map(
          ([kind, value, setValue, issue, pctValue, setPctValue, setPick]) => {
          const tag = kind === "TAKE_PROFIT" ? "tp" : "sl";
          const up = (kind === "TAKE_PROFIT") === (guard === "LONG");
          return (
            <Row key={kind} label={KIND_LABEL[kind]}
              labelClass={kind === "TAKE_PROFIT" ? "font-bold text-success" : "font-bold text-danger"}>
              <input aria-label={`${KIND_LABEL[kind]} 가격`} placeholder="발동 가격"
                inputMode="decimal" value={value}
                onChange={event => { setValue(event.target.value); setPctValue(""); setPick(null); }}
                className={input} data-testid={`resting-${tag}-price`} />
              <div className="mt-1 grid grid-cols-5 gap-1" role="group"
                aria-label={`${KIND_LABEL[kind]} 빠른 선택`} data-testid={`resting-${tag}-chips`}>
                {OFFSETS.map(pct => {
                  const target = triggerPrice(kind, pct);
                  return (
                    <button key={pct} type="button" className={chip(target !== "" && value === target)}
                      title={target || "진입 가격을 먼저 정하세요"} disabled={triggerBase == null}
                      onClick={() => { setValue(""); setPctValue(""); setPick(pct); }}
                      data-testid={`resting-${tag}-${pct}`}>
                      {up ? "+" : "-"}{pct}%
                    </button>
                  );
                })}
                <input aria-label={`${KIND_LABEL[kind]} % 직접 입력`} inputMode="decimal"
                  placeholder={up ? "+%" : "-%"} value={pctValue} className={pctInput}
                  disabled={triggerBase == null} data-testid={`resting-${tag}-pct`}
                  onChange={event => {
                    const raw = event.target.value;
                    setPctValue(raw);
                    const pct = typedPct(raw);
                    setValue(""); setPick(pct);
                  }} />
                <button type="button" disabled={value === "" && pctValue === ""}
                  onClick={() => { setValue(""); setPctValue(""); setPick(null); }}
                  className={chip(false)} data-testid={`resting-${tag}-clear`}>지우기</button>
              </div>
              {issue && <p className="mt-1 text-[11px] text-warning">{issue}</p>}
            </Row>
          );
        })}
        {triggerNoTarget && <p className="text-[11px] text-warning">{triggerNoTarget}</p>}
      </div>

      {preview && preview.stages.some(stage => stage.stopPnl != null || stage.takePnl != null) && (
        <div className="mt-3 rounded-lg border border-line px-3 py-2" data-testid="resting-trigger-preview">
          <p className="text-[11px] text-muted">걸면 · 전량 기준</p>
          {preview.stages.map((stage, index) => (
            <div key={index} className="mt-1 flex items-baseline justify-between gap-2 text-xs"
              data-testid="resting-preview-stage">
              <span className="min-w-0 text-muted">
                {stage.price == null ? "지금 보유" : index === 0 ? `${fmt(stage.price)} 체결`
                  : `${fmt(stage.price)}까지 체결`}
                <span className="ml-1 tabular-nums">· {fmt(stage.qty, 3)}</span>
              </span>
              <span className="shrink-0 whitespace-nowrap text-right tabular-nums">
                {stage.takePnl != null && (
                  <span className={`font-bold ${stage.takePnl >= 0 ? "text-success" : "text-danger"}`}
                    data-testid="resting-preview-take">익절 {signed(stage.takePnl)}</span>
                )}
                {stage.stopPnl != null && (
                  <span className={`ml-2 font-bold ${stage.stopPnl >= 0 ? "text-success" : "text-danger"}`}
                    data-testid="resting-preview-stop">손절 {signed(stage.stopPnl)}</span>
                )}
              </span>
            </div>
          ))}
          <p className="mt-1 text-right text-[10px] text-muted">수수료 제외 · 대략</p>
        </div>
      )}

      <button type="submit" disabled={locked || !triggersReady} data-testid="resting-trigger-submit"
        className="mt-3 h-10 w-full rounded-md border border-danger bg-danger text-sm font-bold text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40">
        {triggerLabel}
      </button>
      </form>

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
                <span className={`w-[4.5rem] shrink-0 whitespace-nowrap font-bold ${row.kind === "TAKE_PROFIT" ? "text-success"
                  : row.kind === "STOP_LOSS" ? "text-danger" : "text-foreground"}`}>{KIND_LABEL[row.kind]}</span>
                <span className="w-6 shrink-0 text-muted">{row.side === "LONG" ? "롱" : "숏"}</span>
                <span className="min-w-0 flex-1 tabular-nums">
                  {fmt(row.price)}{row.kind === "LIMIT" && row.qty != null ? ` · ${row.qty}` : ""}
                  {row.kind !== "LIMIT" && row.kind !== "OTHER" ? " · 전량" : ""}
                  {row.pending && (
                    <span className="ml-1 text-[11px] text-muted" data-testid="resting-pending-note">· 체결되면 걸림</span>
                  )}
                  {row.pending && row.lastError && (
                    <span className="block text-[11px] text-warning" data-testid="resting-pending-error">
                      걸기 재시도 중: {row.lastError}</span>
                  )}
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
        {plan && (
          <div className="mt-2 rounded-lg border border-line px-3 py-2" data-testid="resting-plan">
            <p className="text-[11px] text-muted">체결되면 · 전량 기준</p>
            {plan.stages.map((stage, index) => (
              <div key={index} className="mt-1 flex items-baseline justify-between gap-2 text-xs"
                data-testid="resting-plan-stage">
                <span className="min-w-0 text-muted">
                  {stage.price == null ? "지금 보유" : index === 0 ? `${fmt(stage.price)} 체결`
                    : `${fmt(stage.price)}까지 체결`}
                  <span className="ml-1 tabular-nums">· {fmt(stage.qty, 3)} · 평균 {fmt(stage.avg)}</span>
                </span>
                <span className="shrink-0 whitespace-nowrap text-right tabular-nums">
                  {stage.stopPnl != null && (
                    <span className={`font-bold ${stage.stopPnl >= 0 ? "text-success" : "text-danger"}`}
                      data-testid="resting-plan-stop">손절 {signed(stage.stopPnl)}</span>
                  )}
                  {stage.takePnl != null && (
                    <span className={`ml-2 font-bold ${stage.takePnl >= 0 ? "text-success" : "text-danger"}`}
                      data-testid="resting-plan-take">익절 {signed(stage.takePnl)}</span>
                  )}
                </span>
              </div>
            ))}
            <p className="mt-1 text-right text-[10px] text-muted">
              {plan.stop != null ? `손절 ${fmt(plan.stop)}` : ""}{plan.stop != null && plan.take != null ? " · " : ""}
              {plan.take != null ? `익절 ${fmt(plan.take)}` : ""} · 수수료 제외 · 대략</p>
          </div>
        )}
        <p className="mt-2 text-[10px] leading-relaxed text-muted">
          포지션이 전부 청산되면 이 화면에서 건 예약 진입과 익절·손절은 자동으로 취소됩니다.
        </p>
      </div>
    </section>
  );
}
